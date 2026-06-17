"""
Transport Web Agent — live research for flights, transport alternatives,
visa / entry requirements, AND destination geocoding.

Responsibilities (per Epic 3 decomposition):
  GEOCODE_LOCATION      — coordinates for the destination city
  transport_live_research — narrative: flights, ground transport, visa updates

Tools:
  tavily_transport_search  — live flight / transport / visa research via Tavily
  geocode_location         — precise coordinates via OpenCage (static fallback)

Performance design (no build/node change — internals only):
  Both tools are fully parametric — their arguments derive deterministically from
  TripContext — so an LLM ReAct loop adds nothing but latency and token spend.
  This agent now mirrors ManagerWebAgent: it calls both tools CONCURRENTLY with
  deterministic args and stores the results directly, with NO per-agent LLM call.
  That removes the agent from the (free-tier) Groq tokens-per-minute budget
  entirely, which was the real bottleneck — the ReAct summaries were being
  throttled by the 6k TPM limit, not by Python.

Security:
  Because the tool args are deterministic (not LLM-chosen), the in-loop
  argument-exfiltration / egress-steering risks that `secure_tool` guards against
  do not apply here. Inbound tool output is still scrubbed by the CyberAgent
  perimeter (WebSupervisor Steps 4-6) before it reaches merged_context — the same
  guarantee ManagerWebAgent relies on.
"""

from __future__ import annotations

import asyncio
from typing import Tuple

from src.agents.sub_agents.base import BaseSubAgent
from src.models.planner import PlannerTaskType, PlannerToolResults
from src.models.trip_context import TripContext
from src.tools.web_api_tools import geocode_location, tavily_transport_search
from src.utils.logger import get_logger

logger = get_logger("transport_web_agent")


class TransportWebAgent(BaseSubAgent):
    """
    Web research agent for live transport data and geocoding.

    Owns GEOCODE_LOCATION (deterministic) and a live transport-intelligence
    blob (transport_live_research). Direct concurrent tool calls — no LLM, no
    shared state between concurrent planning sessions.
    """

    agent_name = "transport_web_agent"
    result_keys: Tuple[str, ...] = (
        PlannerTaskType.GEOCODE_LOCATION.value,   # "geocode_location"
        "transport_live_research",
    )

    async def run(self, *, context: TripContext) -> PlannerToolResults:
        result = PlannerToolResults()

        if not context.destination_city:
            logger.info("transport_web_agent. destination_city=None skipping=True")
            return result

        city = context.destination_city
        origin = context.origin_country or context.origin_airport or "abroad"
        month_str = f" in {context.travel_month}" if context.travel_month else ""

        tavily_query = (
            f"cheapest round-trip flights from {origin} to {city}{month_str}; "
            f"{origin} passport visa requirements {city} official embassy"
        )

        fallback = (
            f"Live transport research unavailable for {city}. "
            "Consult airline websites and your destination's official embassy site "
            "for current visa and entry requirements."
        )

        # ── Concurrent direct tool calls (no ReAct loop, no LLM) ─────────────
        geo_raw, tavily_raw = await asyncio.gather(
            geocode_location.ainvoke({"city": city}),
            tavily_transport_search.ainvoke({"query": tavily_query}),
            return_exceptions=True,
        )

        if isinstance(geo_raw, Exception):
            logger.warning("transport_web_agent.geocode_failed error=%s", geo_raw)
        else:
            result.raw_results[PlannerTaskType.GEOCODE_LOCATION.value] = str(geo_raw)

        if isinstance(tavily_raw, Exception):
            logger.error("transport_web_agent.tavily_failed error=%s", tavily_raw)
            result.raw_results["transport_live_research"] = fallback
        else:
            text = str(tavily_raw).strip()
            result.raw_results["transport_live_research"] = text or fallback

        logger.info(
            "transport_web_agent.completed. destination=%s keys=%s",
            city, list(result.raw_results.keys()),
        )
        return result
