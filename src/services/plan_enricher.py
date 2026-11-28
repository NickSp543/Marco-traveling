"""
Plan enricher — web fallback and cost calculation for the master planner.

Extracted from planner.py to keep the orchestration module focused.
"""

import asyncio
import re
from typing import Dict, Optional

from src.models.planner import PlannerTaskType
from src.models.trip_context import TripContext
from src.services.planner_result_parser import extract_lowest_price_from_json
from src.tools.calc_tools import calculate_trip_cost
from src.utils.logger import get_logger

logger = get_logger("plan_enricher")

# ── Inbound scrub for the web-fallback path (Invariant #4 parity) ─────────────
# fill_missing_with_web is the ONE planning-path live-web fetch that runs OUTSIDE
# WebSupervisor.dispatch(), so it must apply the same Step-6 inbound scrub itself —
# otherwise raw Tavily content (the highest indirect-injection surface) reaches the
# Notes LLM / UI un-vetted. scrub_inbound_text is pure regex — no LLM, no network
# (Invariant #27) — so a lazily-built module singleton is cheap and import-cycle-safe.
_cyber_singleton = None


def _scrub_web_fallback(text: str) -> Optional[str]:
    """Scrubs a live-web result via CyberAgent. Returns the cleaned text, or None
    when it must be quarantined (high-severity injection signature) — mirroring
    WebSupervisor Step 6 / Invariant #28 (drop the whole value, don't redact in place,
    so attacker prose around a redacted span cannot bleed into merged context)."""
    global _cyber_singleton
    if _cyber_singleton is None:
        from src.agents.cyber_agent import CyberAgent
        _cyber_singleton = CyberAgent()
    cleaned, high_severity = _cyber_singleton.scrub_inbound_text(text, key="web_fallback")
    return None if high_severity else cleaned


async def fill_missing_with_web(
    context: TripContext,
    task_results: Dict[str, str],
) -> Dict[str, str]:
    """
    For each DB section that returned no data, fires a targeted Tavily web search
    and stores the result under the same task key so the final plan can surface it.

    Runs all fallback queries concurrently. Failures are logged and silently skipped.
    Also backfills geocode_location (needed for the map) if it is missing.
    """
    from src.tools.web_api_tools import web_research_tavily

    city = context.destination_city or ""
    origin = context.origin_airport or ""

    updated = dict(task_results)

    def _is_empty(key: str) -> bool:
        val = updated.get(key, "")
        if not val:
            return True
        return val.strip().lower().startswith("no ")

    # ── Geocode fallback: always ensure coordinates exist for the map ─────────
    if _is_empty(PlannerTaskType.GEOCODE_LOCATION.value) and city:
        from src.tools.web_api_tools import geocode_location
        try:
            geo_result = await geocode_location.ainvoke({"city": city})
            if geo_result:
                # Scrub the live geocoder response too (Invariant #4 parity). Real
                # coordinate JSON is untouched; only injection signatures quarantine.
                cleaned_geo = _scrub_web_fallback(str(geo_result))
                if cleaned_geo is not None:
                    updated[PlannerTaskType.GEOCODE_LOCATION.value] = cleaned_geo
                    logger.info("Geocode fallback stored for city=%s", city)
                else:
                    logger.warning("Geocode fallback quarantined (injection) for city=%s", city)
        except Exception as exc:
            logger.warning("Geocode fallback failed for city=%s: %s", city, exc)

    queries: Dict[str, str] = {}

    if _is_empty(PlannerTaskType.FETCH_FLIGHTS.value) and origin and city:
        queries[PlannerTaskType.FETCH_FLIGHTS.value] = (
            f"best flights from {origin} to {city} airlines prices schedule"
        )
    if _is_empty(PlannerTaskType.FETCH_HOTELS.value) and city:
        queries[PlannerTaskType.FETCH_HOTELS.value] = (
            f"best hotels to stay in {city} price per night budget"
        )
    if _is_empty(PlannerTaskType.FETCH_ACTIVITIES.value) and city:
        queries[PlannerTaskType.FETCH_ACTIVITIES.value] = (
            f"top tourist attractions and activities in {city} with prices"
        )
    if _is_empty(PlannerTaskType.CHECK_VISA.value) and context.origin_country and city:
        queries[PlannerTaskType.CHECK_VISA.value] = (
            f"visa requirements for {context.origin_country} passport to visit {city}"
        )

    if not queries:
        return updated

    logger.info("Web fallback triggered for missing DB keys: %s", list(queries.keys()))

    async def _fetch(key: str, query: str) -> tuple:
        try:
            result = await web_research_tavily.ainvoke({"query": query})
            return key, str(result)
        except Exception as exc:
            logger.warning("Web fallback failed for key=%s: %s", key, exc)
            return key, ""

    pairs = await asyncio.gather(*[_fetch(k, q) for k, q in queries.items()])
    for key, result in pairs:
        if result and not result.startswith("Search Engine"):
            # Step-6 parity: scrub live web content before it enters task_results
            # (→ Notes LLM / structured results / UI). Quarantine on injection.
            cleaned = _scrub_web_fallback(str(result))
            if cleaned is None:
                logger.warning(
                    "Web fallback QUARANTINED (injection signature) for key=%s — dropped", key
                )
                continue
            updated[key] = f"[Web source] {cleaned}"
            logger.info("Web fallback stored result for key=%s (%d chars)", key, len(cleaned))

    return updated


