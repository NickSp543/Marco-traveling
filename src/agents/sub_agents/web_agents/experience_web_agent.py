"""
Experience Web Agent — live research for events and local brewing scene.

Responsibilities (per Epic 3 decomposition):
  FETCH_LIVE_EVENTS  — upcoming concerts, shows, and festivals (Ticketmaster)
  FETCH_BREWERIES    — local craft brewery listings (Open Brewery DB)
  experience_web_research — synthesized activity & culture summary

Tools:
  fetch_live_events      — SerpAPI Google Events → Ticketmaster → static fallback
  fetch_local_breweries  — Open Brewery DB (text fallback)

Performance design (no build/node change — internals only):
  Both tools are parametric (keyed only on destination_city), so an LLM ReAct
  loop adds nothing but latency and token spend. This agent now mirrors
  ManagerWebAgent: it calls both tools CONCURRENTLY with deterministic args and
  composes the result directly, with NO per-agent LLM call. That removes it from
  the Groq free-tier tokens-per-minute budget, which was the real bottleneck.

Security:
  Tool args are deterministic (not LLM-chosen), so the in-loop injection/egress
  risks `secure_tool` guards against don't apply. Inbound output is still
  scrubbed by the CyberAgent perimeter (WebSupervisor Steps 4-6).
"""

from __future__ import annotations

import asyncio
from typing import Tuple

from src.agents.sub_agents.base import BaseSubAgent
from src.models.planner import PlannerTaskType, PlannerToolResults
from src.models.trip_context import TripContext
from src.tools.web_api_tools import fetch_live_events, fetch_local_breweries
from src.utils.logger import get_logger

logger = get_logger("experience_web_agent")


class ExperienceWebAgent(BaseSubAgent):
    """
    Web research agent for live events and local breweries.

    Owns FETCH_LIVE_EVENTS and FETCH_BREWERIES plus a short composed brief
    (experience_web_research). Direct concurrent tool calls — no LLM, no shared
    state across concurrent sessions.
    """

    agent_name = "experience_web_agent"
    result_keys: Tuple[str, ...] = (
        PlannerTaskType.FETCH_LIVE_EVENTS.value,   # "fetch_live_events"
        PlannerTaskType.FETCH_BREWERIES.value,      # "fetch_breweries"
        "experience_web_research",
    )

    async def run(self, *, context: TripContext) -> PlannerToolResults:
        result = PlannerToolResults()

        if not context.destination_city:
            logger.info("experience_web_agent. destination_city=None skipping=True")
            return result

        city = context.destination_city

        # ── Concurrent direct tool calls (no ReAct loop, no LLM) ─────────────
        events_raw, breweries_raw = await asyncio.gather(
            fetch_live_events.ainvoke({"city": city}),
            fetch_local_breweries.ainvoke({"city": city}),
            return_exceptions=True,
        )

        events_text = "" if isinstance(events_raw, Exception) else str(events_raw).strip()
        breweries_text = "" if isinstance(breweries_raw, Exception) else str(breweries_raw).strip()

        if isinstance(events_raw, Exception):
            logger.warning("experience_web_agent.events_failed error=%s", events_raw)
        elif events_text:
            result.raw_results[PlannerTaskType.FETCH_LIVE_EVENTS.value] = events_text

        if isinstance(breweries_raw, Exception):
            logger.warning("experience_web_agent.breweries_failed error=%s", breweries_raw)
        elif breweries_text:
            result.raw_results[PlannerTaskType.FETCH_BREWERIES.value] = breweries_text

        # Compose a short brief directly from tool output (no LLM synthesis).
        brief_parts = []
        if events_text:
            brief_parts.append(f"Upcoming events:\n{events_text}")
        if breweries_text:
            brief_parts.append(f"Local breweries & taprooms:\n{breweries_text}")
        if brief_parts:
            result.raw_results["experience_web_research"] = "\n\n".join(brief_parts)
        else:
            result.raw_results["experience_web_research"] = (
                f"Live experience research unavailable for {city}. "
                "Static activity data from the knowledge base will be used."
            )

        logger.info(
            "experience_web_agent.completed. destination=%s keys=%s",
            city, list(result.raw_results.keys()),
        )
        return result
