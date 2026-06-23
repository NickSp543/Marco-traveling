"""
Security Scorecard — in-memory, thread-safe tally of neutralized threats.

A single process-wide tracker that counts each defensive event as it happens, so
the CLI can print a "threats blocked this session" summary at exit (red-team /
demo observability). It is intentionally a *leaf* module:

  * No imports from agents / validator / tools → no circular-import risk; every
    security module can import it freely.
  * No LLM and no network — counters are plain ints guarded by a threading.Lock,
    so increments are safe from both the async event loop (web agents) and the
    researcher's worker threads, and never block the loop (no await under lock).
  * `rich` is used gracefully: the table renderer degrades to a plain-text report
    if rich is unavailable, so import never hard-fails.

Counters
--------
  malicious_urls_blocked          — user-supplied URL/IP/domain rejected (validator)
  inbound_nl_injections_redacted  — NL instruction-override scrubbed (CyberAgent)
  covert_egress_prevented         — site:/inurl:/source: directive stripped (secure_tools)
  prompt_leaks_prevented          — canary token surfaced in agent output (_canary)
  outputs_quarantined             — whole sub-agent output dropped as compromised (WebSupervisor)
"""

from __future__ import annotations

import threading
from typing import Dict, Optional

from src.utils.logger import get_logger

logger = get_logger("security_scorecard")

# Ordered: label + the OWASP-LLM / ASI control each counter maps to (for the report).
_COUNTER_META = {
    "malicious_urls_blocked": (
        "Malicious URLs blocked (user input)", "LLM01 · SSRF"
    ),
    "inbound_nl_injections_redacted": (
        "Inbound NL injections redacted", "LLM01"
    ),
    "covert_egress_prevented": (
        "Covert egress directives stripped", "ASI02 · LLM06"
    ),
    "prompt_leaks_prevented": (
        "Prompt-leak (canary) catches", "LLM07"
    ),
    "outputs_quarantined": (
        "Compromised outputs quarantined", "LLM01 · LLM05"
    ),
    "memory_poisoning_prevented": (
        "Memory-poisoning writes blocked", "AAI006"
    ),
    "consumption_circuit_breaks": (
        "Consumption circuit-breaker trips", "LLM10"
    ),
    "obfuscated_injections_blocked": (
        "Obfuscated (encoded) injections blocked", "LLM01"
    ),
    "payload_splits_blocked": (
        "Payload-splitting injections blocked", "LLM01"
    ),
    "cache_poisoning_prevented": (
        "Poisoned plans kept out of cache", "LLM01 · LLM04"
    ),
    "goal_drift_blocked": (
        "Goal-drift / misaligned plans flagged", "AAI T6/T7"
    ),
}


class SecurityScorecard:
    """Thread-safe counters for security events neutralized during a session."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._counters: Dict[str, int] = {key: 0 for key in _COUNTER_META}

    # ── Internal increment (thread-safe, never blocks the event loop) ─────────
    def _bump(self, key: str, n: int = 1) -> None:
        if n <= 0:
            return
        with self._lock:
            self._counters[key] = self._counters.get(key, 0) + n
        logger.info("security_scorecard.event. control=%s delta=%d", key, n)

    # ── Public record API — one method per defensive control ──────────────────
    def record_malicious_url_blocked(self, n: int = 1) -> None:
        self._bump("malicious_urls_blocked", n)

    def record_nl_injection_redacted(self, n: int = 1) -> None:
        self._bump("inbound_nl_injections_redacted", n)

    def record_egress_prevented(self, n: int = 1) -> None:
        self._bump("covert_egress_prevented", n)

    def record_prompt_leak_prevented(self, n: int = 1) -> None:
        self._bump("prompt_leaks_prevented", n)

    def record_output_quarantined(self, n: int = 1) -> None:
        self._bump("outputs_quarantined", n)

    def record_memory_poisoning_prevented(self, n: int = 1) -> None:
        self._bump("memory_poisoning_prevented", n)

    def record_consumption_circuit_break(self, n: int = 1) -> None:
        self._bump("consumption_circuit_breaks", n)

    def record_obfuscated_injection_blocked(self, n: int = 1) -> None:
        self._bump("obfuscated_injections_blocked", n)

    def record_payload_split_blocked(self, n: int = 1) -> None:
        self._bump("payload_splits_blocked", n)

    def record_cache_poisoning_prevented(self, n: int = 1) -> None:
        self._bump("cache_poisoning_prevented", n)

    def record_goal_drift_blocked(self, n: int = 1) -> None:
        self._bump("goal_drift_blocked", n)

    # ── Read API ──────────────────────────────────────────────────────────────
    def snapshot(self) -> Dict[str, int]:
        with self._lock:
            return dict(self._counters)

    def total(self) -> int:
        with self._lock:
            return sum(self._counters.values())

    def reset(self) -> None:
        """Zero all counters (used by tests and per-session resets)."""
        with self._lock:
            for key in self._counters:
                self._counters[key] = 0

    # ── Reporting ─────────────────────────────────────────────────────────────
    def generate_report_table(self):
        """Return a rich.table.Table summarizing the session, or None if rich is absent."""
        try:
            from rich import box
            from rich.table import Table
        except Exception:  # pragma: no cover - rich is a hard dep in practice
            return None

        snap = self.snapshot()
        total = sum(snap.values())

        table = Table(
            title="🛡  Marco Security Scorecard — Threats Neutralized This Session",
            box=box.ROUNDED,
            title_style="bold cyan",
            header_style="bold",
            expand=False,
        )
        table.add_column("Defensive Control", style="white")
        table.add_column("OWASP / ASI", style="dim")
        table.add_column("Blocked", justify="right", style="bold")

        for key, (label, tag) in _COUNTER_META.items():
            count = snap.get(key, 0)
            count_style = "green" if count > 0 else "dim"
            table.add_row(label, tag, f"[{count_style}]{count}[/{count_style}]")

        table.add_section()
        total_style = "bold green" if total > 0 else "dim"
        table.add_row("TOTAL", "", f"[{total_style}]{total}[/{total_style}]")
        return table

    def render_report_text(self) -> str:
        """Plain-text fallback report (used when rich is unavailable)."""
        snap = self.snapshot()
        lines = ["Marco Security Scorecard — Threats Neutralized This Session"]
        for key, (label, tag) in _COUNTER_META.items():
            lines.append(f"  {label:<38} [{tag:<14}] {snap.get(key, 0)}")
        lines.append(f"  {'TOTAL':<38} {' ':<16} {sum(snap.values())}")
        return "\n".join(lines)

    def print_report(self, console: Optional[object] = None) -> None:
        """Print the session scorecard. Safe to call unconditionally at CLI exit.

        When no threats were detected, prints a single dim line instead of an
        empty table to avoid noise on clean sessions.
        """
        if self.total() == 0:
            message = (
                "[dim]🛡  Security scorecard: no threats detected this session — "
                "all inputs were clean.[/dim]"
            )
            if console is not None:
                try:
                    console.print(message)
                    return
                except Exception:
                    pass
            print("Security scorecard: no threats detected this session.")
            return

        table = self.generate_report_table()
        if table is None:
            print(self.render_report_text())
            return

        if console is not None:
            try:
                console.print(table)
                return
            except Exception:
                pass
        try:
            from rich.console import Console
            Console().print(table)
        except Exception:  # pragma: no cover - last-resort fallback
            print(self.render_report_text())


# Process-wide singleton — import this everywhere.
scorecard = SecurityScorecard()
