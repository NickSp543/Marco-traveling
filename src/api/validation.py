"""
API-boundary input validation (Vector 2 — Zero-Trust payload constraints).

These models/constraints sit IN FRONT of the LangGraph graph: a malformed or
oversized payload is rejected with HTTP 422 *before* it reaches the `validator`
node (CLAUDE.md invariant #1) or spends any LLM / Serper budget. They mirror the
limits the React UI applies, enforced server-side so a direct API caller cannot
bypass them. No LangGraph core logic is touched.
"""
from __future__ import annotations

from typing import Annotated, Literal, Optional

from fastapi import Path, Query
from pydantic import BaseModel, StringConstraints

# session_id == LangGraph thread_id. Permissive enough for every real format the
# UI mints: guest `crypto.randomUUID()`, Google `"<sub>_<uuid>"`, and admin
# `"<id>ADMIN00"` — but rejects path traversal, spaces, and injection payloads.
_SESSION_PATTERN = r"^[A-Za-z0-9_-]{8,128}$"

SessionId = Annotated[
    str, StringConstraints(pattern=_SESSION_PATTERN, strip_whitespace=True)
]

# A single chat message: non-empty, whitespace-trimmed, hard length cap.
MessageStr = Annotated[
    str, StringConstraints(min_length=1, max_length=4000, strip_whitespace=True)
]


class ChatRequest(BaseModel):
    """Body for POST /chat and POST /session/{id}/debug-chat."""
    session_id: SessionId
    message: MessageStr


class ResumeRequest(BaseModel):
    """Body for POST /session/{id}/resume.

    `action` is constrained to exactly the decisions `hitl_approval_node`
    accepts (the React decisionMap output: approve→approved, reject→edit,
    cancel→cancelled). An out-of-vocabulary action is rejected with 422 instead
    of being forwarded as the graph's `decision`.
    """
    action: Literal["approved", "edit", "cancelled"]
    feedback: Annotated[str, StringConstraints(max_length=2000)] = ""


class RenameRequest(BaseModel):
    """Body for PATCH /session/{id} (replaces the unvalidated `data: dict`)."""
    name: Annotated[
        str, StringConstraints(min_length=1, max_length=80, strip_whitespace=True)
    ]


class AuthRequest(BaseModel):
    """Body for POST /auth/session (Vector 3).

    Either a Google ID token (`credential`) OR `guest=true`. The endpoint mints a
    signed HTTP-only cookie and never echoes the credential back.
    """
    credential: Annotated[Optional[str], StringConstraints(max_length=4096)] = None
    guest: bool = False


# For endpoints with no request body — validate the path / query parameters
# directly (the SSE GET stream carries its inputs this way).
SessionIdPath = Annotated[str, Path(pattern=_SESSION_PATTERN, max_length=128)]
MessageQuery = Annotated[str, Query(min_length=1, max_length=4000)]
CaptchaQuery = Annotated[Optional[str], Query(max_length=2048)]
