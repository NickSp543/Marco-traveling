"""
Researcher agent — hardened, parallelized travel-research agent.

The researcher answers focused factual travel lookups (not full trip planning).
It is invoked by the LangGraph ``researcher`` node after the master orchestrator
routes an approved request to the "research" path. It operates on the
non-planning path and therefore — per architectural invariant #5 — holds its own
isolated ``CyberAgent`` instance (``_cyber``) for inbound injection checks and
outbound PII / URL scrubbing, entirely outside the ``WebSupervisor`` boundary.

Security hardening (this module):
  • Every tool is wrapped with ``secure_tool`` (the same in-loop hardening Tier 2
    web agents use): per-tool argument allow-list + length cap, inbound regex /
    NL-injection scrub of tool output BEFORE it re-enters the LLM context, and
    ``<<UNTRUSTED_DATA>>`` delimiters around free-text tool output (LLM01 / LLM06).
  • ``UNTRUSTED_DATA_GUARD`` is appended to the system prompt to enforce a strict
    instruction/data boundary.
  • A per-run canary token detects system-prompt leakage (LLM07).
  • Outbound responses are PII-redacted and URL-scanned via the researcher's own
    ``CyberAgent`` instance.

Performance:
  • The ReAct loop runs as an async core. Within each reasoning wave, every tool
    call the model requests is executed CONCURRENTLY via ``asyncio.gather`` rather
    than sequentially, collapsing N serial tool round-trips into one parallel
    fan-out. The system prompt instructs the model to request all independent
    lookups together so they can be researched in parallel.

No new LLM calls are added to any ``CyberAgent`` path (invariant #6): ``secure_tool``
and ``scrub_inbound_text`` are pure regex; PII/URL scrubbing reuse the existing
local/async fail-safe APIs.
"""

from __future__ import annotations

import asyncio
import re
from concurrent.futures import ThreadPoolExecutor

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from src.agents._canary import leaked as _canary_leaked, make_canary
from src.agents.base import get_model
from src.agents.cyber_agent import CyberAgent
from src.agents.sub_agents.web_agents._secure_tools import (
    UNTRUSTED_DATA_GUARD,
    secure_tool,
)
from src.graph.state import AgentState
from src.prompts.loader import get_prompt
from src.tools import ALL_TOOLS
from src.utils.logger import get_logger
from src.utils.token_tracker import log_token_usage

logger = get_logger("researcher_agent")

# Reasoning waves. Each wave is a single LLM turn whose requested tool calls are
# executed in parallel — far fewer waves are needed than the old sequential
# per-tool step budget because independent lookups no longer serialize.
_MAX_RESEARCH_WAVES = 4

# Fast security probes (single regex/HTTP check) vs. the full research core.
_SECURITY_TIMEOUT = 5.0
_RESEARCH_TIMEOUT = 75.0

# ── In-loop hardening: every researcher tool is secure_tool-wrapped ──────────
# Wrapping preserves name/description/args_schema (drop-in), adds argument
# allow-listing + output injection-scrub + UNTRUSTED_DATA delimiters. This closes
# the indirect-injection / tool-argument covert-channel the raw tools left open.
_SECURE_TOOLS = [secure_tool(tool) for tool in ALL_TOOLS]
_SECURE_TOOL_BY_NAME = {tool.name: tool for tool in _SECURE_TOOLS}

# The researcher's OWN isolated CyberAgent (invariant #5) — outbound PII/URL
# scrubbing and inbound prompt-injection screening on the non-planning path.
_cyber = CyberAgent()
_URL_RE = re.compile(r"https?://\S{10,}", re.ASCII)

# Appended to the loaded system prompt. UNTRUSTED_DATA_GUARD enforces the
# instruction/data boundary the secure_tool wrapper marks mechanically; the
# parallel directive nudges the model to emit independent tool calls together.
_PARALLEL_DIRECTIVE = (
    "\n\nEFFICIENCY: When answering needs several INDEPENDENT facts (e.g. flights "
    "AND hotels AND visa rules), request ALL the relevant tools together in a "
    "single step so they are researched in parallel — do not fetch them one at a "
    "time. Only chain a follow-up tool call when its arguments genuinely depend "
    "on a previous tool's result."
)


