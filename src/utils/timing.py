"""
Lightweight performance timing for the travel planner.

Every timed block writes one JSON line to ``logs/timings.jsonl`` and a
human-readable line to the shared ``travel_agent.log``. The JSONL file is the
machine-readable source the analyzer (``scripts/analyze_timings.py``) aggregates.

Design notes
------------
* ``set_request()`` stamps a request id/label onto every event that follows it.
  The planner runs in a child thread (ThreadPoolExecutor → asyncio.run), and
  contextvars do NOT cross that boundary, so we use a module-level current
  request guarded by a lock. Requests in our test harness are processed
  sequentially, so a single global is correct and simple.
* ``timed`` (sync) and ``atimed`` (async) are context managers; ``timed_node``
  wraps a LangGraph node callable. All are no-throw — instrumentation must never
  break the request it is measuring.
"""

from __future__ import annotations

import json
import threading
import time
from contextlib import asynccontextmanager, contextmanager
from functools import wraps
from typing import Optional

from src.utils.logger import LOG_DIR, get_logger

TIMING_LOG = LOG_DIR / "timings.jsonl"

logger = get_logger("timing")

_lock = threading.Lock()
_current = {"id": "-", "label": ""}


def set_request(request_id: str, label: str = "") -> None:
    """Stamp the active request id/label onto all subsequent timing events."""
    with _lock:
        _current["id"] = request_id
        _current["label"] = label[:120]


def record(label: str, duration_ms: float, **extra) -> None:
    """Append one timing event. Never raises."""
    try:
        with _lock:
            req_id = _current["id"]
            req_label = _current["label"]
        rec = {
            "ts": round(time.time(), 3),
            "request_id": req_id,
            "request_label": req_label,
            "label": label,
            "duration_ms": round(duration_ms, 1),
        }
        if extra:
            rec.update(extra)
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        line = json.dumps(rec, ensure_ascii=False)
        with _lock:
            with open(TIMING_LOG, "a", encoding="utf-8") as fh:
                fh.write(line + "\n")
        logger.info("TIMING %-32s %8.1f ms  req=%s", label, duration_ms, req_id)
    except Exception as exc:  # pragma: no cover - timing must never break a request
        logger.debug("timing record failed for %s: %s", label, exc)


@contextmanager
def timed(label: str, **extra):
    """Synchronous timing context manager."""
    start = time.perf_counter()
    try:
        yield
    finally:
        record(label, (time.perf_counter() - start) * 1000, **extra)


@asynccontextmanager
async def atimed(label: str, **extra):
    """Asynchronous timing context manager."""
    start = time.perf_counter()
    try:
        yield
    finally:
        record(label, (time.perf_counter() - start) * 1000, **extra)


def timed_node(label: str, fn):
    """Wrap a (synchronous) LangGraph node so each invocation is timed."""

    @wraps(fn)
    def wrapper(state):
        start = time.perf_counter()
        try:
            return fn(state)
        finally:
            record(f"node.{label}", (time.perf_counter() - start) * 1000)

    return wrapper
