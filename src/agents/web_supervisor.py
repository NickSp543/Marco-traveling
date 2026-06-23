"""
Web Supervisor — security-aware coordinator between the Master Planner and both
Tier 1 DB and Tier 2 Web sub-agent teams.

Security flow (Zero-Trust boundary, 6 steps):

  OUTBOUND  →  Step 1: CyberAgent.check_prompt_injection (Lakera v2 / regex fallback)
                           ↓ [hard-block if flagged]
               Step 2: CyberAgent.sanitize_outbound (regex strip — always runs)
                           ↓
  DISPATCH  →  Step 3: Concurrent dual dispatch
                 ├─ DBSupervisor.dispatch()    → TransportAgent, StayAgent, ExperienceAgent
                 └─ _dispatch_web_agents()     → TransportWebAgent, StayWebAgent,
                                                  ExperienceWebAgent, ManagerWebAgent
               Both tiers run via asyncio.gather; exceptions are caught per-tier.
                           ↓
  INBOUND   →  Merge raw_results from both tiers + existing_results
               Step 4: CyberAgent.check_urls (Google Safe Browsing) → block malicious
               Step 5: CyberAgent.redact_sensitive_data (Presidio — local, no API key)
               Step 6: CyberAgent.inspect_inbound (regex malicious-content scan)
                           ↓
              Return Dict[str, str] to Master Planner

Both DB and Web agents pass through the full 6-step CyberAgent pipeline — no tier
bypasses the security boundary.
"""

import asyncio
import hashlib
import re
from typing import Any, Dict, Optional, Set

from src.agents.cyber_agent import CyberAgent
from src.agents.db_supervisor import DBSupervisor
from src.agents.dispatch_tracker import (
    get_active_dispatch_agents,  # re-exported — main.py imports from here
    mark_agent_done,
    mark_agent_started,
)
from src.agents.task_registry import get_web_agents, get_web_agents_for_tasks
from src.config.settings import settings
from src.models.trip_context import TripContext
from src.utils.logger import get_logger
from src.utils.timing import atimed, record

logger = get_logger("web_supervisor")

# TripContext free-text fields vetted by the Cyber Agent before any sub-agent runs.
_OUTBOUND_CONTEXT_FIELDS = (
    "destination_city",
    "destination_country",
    "origin_country",
    "origin_airport",
)

# Free-form, LLM-synthesized web-research keys — the highest indirect-injection
# risk surface. Only these are passed through the (optional) semantic scan to
# keep the latency cost bounded.
_FREE_FORM_WEB_KEYS = (
    "transport_live_research",
    "stay_live_research",
    "experience_web_research",
    "web_research_tavily",
)

# Replacement used when the semantic scanner flags a free-form result as a likely
# paraphrased injection. The static notice keeps the plan flowing (fail-safe).
_SEMANTIC_BLOCK_NOTICE = (
    "[Live research omitted: the retrieved content was flagged by the inbound "
    "security scanner. Static knowledge-base data is used instead.]"
)

# Substituted for a sub-agent result that Step 6 flags as a high-severity
# injection. The WHOLE value is dropped (not merely redacted in place) so the
# attacker's surrounding narrative cannot bleed into merged_context / Notes LLM
# (Task 1.7 — Context Isolation / cascading-hallucination prevention).
_INBOUND_BLOCK_NOTICE = (
    "[Result quarantined: this sub-agent's output was flagged as a prompt-injection "
    "attempt by the inbound security scanner and was discarded. Static knowledge-base "
    "data is used instead.]"
)

# ── Unbounded-consumption circuit breaker (Task 1.9 — LLM10) ─────────────────
# Hard cap (config-driven) on how many WebSupervisor dispatch rounds a single
# turn may trigger. Each master_planner run issues two waves but increments the
# per-turn counter once; a healthy critic-replan loop (capped at
# max_critic_attempts) reaches ~3 rounds, so the default of 5 leaves headroom yet
# still halts a runaway agent loop that would burn tokens/budget without converging.
_MAX_AGENT_ITERATIONS = settings.max_agent_iterations

# Surfaced to the user when the breaker trips (the planner sets
# state["circuit_breaker_tripped"]; this notice is the human-readable companion).
_CONSUMPTION_HALT_NOTICE = (
    "[Agent execution halted: the planner exceeded its complexity/iteration budget "
    "for this request. Proceeding with the partial data already gathered.]"
)