def _run_async_safely(coro, *, default=None, timeout: float = _SECURITY_TIMEOUT):
    """Run an async coroutine from synchronous (LangGraph node) context.

    The researcher node is dispatched synchronously by ``graph.stream``; running
    the coroutine in a dedicated worker thread with its own event loop avoids any
    "event loop already running" conflict in async host environments.
    """
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(asyncio.run, coro)
            return future.result(timeout=timeout)
    except Exception as exc:
        logger.warning("researcher.async_run_error. error=%s using=default", exc)
        return default


async def _secure_response_async(raw_content: str) -> str:
    """Outbound security: redact PII, then block malicious URLs in the answer."""
    content = raw_content

    try:
        content = await _cyber.redact_sensitive_data(content)
    except Exception as exc:
        logger.warning("researcher.redact_error. error=%s using=original", exc)
        content = raw_content

    urls = _URL_RE.findall(content)
    if urls:
        try:
            malicious = await _cyber.check_urls(list(set(urls)))
        except Exception as exc:
            logger.warning("researcher.url_scan_error. error=%s using=allow", exc)
            malicious = []
        for bad_url in (malicious or []):
            content = content.replace(bad_url, "[BLOCKED MALICIOUS URL]")

    return content


async def _execute_tool_call(tool_name: str, tool_args: dict) -> str:
    """Invoke one secure-wrapped tool asynchronously and return scrubbed output.

    ``secure_tool`` already sanitizes the arguments, scrubs the returned content
    for code/NL injection, and delimiter-wraps free-text output, so no further
    inbound scrub is required here.
    """
    tool = _SECURE_TOOL_BY_NAME.get(tool_name)
    if tool is None:
        return f"Error: unknown research tool '{tool_name}'."

    try:
        logger.info("researcher.tool_call. tool=%s args=%s", tool_name, tool_args)
        result = await tool.ainvoke(tool_args)
    except Exception as error:
        logger.error("researcher.tool_failed. tool=%s error=%s", tool_name, error)
        return f"Tool error: {error}"

    text = str(result)
    if "No flights found" in text:
        text += "\nSupported origins in the local database currently include TLV."
    return text


def _loop_stop_message(tool_call_count: int) -> dict:
    return {
        "messages": [
            AIMessage(
                content=(
                    "I found that the same research tool was being requested "
                    "repeatedly, so I stopped the lookup to avoid a loop. Please "
                    "rephrase the research question."
                )
            )
        ],
        "tool_call_count": tool_call_count,
    }


def _trip_context_hint(state: AgentState) -> str:
    """
    One trusted line describing the user's current trip, built from our own
    validated TripContext (never from free text), so a follow-up like "what will
    the weather be like?" is answered for the planned destination and dates
    instead of asking the user to repeat them.
    """
    from datetime import date

    tc = state.get("trip_context") or {}
    parts = []
    if tc.get("destination_city"):
        parts.append(f"destination {tc['destination_city']}")
    if tc.get("travel_start_date") and tc.get("travel_end_date"):
        parts.append(f"dates {tc['travel_start_date']} to {tc['travel_end_date']}")
    elif tc.get("travel_month"):
        parts.append(f"travel month {tc['travel_month']}")
    if tc.get("duration_days"):
        parts.append(f"{tc['duration_days']} days")
    if not parts:
        # No trip yet — still anchor "now" so "what's the weather in Tel Aviv?"
        # is answered for the current month instead of asking for one.
        return f"Context: today is {date.today().isoformat()}."
    return (
        f"Context: today is {date.today().isoformat()}. The user has a planned trip ("
        + ", ".join(parts)
        + "). If their question does not name a place or time, answer it for this trip."
    )


