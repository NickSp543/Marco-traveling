"""
Point-to-point public-transport routing (Task 2.5).

Produces hotel <-> attraction "how do I get there" connections for the plan:

  - An exact Google Maps **transit** directions deep link (no API key, no network
    call — the link itself resolves the line-by-line route + live time on click).
  - A distance + transit-time ESTIMATE, computed from real place-level
    coordinates (geocoded via geocode_place). Estimates are only emitted when
    geocoding returns verified, distinct place coordinates — never from a
    city-level fallback (which would collapse to ~0 km and mislead).
  - The destination city's metro network name + single-ride fare, read from the
    curated transport dataset (single source of truth).

Honesty note: we deliberately do NOT print a specific metro line number — that
requires a transit-routing API the project does not configure. The deep link
gives the exact line(s) on click; everything printed here is either exact (fare,
network, link) or clearly marked as an estimate (~).
"""

from __future__ import annotations

import asyncio
import json
import math
from typing import Dict, List, Optional, Tuple
from urllib.parse import urlencode

from src.utils.logger import get_logger

logger = get_logger("routing")

# Door-to-door urban public-transport assumptions for the time estimate.
_AVG_TRANSIT_KMH = 18.0       # effective speed incl. stops (slower than a car)
_FIXED_OVERHEAD_MIN = 8       # walking to/from stations + average wait
_MAX_ATTRACTIONS = 3          # cap connections to keep the section + geocoding bounded


def transit_directions_url(origin_label: str, destination_label: str) -> str:
    """Google Maps transit directions deep link between two place labels."""
    o = (origin_label or "").strip()
    d = (destination_label or "").strip()
    if not o or not d:
        return ""
    params = {
        "api": "1",
        "origin": o,
        "destination": d,
        "travelmode": "transit",
    }
    return f"https://www.google.com/maps/dir/?{urlencode(params)}"


def haversine_km(a: Tuple[float, float], b: Tuple[float, float]) -> float:
    """Great-circle distance in km between (lat, lng) points a and b."""
    lat1, lng1 = a
    lat2, lng2 = b
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlmb = math.radians(lng2 - lng1)
    h = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dlmb / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(h)))


def estimate_transit_minutes(distance_km: float) -> int:
    """Rough door-to-door transit time for a straight-line distance, rounded to 5 min."""
    raw = _FIXED_OVERHEAD_MIN + (distance_km / _AVG_TRANSIT_KMH) * 60.0
    return max(5, int(round(raw / 5.0) * 5))


def _city_fare(city: Optional[str]) -> Tuple[Optional[str], Optional[float]]:
    """Return (network_name, single_ride_usd) for a city from curated transport data."""
    if not city:
        return None, None
    try:
        from src.tools.web_api_tools import _TRANSPORT_STRUCTURED
    except Exception:
        return None, None
    metro = (_TRANSPORT_STRUCTURED.get(city.lower(), {}) or {}).get("metro", {})
    return metro.get("network"), metro.get("single_usd")


async def _geocode_coords(name: str, city: str) -> Optional[Tuple[float, float]]:
    """
    Geocode a specific place to verified place-level coordinates.

    Returns (lat, lng) only when geocode_place reports status 'verified_live'
    with non-zero coordinates; otherwise None (so we never estimate off a
    city-level fallback). Never raises.
    """
    try:
        from src.tools.web_api_tools import geocode_place
        raw = await geocode_place.ainvoke({"name": name, "city": city})
        data = json.loads(raw)
        if data.get("status") != "verified_live":
            return None
        lat, lng = data.get("lat"), data.get("lng")
        if isinstance(lat, (int, float)) and isinstance(lng, (int, float)) and (lat or lng):
            return float(lat), float(lng)
    except Exception as exc:
        logger.debug("routing._geocode_coords failed for %s: %s", name, exc)
    return None


async def build_connections(
    *,
    city: Optional[str],
    hotel_name: Optional[str],
    attraction_names: List[str],
) -> List[Dict]:
    """
    Build hotel -> attraction connections (Task 2.5).

    Always returns a transit directions deep link per attraction. Adds a
    distance/time estimate when BOTH endpoints geocode to verified, distinct
    place-level coordinates. Returns [] when there is no hotel or no attractions.
    """
    hotel_name = (hotel_name or "").strip()
    city = (city or "").strip()
    names = [n.strip() for n in (attraction_names or []) if n and n.strip()][:_MAX_ATTRACTIONS]
    if not hotel_name or not city or not names:
        return []

    network, fare = _city_fare(city)

    hotel_label = f"{hotel_name}, {city}"
    labels = [f"{n}, {city}" for n in names]

    # Geocode hotel + attractions concurrently (bounded, fail-safe).
    coord_results = await asyncio.gather(
        _geocode_coords(hotel_name, city),
        *[_geocode_coords(n, city) for n in names],
        return_exceptions=True,
    )
    hotel_coords = coord_results[0] if not isinstance(coord_results[0], Exception) else None
    attr_coords = [
        c if not isinstance(c, Exception) else None for c in coord_results[1:]
    ]

    connections: List[Dict] = []
    for name, label, a_coords in zip(names, labels, attr_coords):
        conn: Dict = {
            "to": name,
            "directions_url": transit_directions_url(hotel_label, label),
            "network": network,
            "fare_usd": fare,
        }
        if hotel_coords and a_coords and hotel_coords != a_coords:
            km = haversine_km(hotel_coords, a_coords)
            conn["distance_km"] = round(km, 1)
            conn["est_minutes"] = estimate_transit_minutes(km)
        connections.append(conn)

    logger.info(
        "routing.build_connections city=%s hotel=%s attractions=%d estimated=%d",
        city, hotel_name, len(connections),
        sum(1 for c in connections if "est_minutes" in c),
    )
    return connections


def render_connections_md(connections: List[Dict], hotel_name: str) -> str:
    """Render connections as a markdown subsection. Returns '' when empty."""
    if not connections:
        return ""
    lines: List[str] = [
        "# Getting Around — Point-to-Point",
        "",
        f"Public-transport connections from **{hotel_name}** "
        "(tap a route for the exact line and live time):",
    ]
    for c in connections:
        bits: List[str] = []
        if c.get("distance_km") is not None and c.get("est_minutes") is not None:
            bits.append(f"≈ {c['distance_km']} km · ≈ {c['est_minutes']} min")
        if c.get("network"):
            fare = c.get("fare_usd")
            fare_str = f" (${fare:.2f}/ride)" if isinstance(fare, (int, float)) else ""
            bits.append(f"by {c['network']}{fare_str}")
        detail = " · ".join(bits)
        url = c.get("directions_url") or ""
        link = f" — [transit directions]({url})" if url else ""
        suffix = f": {detail}{link}" if detail else f"{link}"
        lines.append(f"- **{c['to']}**{suffix}")
    return "\n".join(lines)