def consumption_budget_exceeded(iteration_count: int) -> bool:
    """Single source of truth for the LLM10 circuit breaker threshold.

    Used by both ``WebSupervisor.dispatch`` (to halt agent execution) and the
    planner (to set ``state['circuit_breaker_tripped']`` and record the trip).
    Pure predicate — no side effects.
    """
    return iteration_count >= _MAX_AGENT_ITERATIONS


# Minimal URL regex: http(s):// followed by ≥10 non-whitespace chars.
_URL_RE = re.compile(r"https?://[^\s\"'<>]{10,}")


def _field_hash(value: str) -> str:
    """Stable per-field fingerprint for the outbound vetting cache (Task 1.3).

    Uses sha256 (NOT Python's salted built-in hash) so a field value vetted in an
    earlier turn still matches after a process restart across a HITL checkpoint —
    the cache must survive the SqliteSaver pause/resume.
    """
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:16]


class WebSupervisor:
    """
    Security-aware coordinator for all sub-agent tiers.

    Owns the CyberAgent Zero-Trust boundary and orchestrates:
      - DBSupervisor        → Tier 1 DB-backed agents (SQLite tools only)
      - _dispatch_web_agents → Tier 2 hierarchical web agents (live APIs, LLM loops)

    Both tiers run concurrently at Step 3. CyberAgent outbound checks (Steps 1-2)
    run before either tier is dispatched. Inbound checks (Steps 4-6) run on the
    merged results from both tiers before returning to the Master Planner.

    Accepts an optional `db_supervisor` parameter for dependency injection in tests.
    """

    agent_name = "web_supervisor"

    def __init__(
        self,
        cyber_agent: Optional[CyberAgent] = None,
        db_supervisor: Optional[DBSupervisor] = None,
    ) -> None:
        self._cyber = cyber_agent or CyberAgent()
        self._db_supervisor = db_supervisor or DBSupervisor()

    async def dispatch(
        self,
        *,
        context: TripContext,
        existing_results: Optional[Dict[str, str]] = None,
        allowed_tasks: Optional[Set[Any]] = None,
        vetted_field_hashes: Optional[Dict[str, str]] = None,
        iteration_count: int = 0,
        skip_web_tier: bool = False,
    ) -> Dict[str, str]:
        """
        Vets context, dispatches both tiers concurrently, inspects merged results.

        Security steps
        --------------
        1. Outbound async injection check (Lakera Guard v2 / regex fallback)
           — hard-blocks dispatch if any TripContext free-text field is flagged.
        2. Outbound regex sanitization (strips residual injections).
        3. Concurrent dual dispatch:
             DBSupervisor  → Tier 1 DB agents in parallel
             _dispatch_web_agents → Tier 2 web agents in parallel
        4. Inbound URL check (Google Safe Browsing) — replaces malicious links.
        5. Inbound PII redaction (Presidio — fully local, no API key required).
        6. Inbound regex malicious-content scan — high-severity hits quarantine
           the whole result (Task 1.7).

        Field-level vetting cache (Task 1.3)
        ------------------------------------
        ``vetted_field_hashes`` is an in/out dict (``field_name -> sha256``) of the
        context free-text fields already cleared by Steps 1-2 in a prior wave/turn.
        For each field, only the value whose hash does NOT match is re-scanned;
        matching fields skip the expensive per-field Lakera round-trip. On a clean
        scan the dict is updated IN PLACE with the new hash, so the caller (planner)
        can merge it back into AgentState for the next HITL/replan pass. Passing
        ``None`` (or an empty dict) scans every field, i.e. the original behaviour.
        Inbound Steps 4-6 ALWAYS run on the new tool outputs regardless.
        """
        # ── Task 1.9 (LLM10): unbounded-consumption circuit breaker ──────────
        # Trip BEFORE any outbound check, dispatch, or token spend. Returns the
        # partial data already gathered UNCHANGED — the trip is signalled out of
        # band via state["circuit_breaker_tripped"] (set + counted by the planner),
        # so the results dict is never polluted with a synthetic key.
        if consumption_budget_exceeded(iteration_count):
            logger.critical(
                "WebSupervisor.circuit_breaker. action=halt iteration=%d max=%d "
                "reason=unbounded_consumption",
                iteration_count, _MAX_AGENT_ITERATIONS,
            )
            return dict(existing_results or {})

        hashes = vetted_field_hashes if vetted_field_hashes is not None else {}

        logger.info(
            "WebSupervisor.dispatch. allowed_tasks=%s existing=%s cached_fields=%s iter=%d",
            sorted(allowed_tasks) if allowed_tasks is not None else None,
            sorted(existing_results or {}),
            sorted(hashes),
            iteration_count,
        )

        # ── Steps 1-2: per-field outbound vetting (hash-cached) ──────────────
        # Determine which fields changed (or were never vetted) and scan only those.
        fields_to_scan: list[tuple[str, str, str]] = []  # (field, value, hash)
        for field_name in _OUTBOUND_CONTEXT_FIELDS:
            value: str = getattr(context, field_name, None) or ""
            if not value:
                continue
            current_hash = _field_hash(value)
            if hashes.get(field_name) == current_hash:
                logger.info(
                    "WebSupervisor: outbound vetting skipped (hash match). field=%s",
                    field_name,
                )
                continue
            fields_to_scan.append((field_name, value, current_hash))

        # Step 1 — async Lakera/regex injection check on the changed fields only.
        for field_name, value, _h in fields_to_scan:
            try:
                flagged = await self._cyber.check_prompt_injection(value)
            except Exception as exc:
                logger.error(
                    "WebSupervisor: injection check threw. field=%s error=%s using=allow",
                    field_name, exc,
                )
                flagged = False

            if flagged:
                logger.error(
                    "WebSupervisor: outbound injection detected. field=%s action=block",
                    field_name,
                )
                from src.services.security_events_buffer import push as _push_ev
                _push_ev(type="outbound_blocked", key=field_name,
                         detail=f"Outbound injection attempt blocked in context field '{field_name}'",
                         owasp="LLM01 · LLM06")
                return {
                    "security_alert": (
                        f"Planning blocked: outbound context field '{field_name}' "
                        "was flagged for prompt injection. Please revise your request."
                    )
                }

        # Step 2 — regex sanitization of the changed fields, then record their
        # hashes as vetted so subsequent waves/turns can skip them.
        vetted_context = self._sanitize_context(
            context, fields={f for f, _v, _h in fields_to_scan}
        )
        for field_name, _value, current_hash in fields_to_scan:
            hashes[field_name] = current_hash

        # ── Step 3: Concurrent dual dispatch ─────────────────────────────────
        # Both tiers receive the same allowed_tasks and existing_results.
        # Each tier's registry call filters to only relevant agents — if allowed_tasks
        # contains only DB task keys, the web tier returns {} and vice versa.
        db_coro = self._db_supervisor.dispatch(
            context=vetted_context,
            existing_results=existing_results,
            allowed_tasks=allowed_tasks,
            cyber_agent=self._cyber,      # enables per-agent record_outcome in DB tier
        )

        # ── Perf: skip the Tier 2 web ReAct agents on later waves ────────────
        # The web agents (transport/stay/experience) depend only on
        # destination_city, which is deterministic and already available on the
        # first wave — context enrichment never unlocks new work for them. Any
        # DB-section gaps are backfilled far more cheaply by
        # plan_enricher.fill_missing_with_web. Re-running these ReAct loops on the
        # second wave was the single largest source of wasted latency.
        async def _no_web() -> Dict[str, str]:
            return {}

        web_coro = (
            _no_web()
            if skip_web_tier
            else self._dispatch_web_agents(
                context=vetted_context,
                existing_results=existing_results,
                allowed_tasks=allowed_tasks,
            )
        )

        async with atimed("supervisor.dispatch_both_tiers", skip_web_tier=skip_web_tier):
            db_new, web_new = await asyncio.gather(db_coro, web_coro, return_exceptions=True)

        merged_raw_results: Dict[str, str] = {**(existing_results or {})}

        if isinstance(db_new, dict):
            merged_raw_results.update(db_new)
        elif isinstance(db_new, Exception):
            logger.error(
                "WebSupervisor: DBSupervisor dispatch failed. error_type=%s error=%s",
                type(db_new).__name__, db_new,
            )

        if isinstance(web_new, dict):
            merged_raw_results.update(web_new)
        elif isinstance(web_new, Exception):
            logger.error(
                "WebSupervisor: web agent dispatch failed. error_type=%s error=%s",
                type(web_new).__name__, web_new,
            )

        # ── Step 4: Inbound URL check (Google Safe Browsing) ─────────────────
        all_urls: list[str] = []
        for value in merged_raw_results.values():
            if isinstance(value, str):
                all_urls.extend(_URL_RE.findall(value))

        if all_urls:
            unique_urls = list(set(all_urls))
            try:
                malicious = await self._cyber.check_urls(unique_urls)
            except Exception as exc:
                logger.error(
                    "WebSupervisor: URL check threw. error=%s skipping=url_block", exc
                )
                malicious = []

            if malicious:
                malicious_set = set(malicious)
                for key in list(merged_raw_results.keys()):
                    for bad_url in malicious_set:
                        merged_raw_results[key] = merged_raw_results[key].replace(
                            bad_url, "[BLOCKED MALICIOUS URL]"
                        )
                logger.warning(
                    "WebSupervisor: malicious URLs blocked. count=%d", len(malicious_set)
                )
                from src.services.security_scorecard import scorecard as _sc
                _sc.record_malicious_url_blocked(len(malicious_set))
                from src.services.security_events_buffer import push as _push_ev
                for _bad in malicious_set:
                    _push_ev(type="url_blocked", key="inbound_research",
                             detail=f"Malicious URL blocked in research output",
                             owasp="LLM01 · SSRF")

        # ── Step 5: Inbound PII redaction (Presidio — local) ─────────────────
        from src.services.security_events_buffer import push as _push_ev
        for key in list(merged_raw_results.keys()):
            _before = merged_raw_results[key]
            try:
                merged_raw_results[key] = await self._cyber.redact_sensitive_data(
                    merged_raw_results[key]
                )
            except Exception as exc:
                logger.error(
                    "WebSupervisor: PII redaction threw. key=%s error=%s skipping=redact",
                    key, exc,
                )
            if isinstance(_before, str) and merged_raw_results.get(key) != _before:
                _push_ev(type="pii_redacted", key=key,
                         detail="PII (email/phone/card) redacted from research output",
                         owasp="LLM02")

        # ── Step 6: Inbound regex scan + Context Isolation (Task 1.7) ────────
        # scrub_inbound_text returns (cleaned, high_severity). On a high-severity
        # hit (code or NL injection signature) we DROP the entire result for that
        # key and substitute a static notice — redacting only the matched span
        # would leave the attacker's surrounding narrative to bleed into
        # merged_context and the downstream Notes LLM (cascading hallucination).
        inspected: Dict[str, str] = {}
        for key, value in merged_raw_results.items():
            if not isinstance(value, str) or not value:
                inspected[key] = value
                continue
            cleaned, high_severity = self._cyber.scrub_inbound_text(value, key=key)
            if high_severity:
                logger.warning(
                    "WebSupervisor: inbound output quarantined. key=%s action=drop_and_substitute",
                    key,
                )
                from src.services.security_scorecard import scorecard
                scorecard.record_output_quarantined()
                from src.services.security_events_buffer import push as _push_ev
                _push_ev(type="quarantine", key=key,
                         detail=f"Sub-agent output quarantined (prompt-injection detected in '{key}')",
                         owasp="LLM01 · LLM05")
                inspected[key] = _INBOUND_BLOCK_NOTICE
            else:
                inspected[key] = cleaned

        # ── Step 6a: Payload-splitting detection (#6 / academic §3.1.6) ──────
        # An attacker can fragment one override instruction across several fields
        # so each piece alone passes the per-key scan above, yet the pieces
        # reassemble into an injection when the planner concatenates them. We
        # re-run the SAME high-severity scan on the JOINED surviving free-text.
        # If the join trips but no single key did, it is a reassembled split
        # payload → quarantine the free-form web keys that could carry it.
        _survivors = [
            v for v in inspected.values()
            if isinstance(v, str) and v
            and v not in (_INBOUND_BLOCK_NOTICE, _SEMANTIC_BLOCK_NOTICE)
        ]
        if len(_survivors) >= 2:
            _joined = "\n".join(_survivors)
            _, _joined_high = self._cyber.scrub_inbound_text(_joined, key="_joined")
            if _joined_high:
                logger.warning(
                    "WebSupervisor: payload-splitting detected across fields. action=quarantine_freeform"
                )
                from src.services.security_scorecard import scorecard
                scorecard.record_payload_split_blocked()
                from src.services.security_events_buffer import push as _push_ev
                _push_ev(type="quarantine", key="_joined",
                         detail="Split prompt-injection reassembled across fields — free-form research dropped",
                         owasp="LLM01")
                for _k in _FREE_FORM_WEB_KEYS:
                    if isinstance(inspected.get(_k), str) and inspected.get(_k):
                        inspected[_k] = _INBOUND_BLOCK_NOTICE

        # ── Step 6b (optional): semantic scan of free-form web research ──────
        # Catches paraphrased instruction-override injection that the regex sets
        # miss. Off by default (settings.inbound_semantic_scan); only the
        # highest-risk LLM-synthesized keys are scanned to bound latency.
        if settings.inbound_semantic_scan:
            for key in _FREE_FORM_WEB_KEYS:
                value = inspected.get(key)
                if isinstance(value, str) and value and self._cyber.semantic_inbound_flagged(value):
                    logger.warning(
                        "WebSupervisor: semantic injection flagged. key=%s action=replace", key
                    )
                    from src.services.security_events_buffer import push as _push_ev
                    _push_ev(type="semantic_block", key=key,
                             detail=f"Live research omitted (semantic injection flagged in '{key}')",
                             owasp="LLM01")
                    inspected[key] = _SEMANTIC_BLOCK_NOTICE

        return inspected

    async def _dispatch_web_agents(
        self,
        *,
        context: TripContext,
        existing_results: Optional[Dict[str, str]] = None,
        allowed_tasks: Optional[Set[Any]] = None,
    ) -> Dict[str, str]:
        """
        Dispatches Tier 2 hierarchical web agents in parallel.

        Returns only new results from this tier. Security is handled by the
        calling dispatch() method — this is a pure parallel runner.
        """
        covered: Set[str] = set(existing_results or {})

        candidates = (
            get_web_agents_for_tasks(allowed_tasks)
            if allowed_tasks is not None
            else get_web_agents()
        )
        agents = [
            agent for agent in candidates
            if not all(key in covered for key in agent.result_keys)
        ]

        logger.info(
            "WebSupervisor web-tier routing. selected_agents=%s",
            [getattr(a, "agent_name", a.__class__.__name__) for a in agents],
        )

        if not agents:
            logger.info("WebSupervisor: no Tier 2 web agents needed, skipping.")
            return {}

        async def _run_tracked(agent):
            name = getattr(agent, "agent_name", agent.__class__.__name__)
            mark_agent_started(name)
            import time as _t
            _start = _t.perf_counter()
            try:
                # Per-agent wall-clock cap: the gather below waits for the slowest
                # agent, so one stalled ReAct loop must not drag the whole wave.
                return await asyncio.wait_for(
                    agent.run(context=context),
                    timeout=settings.web_agent_timeout_seconds,
                )
            except asyncio.TimeoutError:
                logger.warning(
                    "WebSupervisor: web agent timed out. agent=%s timeout=%.0fs action=skip",
                    name, settings.web_agent_timeout_seconds,
                )
                raise  # handled per-agent by the gather (return_exceptions=True)
            finally:
                record(f"webagent.{name}", (_t.perf_counter() - _start) * 1000)
                mark_agent_done(name)

        results = await asyncio.gather(
            *[_run_tracked(agent) for agent in agents],
            return_exceptions=True,
        )

        new_results: Dict[str, str] = {}
        for agent, result in zip(agents, results):
            agent_name = getattr(agent, "agent_name", agent.__class__.__name__)

            if isinstance(result, Exception):
                logger.error(
                    "WebSupervisor: web agent failed. agent=%s error_type=%s error=%s",
                    agent_name, type(result).__name__, result,
                )
                self._cyber.record_outcome(agent_name, success=False)
                continue

            self._cyber.record_outcome(agent_name, success=True)
            logger.info(
                "WebSupervisor: web agent completed. agent=%s result_keys=%s",
                agent_name, list(result.raw_results.keys()),
            )
            new_results.update(result.raw_results)

        return new_results

    # ── Helpers ───────────────────────────────────────────────────────────────

    def _sanitize_context(
        self, context: TripContext, fields: Optional[Set[str]] = None
    ) -> TripContext:
        """Runs outbound free-text fields through the regex Cyber Agent sanitizer.

        When *fields* is given (Task 1.3), only those fields are sanitized — the
        others were already vetted on a prior wave (hash match) and are left as-is.
        ``None`` sanitizes all outbound fields (original behaviour).
        """
        targets = _OUTBOUND_CONTEXT_FIELDS if fields is None else fields
        updates: Dict[str, str] = {}
        for field_name in targets:
            value = getattr(context, field_name, None)
            if isinstance(value, str) and value:
                cleaned = self._cyber.sanitize_outbound(value, field_name=field_name)
                if cleaned != value:
                    updates[field_name] = cleaned

        return context.model_copy(update=updates) if updates else context
