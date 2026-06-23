"""
Tamper-evident security audit log — OWASP Agentic T8 (Repudiation & Untraceability).

Every neutralized security event (quarantine, URL block, memory sanitization, …)
is appended to an HMAC **hash-chained** SQLite table. Each row stores:

    row_hash = HMAC_SHA256(key, prev_hash | ts | type | key | detail | owasp)

so a single altered or deleted row breaks the chain and is detectable via
`verify_chain()`. This is exactly the OWASP T8 mitigation: "AI-generated logs
cryptographically signed and immutable for regulatory compliance."

Design (mirrors security_scorecard / security_events_buffer):
  * **Leaf module** — imports only stdlib + settings + logger; no agent imports,
    so any security module can call it without circular-import risk.
  * **Never raises into the caller** — all DB work is wrapped; a logging failure
    must never break a request (availability > audit completeness).
  * **No LLM, no network.** Pure SQLite + hmac/hashlib (stdlib).
  * Events contain only *metadata* about what was blocked — never raw attacker
    content — so the table is safe to retain and export.
"""

from __future__ import annotations

import hashlib
import hmac
import sqlite3
import threading
from datetime import datetime, timezone
from typing import List, Optional, Tuple

from src.config.settings import settings
from src.utils.logger import get_logger

logger = get_logger("audit_log")

_GENESIS = "0" * 64  # prev_hash of the first row
_lock = threading.Lock()
_initialized = False


def _db_path() -> str:
    path = settings.cache_dir / "security_audit.db"
    path.parent.mkdir(parents=True, exist_ok=True)
    return str(path)


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(_db_path(), timeout=5.0)
    conn.execute("PRAGMA journal_mode=WAL;")
    return conn


def _ensure_schema(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS security_audit (
            id        INTEGER PRIMARY KEY AUTOINCREMENT,
            ts        TEXT NOT NULL,
            type      TEXT NOT NULL,
            evt_key   TEXT NOT NULL DEFAULT '',
            detail    TEXT NOT NULL DEFAULT '',
            owasp     TEXT NOT NULL DEFAULT '',
            prev_hash TEXT NOT NULL,
            row_hash  TEXT NOT NULL
        )
        """
    )
    conn.commit()


def _row_hash(prev_hash: str, ts: str, type_: str, key: str, detail: str, owasp: str) -> str:
    payload = f"{prev_hash}|{ts}|{type_}|{key}|{detail}|{owasp}".encode("utf-8")
    return hmac.new(
        settings.audit_hmac_key.encode("utf-8"), payload, hashlib.sha256
    ).hexdigest()


def record(*, type: str, key: str = "", detail: str = "", owasp: str = "") -> None:
    """Append one security event to the hash-chained audit table.

    Best-effort: any failure is logged and swallowed so a request never breaks
    because the audit DB is busy/locked/unavailable.
    """
    if not settings.security_audit_log:
        return
    global _initialized
    ts = datetime.now(timezone.utc).isoformat()
    try:
        with _lock:
            conn = _connect()
            try:
                if not _initialized:
                    _ensure_schema(conn)
                    _initialized = True
                cur = conn.execute(
                    "SELECT row_hash FROM security_audit ORDER BY id DESC LIMIT 1"
                )
                last = cur.fetchone()
                prev_hash = last[0] if last else _GENESIS
                rh = _row_hash(prev_hash, ts, type, key, detail, owasp)
                conn.execute(
                    "INSERT INTO security_audit "
                    "(ts, type, evt_key, detail, owasp, prev_hash, row_hash) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (ts, type, key, detail, owasp, prev_hash, rh),
                )
                conn.commit()
            finally:
                conn.close()
    except Exception as exc:  # never break the request path
        logger.warning("audit_log.record failed (event still counted): %s", exc)


def verify_chain() -> Tuple[bool, Optional[int]]:
    """Recompute the HMAC chain end-to-end.

    Returns (ok, first_bad_id). ok=True means the log is intact; otherwise
    first_bad_id is the id of the first tampered/broken row. Used by forensics
    and tests.
    """
    try:
        with _lock:
            conn = _connect()
            try:
                _ensure_schema(conn)
                rows = conn.execute(
                    "SELECT id, ts, type, evt_key, detail, owasp, prev_hash, row_hash "
                    "FROM security_audit ORDER BY id ASC"
                ).fetchall()
            finally:
                conn.close()
    except Exception as exc:
        logger.warning("audit_log.verify_chain failed: %s", exc)
        return (False, None)

    prev = _GENESIS
    for rid, ts, type_, key, detail, owasp, prev_hash, row_hash in rows:
        if prev_hash != prev:
            return (False, rid)
        expected = _row_hash(prev_hash, ts, type_, key, detail, owasp)
        if expected != row_hash:
            return (False, rid)
        prev = row_hash
    return (True, None)


def tail(n: int = 50) -> List[dict]:
    """Return the last n audit rows (forensic read; admin-only at the API edge)."""
    try:
        with _lock:
            conn = _connect()
            try:
                _ensure_schema(conn)
                rows = conn.execute(
                    "SELECT id, ts, type, evt_key, detail, owasp "
                    "FROM security_audit ORDER BY id DESC LIMIT ?",
                    (max(1, min(n, 1000)),),
                ).fetchall()
            finally:
                conn.close()
    except Exception as exc:
        logger.warning("audit_log.tail failed: %s", exc)
        return []
    return [
        {"id": r[0], "ts": r[1], "type": r[2], "key": r[3], "detail": r[4], "owasp": r[5]}
        for r in rows
    ]
