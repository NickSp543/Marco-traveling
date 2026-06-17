"""
Master orchestrator — routes approved requests to the correct high-level path.

Writes orchestrator_route into AgentState; never executes tools or answers users directly.
"""

import re

from langchain_core.messages import HumanMessage, SystemMessage

from src.agents.base import get_model
from src.graph.state import AgentState
from src.models.routing import RouteDecision, RouteType
from src.prompts.loader import get_prompt
from src.utils.logger import get_logger
from src.utils.token_tracker import log_token_usage

logger = get_logger("master_orchestrator")

# Perf fast-path: unambiguous full-planning requests route straight to
# cache_check without an LLM round-trip (~5-9s saved, one fewer Groq call).
# Deliberately conservative — only fires on explicit planning verbs so that
# preference statements ("I prefer El Al") and factual lookups ("show me
# flights to Tokyo") still go through the LLM router.
_PLANNING_FAST_PATH = re.compile(
    r"\b(plan|itinerary|plan\s+me|build\s+(me\s+)?(a|an)\s+(trip|itinerary|vacation)|"
    r"create\s+(a|an)\s+(trip|itinerary|vacation|plan))\b",
    re.IGNORECASE,
)


def run_master_orchestrator(state: AgentState) -> dict:
    """
    Routes an approved user request to the next high-level execution path.

    The validator has already approved the message before this function runs.
    This function does not execute tools and does not answer the user directly.
    It only writes a structured routing decision into the graph state.
    """
    messages = state.get("messages", [])
    if not messages:
        return {
            "orchestrator_route": RouteType.CACHE_CHECK.value,
            "orchestrator_reason": "No user message was found, so the request defaults to cache check.",
        }

    last_content = getattr(messages[-1], "content", "")

    # ── Deterministic fast-path for clear trip-planning requests ─────────────
    if _PLANNING_FAST_PATH.search(last_content or ""):
        logger.info("Master orchestrator: fast-path route=cache_check (planning verb matched)")
        return {
            "orchestrator_route": RouteType.CACHE_CHECK.value,
            "orchestrator_reason": "Deterministic fast-path: explicit trip-planning request.",
        }

    try:
        model = get_model(temperature=0).with_structured_output(RouteDecision)
        decision = model.invoke([
            SystemMessage(content=get_prompt("orchestrator_prompt")),
            HumanMessage(content=last_content),
        ])
        # Token tracking for structured_output responses: the parsed Pydantic object
        # does not carry usage_metadata.  log_token_usage will silently no-op here
        # and return {}.  Full tracking requires LangChain callbacks (P2 work).
        log_token_usage(decision, call_site="master_orchestrator")

        logger.info(
            "Master orchestrator: route=%s reason=%s",
            decision.route.value,
            decision.reason,
        )

        return {
            "orchestrator_route": decision.route.value,
            "orchestrator_reason": decision.reason,
        }

    except Exception as error:
        logger.error("Master orchestrator failed: %s", error)

        return {
            "orchestrator_route": RouteType.CACHE_CHECK.value,
            "orchestrator_reason": (
                "Master orchestrator failed, so the request safely defaults to cache check."
            ),
        }