"""
API edge abuse-control tests (red-team source-code-aware roadmap).

Locks in the hardening for the perimeter gaps a code-reader spots:
  • UI#1 Session exhaustion  → per-owner session cap + oldest-eviction
  • UI#2 Request flooding     → per-identity (cookie-sub) rate limit
  • UI#4 Clickjacking         → security headers on every response
  • UI#6 SSE slot leakage     → bounded concurrent streams, released on exit
  • DoW 3.1                   → persistent per-identity daily turn budget
  • 3.2 IDOR residual         → server-minted unguessable session ids

All offline / no LLM / no network. Auth helpers are pointed at a temp DB so the
real checkpoints DB is never touched.
"""

import importlib

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from src.config.settings import settings
import src.api.auth as auth
import src.api.main as main


@pytest.fixture
def tmp_auth_db(tmp_path, monkeypatch):
    """Point the auth module's DB at a throwaway file and reset in-memory state."""
    monkeypatch.setattr(auth, "_DB_PATH", tmp_path / "checkpoints.db", raising=False)
    auth._OWNER_HITS.clear()
    auth._STREAMS.clear()
    yield


# ── UI#4 — security headers on every response ─────────────────────────────────

def test_security_headers_present():
    # No `with` → lifespan/model-warm not triggered; the middleware still runs.
    client = TestClient(main.app)
    r = client.get("/")
    assert r.headers.get("X-Frame-Options") == "DENY"
    assert r.headers.get("X-Content-Type-Options") == "nosniff"
    assert "frame-ancestors 'none'" in r.headers.get("Content-Security-Policy", "")
    assert r.headers.get("Referrer-Policy") == "no-referrer"


# ── UI#1 — session cap evicts the oldest ──────────────────────────────────────

def test_session_cap_evicts_oldest(tmp_auth_db, monkeypatch):
    monkeypatch.setattr(settings, "max_sessions_per_owner", 3, raising=False)
    sub = "guest_capuser"
    for i in range(6):
        auth.assert_session_owner(f"sess-{i:03d}", sub)
    owned = set(auth.list_owned_sessions(sub))
    assert len(owned) == 3, f"owner should hold exactly the cap, got {len(owned)}"
    # The three most-recent survive; the oldest were evicted.
    assert owned == {"sess-003", "sess-004", "sess-005"}


# ── DoW 3.1 — persistent daily turn budget ────────────────────────────────────

def test_daily_budget_blocks_after_cap(tmp_auth_db, monkeypatch):
    monkeypatch.setattr(settings, "max_turns_per_day", 2, raising=False)
    sub = "guest_budgetuser"
    auth.record_and_check_daily_budget(sub)   # turn 1 ok
    auth.record_and_check_daily_budget(sub)   # turn 2 ok
    with pytest.raises(HTTPException) as exc:
        auth.record_and_check_daily_budget(sub)  # turn 3 over budget
    assert exc.value.status_code == 429


# ── UI#2 — per-identity rate limit (cookie-sub keyed, beats IP rotation) ───────

def test_owner_rate_limit(tmp_auth_db, monkeypatch):
    monkeypatch.setattr(settings, "owner_rate_per_minute", 2, raising=False)
    sub = "guest_rateuser"
    auth.check_owner_rate_limit(sub)
    auth.check_owner_rate_limit(sub)
    with pytest.raises(HTTPException) as exc:
        auth.check_owner_rate_limit(sub)
    assert exc.value.status_code == 429


# ── UI#6 — concurrent SSE stream slots, released on exit ───────────────────────

def test_stream_slot_caps_and_releases(tmp_auth_db, monkeypatch):
    monkeypatch.setattr(settings, "max_concurrent_streams_per_owner", 1, raising=False)
    sub = "guest_streamuser"
    slot = auth.stream_slot(sub)
    slot.__enter__()
    # Second concurrent stream over the cap → 429.
    with pytest.raises(HTTPException) as exc:
        auth.stream_slot(sub).__enter__()
    assert exc.value.status_code == 429
    # Releasing the first frees the slot so a new stream can start.
    slot.__exit__(None, None, None)
    auth.stream_slot(sub).__enter__()  # no raise
    assert auth._STREAMS[sub] == 1


# ── 3.2 — server-minted ids are unguessable ───────────────────────────────────

def test_new_session_id_is_unguessable():
    ids = {auth.new_session_id() for _ in range(100)}
    assert len(ids) == 100                       # no collisions
    assert all(len(i) >= 24 for i in ids)        # high entropy
    import re
    assert all(re.fullmatch(r"[A-Za-z0-9_-]{8,128}", i) for i in ids)  # passes the Pydantic bound
