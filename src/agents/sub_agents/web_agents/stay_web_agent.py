"""
Stay Web Agent — live research for hotel reviews and pricing trends.

Result key:  "stay_live_research"

Performance design (no build/node change — internals only):
  The single Tavily tool is parametric (query derived deterministically from
  TripContext), so an LLM ReAct loop adds nothing but latency and token spend.
  This agent now mirrors ManagerWebAgent: it calls the search tool directly with
  a deterministic query and stores the result, with NO per-agent LLM call. That
  removes it from the Groq free-tier tokens-per-minute budget, which was the real
  bottleneck (its ReAct summary was being throttled by the 6k TPM limit).

Security:
  Tool args are deterministic (not LLM-chosen), so the in-loop injection/egress
  risks `secure_tool` guards against don't apply. Inbound output is still
  scrubbed by the CyberAgent perimeter (WebSupervisor Steps 4-6).
"""

from __future__ import annotations

from typing import Tuple

from src.agents.sub_agents.base import BaseSubAgent
from src.models.planner import PlannerToolResults
from src.tools.web_api_tools import tavily_reviews_search
from src.models.trip_context import TripContext
from src.utils.logger import get_logger

logger = get_logger("stay_web_agent")


class StayWebAgent(BaseSubAgent):
    """
    Web research agent for live hotel and accommodation data.

    Direct tool call — no LLM, no shared state across concurrent sessions.
    """

    agent_name = "stay_web_agent"
    result_keys: Tuple[str, ...] = ("stay_live_research",)

    async def run(self, *, context: TripContext) -> PlannerToolResults:
        result = PlannerToolResults()

        if not context.destination_city:
            logger.info("stay_web_agent. destination_city=None skipping=True")
            return result

        city = context.destination_city
        num_travelers = context.num_travelers or 1
        duration = context.duration_days or 0
        budget_str = (
            "${:,.0f} total".format(context.total_budget)
            if context.total_budget else "flexible budget"
        )
        month_str = context.travel_month or "unspecified month"

        query = (
            f"hotel prices and recent guest reviews {city} "
            f"{num_travelers} travelers {f'{duration} nights' if duration else ''} "
            f"{budget_str} {month_str}: average nightly rate tiers "
            f"budget mid-range luxury, best-reviewed neighbourhoods, current deals"
        )

        fallback = (
            f"Live accommodation research unavailable for {city}. "
            "Check booking platforms (Booking.com, Hotels.com) for current rates."
        )

        # ── Direct tool call (no ReAct loop, no LLM) ─────────────────────────
        try:
            raw = await tavily_reviews_search.ainvoke({"query": query})
            text = str(raw).strip()
            result.raw_results["stay_live_research"] = text or fallback
            logger.info(
                "stay_web_agent.completed. destination=%s output_len=%d",
                city, len(result.raw_results["stay_live_research"]),
            )
        except Exception as exc:
            logger.error(
                "stay_web_agent.failed. destination=%s error_type=%s error=%s",
                city, type(exc).__name__, exc,
            )
            result.raw_results["stay_live_research"] = fallback

        return result
