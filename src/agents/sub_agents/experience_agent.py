"""
Experience sub-agent — fetches activities, weather, restaurants, events,
and local transport for the destination city.
"""

import asyncio
import json
import time

from src.agents.sub_agents.base import BaseSubAgent
from src.models.planner import PlannerToolResults
from src.models.trip_context import TripContext
from src.tools.db_tools import (
    airport_transfer_info,
    events_finder,
    fetch_activities,
    fetch_restaurants,
    fetch_weather,
    local_transport_guide,
)
from src.tools.web_api_tools import (
    fetch_live_attractions_sync,
    fetch_live_events_sync,
    fetch_live_restaurants_sync,
)
from src.utils.logger import get_logger

logger = get_logger("experience_agent")


def _strip_coords(items: list) -> list:
    """
    Drop lat/lng before the result enters the agent pipeline.

    Coordinates are decimals like 139.7454987 that the inbound PII redactor
    (Presidio) mistakes for phone numbers and rewrites to "<PHONE_NUMBER>",
    corrupting the JSON so the planner can't parse it. Coordinates are re-attached
    later, straight from the cached fetchers, in plan_generator._collect_place_coords.
    """
    return [{k: v for k, v in d.items() if k not in ("lat", "lng")} for d in items]


def _activities_live_or_db(city: str) -> str:
    """Dynamic attractions (SerpAPI top sights, cached) → static DB fallback."""
    try:
        live = fetch_live_attractions_sync(city)
    except Exception:
        live = []
    if live:
        return json.dumps(_strip_coords(live), indent=2)
    return fetch_activities.invoke({"city": city})


def _restaurants_live_or_db(city: str) -> str:
    """Dynamic restaurants (SerpAPI Google Maps, cached) → static DB fallback."""
    try:
        live = fetch_live_restaurants_sync(city)
    except Exception:
        live = []
    if live:
        return json.dumps(_strip_coords(live), indent=2)
    return fetch_restaurants.invoke({"city": city})


def _events_live_or_db(city: str, month: str) -> str:
    """Dynamic events (SerpAPI Google Events, cached, venue-tagged) → DB fallback."""
    try:
        live = fetch_live_events_sync(city)
    except Exception:
        live = []
    if live:
        return json.dumps(_strip_coords(live), indent=2)
    return events_finder.invoke({"city": city, "month": month or ""})


class ExperienceAgent(BaseSubAgent):
    """
    Handles:
      - activities
      - restaurants
      - local transport guide
      - weather (when travel month is known)
      - events (when travel month is known)
    """

    agent_name = "experience_agent"
    result_keys = (
        "fetch_activities",
        "fetch_restaurants",
        "local_transport_guide",
        "fetch_weather",
        "events_finder",
        "airport_transfer_info",
    )

    async def run(
        self,
        *,
        context: TripContext,
    ) -> PlannerToolResults:
        """
        Runs all experience-related tasks in parallel and returns results.
        """
        result = PlannerToolResults()

        if not context.destination_city:
            return result

        tasks = {
            "fetch_activities": asyncio.to_thread(
                _activities_live_or_db,
                context.destination_city,
            ),
            "fetch_restaurants": asyncio.to_thread(
                _restaurants_live_or_db,
                context.destination_city,
            ),
            "local_transport_guide": asyncio.to_thread(
                local_transport_guide.invoke,
                {"city": context.destination_city},
            ),
            "airport_transfer_info": asyncio.to_thread(
                airport_transfer_info.invoke,
                {"city": context.destination_city},
            ),
        }

        if context.travel_month:
            tasks["fetch_weather"] = asyncio.to_thread(
                fetch_weather.invoke,
                {"city": context.destination_city, "month": context.travel_month},
            )
        # Events don't require a month — fetch them regardless so the itinerary
        # always has things to do (the tool filters by month when one is given,
        # else returns all of the city's events).
        tasks["events_finder"] = asyncio.to_thread(
            _events_live_or_db,
            context.destination_city, context.travel_month or "",
        )

        keys = list(tasks.keys())

        start_time = time.perf_counter()
        results = await asyncio.gather(*tasks.values(), return_exceptions=True)
        elapsed = time.perf_counter() - start_time

        logger.info(
            "ExperienceAgent parallel tasks completed in %.2fs",
            elapsed,
        )
        for key, value in zip(keys, results):
            if isinstance(value, Exception):
                logger.error(
                "ExperienceAgent task failed. key=%s error_type=%s error=%s",
                key,
                type(value).__name__,
                value,
            )
                continue
            result.raw_results[key] = value

        logger.info("Experience agent fetched: %s", list(result.raw_results.keys()))

        return result