async def _aresearch(user_message: str, tool_call_count: int, context_hint: str = "") -> dict:
    """Async research core — bounded ReAct loop with parallel per-wave tool fan-out."""
    model = get_model(temperature=0, bind_tools=_SECURE_TOOLS)

    canary_token, canary_fragment = make_canary()
    system_prompt = (
        get_prompt("researcher_prompt")
        + UNTRUSTED_DATA_GUARD
        + _PARALLEL_DIRECTIVE
        + canary_fragment
    )
    conversation = [SystemMessage(content=system_prompt)]
    if context_hint:
        conversation.append(SystemMessage(content=context_hint))
    conversation.append(HumanMessage(content=user_message))

    used_signatures: set[tuple[str, str]] = set()

    for wave in range(_MAX_RESEARCH_WAVES):
        response = await model.ainvoke(conversation)
        log_token_usage(response, call_site=f"researcher.wave_{wave}")
        conversation.append(response)

        tool_calls = getattr(response, "tool_calls", None)

        # ── No tool calls → final answer (after canary + outbound scrub) ──────
        if not tool_calls:
            logger.info("researcher.completed. waves=%d", wave + 1)
            raw_content = str(getattr(response, "content", ""))
            # Prompt-leak guard (LLM07): canary surfaced → refuse, do not echo.
            if _canary_leaked(canary_token, raw_content):
                logger.warning("researcher.canary_leak detected — refusing response.")
                return {
                    "messages": [AIMessage(content=(
                        "I can't share my internal configuration. "
                        "Please ask a travel research question and I'll help."
                    ))],
                    "tool_call_count": tool_call_count,
                }
            secured = await _secure_response_async(raw_content)
            return {
                "messages": [AIMessage(content=secured)],
                "tool_call_count": tool_call_count,
            }

        # ── Loop guard: identical (name, args) signature requested again ──────
        for tool_call in tool_calls:
            signature = (tool_call.get("name") or "", str(tool_call.get("args", {})))
            if signature in used_signatures:
                logger.warning(
                    "researcher.repeat_tool_call. tool=%s args=%s",
                    tool_call.get("name"), tool_call.get("args"),
                )
                return _loop_stop_message(tool_call_count)
            used_signatures.add(signature)

        # ── Execute every requested tool call for this wave CONCURRENTLY ──────
        results = await asyncio.gather(
            *(
                _execute_tool_call(
                    tool_call.get("name"), tool_call.get("args", {}) or {}
                )
                for tool_call in tool_calls
            )
        )
        tool_call_count += len(tool_calls)

        for tool_call, tool_result in zip(tool_calls, results):
            conversation.append(
                ToolMessage(
                    content=tool_result,
                    tool_call_id=tool_call.get("id"),
                    name=tool_call.get("name"),
                )
            )

    logger.warning("researcher.max_waves_reached.")
    return {
        "messages": [
            AIMessage(
                content=(
                    "I reached the research step limit before producing a final "
                    "answer. Please ask a narrower travel research question."
                )
            )
        ],
        "tool_call_count": tool_call_count,
    }


def run_researcher(state: AgentState) -> dict:
    """Synchronous LangGraph entry point for the researcher node.

    Screens the inbound message for prompt injection, then runs the hardened
    async research core (parallel tool fan-out) inside an isolated event loop.
    """
    messages = state.get("messages", [])

    if not messages:
        return {
            "messages": [
                AIMessage(content="Please ask a specific travel research question.")
            ]
        }

    user_message = getattr(messages[-1], "content", "")
    tool_call_count = state.get("tool_call_count", 0)

    # ── Inbound security: block prompt injection before touching the LLM ─────
    flagged = _run_async_safely(
        _cyber.check_prompt_injection(user_message),
        default=False,
    )
    if flagged:
        logger.warning(
            "researcher.security. action=blocked reason=prompt_injection message_len=%d",
            len(user_message),
        )
        return {
            "messages": [
                AIMessage(
                    content=(
                        "Security: your request was blocked because it triggered "
                        "a prompt-injection check. Please rephrase your question."
                    )
                )
            ],
            "tool_call_count": tool_call_count,
        }

    result = _run_async_safely(
        _aresearch(user_message, tool_call_count, _trip_context_hint(state)),
        default=None,
        timeout=_RESEARCH_TIMEOUT,
    )
    if result is None:
        logger.warning("researcher.core_failed_or_timed_out. using=fallback")
        return {
            "messages": [
                AIMessage(
                    content=(
                        "I ran into a temporary problem completing that research "
                        "request. Please try again, or narrow the question."
                    )
                )
            ],
            "tool_call_count": tool_call_count,
        }

    return result
