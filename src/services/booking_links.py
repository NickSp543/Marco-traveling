"""
Booking deep-links (Task 2.6).

Pure, deterministic URL builders that turn plan items into clickable "book it
now" links. No network calls, no API keys — every link is a public search/deep
link on an established provider:

  - Flights     → Google Flights   (https://www.google.com/travel/flights)
  - Hotels      → Booking.com       (https://www.booking.com/searchresults.html)
  - Attractions → GetYourGuide      (https://www.getyourguide.com/s/)

All builders are defensive: empty/whitespace inputs return "" rather than a
broken link, and every dynamic value is URL-encoded. The returned links are
plain https links, so they pass through output_sanitizer.sanitize_for_web
untouched (only images / javascript: / data: URIs are defused there).
"""

from __future__ import annotations

from typing import Optional
from urllib.parse import urlencode

_GOOGLE_FLIGHTS = "https://www.google.com/travel/flights"
_BOOKING = "https://www.booking.com/searchresults.html"
_GETYOURGUIDE = "https://www.getyourguide.com/s/"


def _clean(value: Optional[str]) -> str:
    return value.strip() if isinstance(value, str) and value.strip() else ""


def flight_booking_url(
    origin: Optional[str],
    destination: Optional[str],
    depart_date: Optional[str] = None,
) -> str:
    """
    Google Flights search link for a route.

    ``origin``/``destination`` may be airport codes (TLV) or city names (Paris).
    ``depart_date`` is an optional ISO date (YYYY-MM-DD). Returns "" when either
    endpoint is missing.
    """
    origin_c = _clean(origin)
    dest_c = _clean(destination)
    if not origin_c or not dest_c:
        return ""
    query = f"flights from {origin_c} to {dest_c}"
    if _clean(depart_date):
        query += f" on {depart_date.strip()}"
    return f"{_GOOGLE_FLIGHTS}?{urlencode({'q': query})}"


def hotel_booking_url(
    city: Optional[str],
    name: Optional[str] = None,
    checkin: Optional[str] = None,
    checkout: Optional[str] = None,
) -> str:
    """
    Booking.com search link for a city (optionally a specific hotel by name).

    ``checkin``/``checkout`` are optional ISO dates that pre-fill the date range.
    Returns "" when neither a city nor a hotel name is available.
    """
    city_c = _clean(city)
    name_c = _clean(name)
    search = f"{name_c} {city_c}".strip() if name_c else city_c
    if not search:
        return ""
    params = {"ss": search}
    if _clean(checkin):
        params["checkin"] = checkin.strip()
    if _clean(checkout):
        params["checkout"] = checkout.strip()
    return f"{_BOOKING}?{urlencode(params)}"


def attraction_booking_url(name: Optional[str], city: Optional[str] = None) -> str:
    """
    GetYourGuide search link for an attraction/activity.

    Returns "" when no attraction name is available.
    """
    name_c = _clean(name)
    if not name_c:
        return ""
    query = f"{name_c} {_clean(city)}".strip() if _clean(city) else name_c
    return f"{_GETYOURGUIDE}?{urlencode({'q': query})}"
