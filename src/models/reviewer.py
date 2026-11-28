"""
Reviewer result model — structured output from the plan review step.

Designed to be consumed by:
  - main.py (renders compact summary for all users, full panel for admin)
  - Student 5 (UI rendering via score + structured lists)
  - Future graph nodes that act on review feedback
"""

from dataclasses import dataclass, field
from typing import List


@dataclass
class ReviewResult:
    """
    Structured output of the reviewer agent.

    score       — 0–10 quality score
    summary     — one-line verdict shown to all users
    strengths   — what the plan does well (2–3 points)
    issues      — specific gaps or errors found
    suggestions — concrete improvements (actionable, not vague)
    raw_text    — full LLM output kept for logging and backward compat
    """

    score: int
    summary: str
    strengths: List[str] = field(default_factory=list)
    issues: List[str] = field(default_factory=list)
    suggestions: List[str] = field(default_factory=list)
    raw_text: str = ""