async def calculate_cost_if_possible(
    context: TripContext,
    task_results: Dict[str, str],
) -> Optional[str]:
    """
    Calculates total trip cost when flight, hotel, and duration are available.
    """
    if context.duration_days is None:
        return None

    import json as _j

    flight_price = extract_lowest_price_from_json(
        task_results.get(PlannerTaskType.FETCH_FLIGHTS.value, "")
    )

    # Also check live SerpAPI flights (stored separately under fetch_live_flights)
    if not flight_price:
        live_flights_raw = task_results.get("fetch_live_flights", "")
        if live_flights_raw:
            try:
                live_flights = _j.loads(live_flights_raw)
                if isinstance(live_flights, list) and live_flights:
                    prices = [
                        f.get("price") for f in live_flights
                        if isinstance(f.get("price"), (int, float))
                    ]
                    if prices:
                        flight_price = float(min(prices))
                        logger.info(
                            "Cost calculation: using live SerpAPI flight price. price=%.2f",
                            flight_price,
                        )
            except (ValueError, TypeError):
                pass

    hotel_price = _select_hotel_price(
        task_results.get(PlannerTaskType.FETCH_HOTELS.value, ""),
        context.hotel_preference,
    )

    if hotel_price is None:
        logger.info(
            "Cost calculation skipped: no hotel data. flight_price=%s duration_days=%s",
            flight_price,
            context.duration_days,
        )
        return None

    if not flight_price:
        # DB returned no flight price; try to extract an estimate from the Tier 2
        # web agent's transport_live_research text (e.g. "$450" or "$1,200").
        web_transport = task_results.get("transport_live_research", "")
        if web_transport:
            price_match = re.search(r'\$\s*(\d[\d,]*(?:\.\d+)?)', web_transport)
            if price_match:
                try:
                    flight_price = float(price_match.group(1).replace(",", ""))
                    logger.info(
                        "Cost calculation: extracted flight price from web data. price=%.2f",
                        flight_price,
                    )
                except ValueError:
                    pass
        if not flight_price:
            logger.info("Cost calculation: no flight data — using 0 as flight cost placeholder.")
            flight_price = 0.0

    num_travelers = max(int(context.num_travelers or 1), 1)

    logger.info(
        "Calculating trip cost. flight_price=%s hotel_price=%s duration_days=%s num_travelers=%s",
        flight_price,
        hotel_price,
        context.duration_days,
        num_travelers,
    )

    return await asyncio.to_thread(
        calculate_trip_cost.invoke,
        {
            "flight_price": flight_price,
            "hotel_price_per_night": hotel_price,
            "duration_days": context.duration_days,
            "num_travelers": num_travelers,
        },
    )


def is_luxury_hotel_preference(hotel_preference: Optional[str]) -> bool:
    pref = (hotel_preference or "").lower()
    return "5-star" in pref or "five star" in pref or "luxury" in pref


def _num(value) -> Optional[float]:
    try:
        return float(value) if value not in (None, "") else None
    except (TypeError, ValueError):
        return None


def order_hotels_by_preference(hotels: list, hotel_preference: Optional[str]) -> list:
    """
    Returns FETCH_HOTELS dicts ordered best-first for the traveller's preference.

    Luxury / 5-star → most stars first (pricier first among equal stars), so a
    "more luxurious hotel" edit actually changes the chosen hotel. Anything else
    (including no preference) → cheapest first, the historical default. Hotels
    without a price go last. The first entry is the plan's chosen hotel — used
    for the cost, the itinerary check-in and the UI's default selection.
    """
    items = [h for h in (hotels or []) if isinstance(h, dict)]
    priced = [h for h in items if _num(h.get("price_per_night")) is not None]
    unpriced = [h for h in items if _num(h.get("price_per_night")) is None]

    if is_luxury_hotel_preference(hotel_preference) and any(_num(h.get("stars")) is not None for h in priced):
        priced.sort(key=lambda h: (-(_num(h.get("stars")) or 0), -_num(h.get("price_per_night"))))
    else:
        priced.sort(key=lambda h: _num(h.get("price_per_night")))
    return priced + unpriced


def _select_hotel_price(raw_json: str, hotel_preference: Optional[str]) -> Optional[float]:
    """
    Picks a price_per_night from FETCH_HOTELS results, honoring hotel_preference
    (see order_hotels_by_preference): the highest-star hotel for luxury/5-star,
    otherwise the cheapest.
    """
    import json as _j

    try:
        data = _j.loads(raw_json)
    except (_j.JSONDecodeError, TypeError):
        return None

    if isinstance(data, dict):
        data = [data]
    if not isinstance(data, list):
        return None

    ordered = order_hotels_by_preference(data, hotel_preference)
    if not ordered:
        return None
    return _num(ordered[0].get("price_per_night"))
