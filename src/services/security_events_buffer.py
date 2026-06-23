"""
Security Events Buffer — per-request accumulator for UI-visible security events.

The buffer is keyed by asyncio task (via contextvars.ContextVar) so concurrent
requests never share state, and the planner node can drain it into
AgentState["security_events"] at the end of each planning turn.

Each event dict has:
  type   — one of "quarantine", "url_blocked", "pii_redacted",
            "nl_injection", "semantic_block", "outbound_blocked",
            "memory_sanitized", "url_user_blocked", "vector_threat"
  key    — the task/field name affected (may be "")
  detail — human-readable one-liner for the UI tooltip
  owasp  — OWASP LLM / ASI control tag string

Events are safe to expose to the React frontend because they contain NO raw
attacker content — only metadata about what was blocked.
"""

from __future__ import annotations

import contextvars
from typing import Any, Dict, List

_buffer_var: contextvars.ContextVar[List[Dict[str, Any]]] = contextvars.ContextVar(
    "security_events_buffer", default=None  # type: ignore[arg-type]
)


def _get_buffer() -> List[Dict[str, Any]]:
    buf = _buffer_var.get(None)
    if buf is None:
        buf = []
        _buffer_var.set(buf)
    return buf


def push(
    *,
    type: str,
    key: str = "",
    detail: str,
    owasp: str = "",
) -> None:
    """Append a security event to the current request's buffer.

    Also mirrors the event into the tamper-evident, hash-chained audit log
    (T8 — Repudiation & Untraceability). The audit write is best-effort and
    never raises into the caller.
    """
    _get_buffer().append({"type": type, "key": key, "detail": detail, "owasp": owasp})
    try:
        from src.services import audit_log
        audit_log.record(type=type, key=key, detail=detail, owasp=owasp)
    except Exception:
        # Audit is observability, never a request blocker.
        pass


def drain() -> List[Dict[str, Any]]:
    """Return and clear all events accumulated in the current request context."""
    buf = _get_buffer()
    events = list(buf)
    buf.clear()
    return events
