"""
Day-by-day itinerary builder (deterministic, no LLM).

Turns the flat plan (flight arrival time, hotel, activities, transit connections)
into a structured per-day schedule with clock times, so the UI can render an
interactive timeline instead of a wall of text. Each item carries a `title` that
matches the hotel/activity name the map geocodes, so the frontend can sync a
timeline row to its map pin by name.

Reuses the same real signals as the rest of Epic 2:
  - flight arrival time (Task 2.4) anchors Day 1 and gates day-1 activities
  - point-to-point connections (Task 2.5) supply the transit hint between stops
"""

from __future__ import annotations

import json
from typing import Any, Dict, List, Optional, Tuple

from src.utils.logger import get_logger

logger = get_logger("itinerary")

# Daily schedule template (local time, 24h). Deterministic + tweakable.
_CHECKIN_HOUR = 15            # standard hotel check-in
_LATE_ARRIVAL_HOUR = 22      # at/after → no day-1 activities (mirror critic 2.4)
_EARLY_ARRIVAL_HOUR = 6      # before → pre-dawn, treat like late
_FULL_DAY_SLOTS = ("09:30", "14:00")   # two activities on a normal day
_EVENING_MEAL = "19:30"
_LAST_DAY_CHECKOUT = "11:00"
_ACTIVITIES_PER_FULL_DAY = 2


def _parse_clock(value: Any) -> Optional[Tuple[int, int]]:
    """Extract (hour, minute) from '2026-07-17 08:05' / '8:05 PM' / '20:05'."""
    import re
    if not value or not isinstance(value, str):
        return None
    m = re.search(r"(\d{1,2}):(\d{2})\s*([AaPp][Mm])?", value)
    if not m:
        return None
    hour, minute = int(m.group(1)), int(m.group(2))
    ampm = (m.group(3) or "").lower()
    if ampm == "pm" and hour != 12:
        hour += 12
    elif ampm == "am" and hour == 12:
        hour = 0
    if 0 <= hour <= 23 and 0 <= minute <= 59:
        return hour, minute
    return None


def _hhmm(hour: int, minute: int = 0) -> str:
    return f"{hour:02d}:{minute:02d}"


def _cheapest_flight(task_results: Dict[str, str]) -> Optional[dict]:
    """Return the cheapest live flight dict (with times), if any."""
    raw = task_results.get("fetch_live_flights") or task_results.get("fetch_flights") or ""
    if not raw or (isinstance(raw, str) and raw.startswith("[Web source]")):
        return None
    try:
        flights = json.loads(raw)
    except (ValueError, TypeError):
        return None
    if not isinstance(flights, list) or not flights:
        return None

    def _price(f: dict) -> float:
        p = f.get("price")
        return float(p) if isinstance(p, (int, float)) else float("inf")

    return min(flights, key=_price)


def _transit_lookup(connections: Optional[List[dict]]) -> Dict[str, str]:
    """Map attraction name → short transit hint from Task 2.5 connections."""
    out: Dict[str, str] = {}
    for c in connections or []:
        name = (c.get("to") or "").strip()
        if not name:
            continue
        bits = []
        if c.get("est_minutes") is not None:
            bits.append(f"≈{c['est_minutes']} min")
        if c.get("network"):
            bits.append(c["network"])
        if bits:
            out[name.lower()] = " · ".join(bits)
    return out


_LUNCH = "13:00"
_MORNING_SLOT = "09:30"
_AFTERNOON_SLOT = "15:30"


def build_itinerary(
    *,
    context,
    task_results: Dict[str, str],
    hotel_name: str,
    activity_names: List[str],
    restaurant_names: Optional[List[str]] = None,
    event_names: Optional[List[str]] = None,
    connections: Optional[List[dict]] = None,
) -> List[dict]:
    """
    Build a day-by-day schedule. Returns a list of day dicts:

        {"day": 1, "title": "Arrival & check-in",
         "items": [{"time","type","title","detail","transit"}]}

    `type` ∈ {flight, checkin, activity, meal, event, checkout, free}.

    Days are filled from real fetched data — activities, then live events, then a
    neighbourhood-explore fallback — and meals use real restaurant names, so no
    day is left blank just because the activity list is short. Never raises.
    """
    try:
        duration = int(getattr(context, "duration_days", None) or 0)
    except (TypeError, ValueError):
        duration = 0
    if duration <= 0:
        return []

    hotel_name = (hotel_name or "").strip()
    activities = [a.strip() for a in (activity_names or []) if a and a.strip()]
    events = [e.strip() for e in (event_names or []) if e and e.strip()]
    restaurants = [r.strip() for r in (restaurant_names or []) if r and r.strip()]
    transit = _transit_lookup(connections)
    city = getattr(context, "destination_city", None) or "the city"

    act_q = list(activities)
    evt_q = list(events)
    _meal_idx = {"i": 0}

    def _meal(time_str: str, label: str) -> dict:
        """A meal item — uses a real restaurant name when available (cycled)."""
        if restaurants:
            name = restaurants[_meal_idx["i"] % len(restaurants)]
            _meal_idx["i"] += 1
            return {"time": time_str, "type": "meal", "title": f"{label} — {name}",
                    "place": name, "detail": "", "transit": ""}
        return {"time": time_str, "type": "meal", "title": label,
                "place": "", "detail": f"Local food in {city}", "transit": ""}

    def _explore_slot(time_str: str) -> dict:
        """Fill an empty slot with a real activity → event → explore fallback."""
        if act_q:
            name = act_q.pop(0)
            return {"time": time_str, "type": "activity", "title": name,
                    "place": name, "detail": "", "transit": transit.get(name.lower(), "")}
        if evt_q:
            name = evt_q.pop(0)
            return {"time": time_str, "type": "event", "title": name,
                    "place": name, "detail": "Local event", "transit": ""}
        return {"time": time_str, "type": "free",
                "title": f"Explore {city} at your own pace",
                "place": "", "detail": "Wander a neighbourhood, browse local markets and cafés", "transit": ""}

    days: List[dict] = []

    # ── Day 1 — anchored by flight arrival ────────────────────────────────────
    flight = _cheapest_flight(task_results)
    arr = _parse_clock(flight.get("arrival_time", "")) if flight else None
    day1: List[dict] = []

    if arr:
        ahour, amin = arr
        airline = (flight.get("airline") or "your flight") if flight else "your flight"
        day1.append({"time": _hhmm(ahour, amin), "type": "flight",
                     "title": f"Arrive in {city}", "place": "", "detail": f"{airline} lands", "transit": ""})
        late = ahour >= _LATE_ARRIVAL_HOUR or ahour < _EARLY_ARRIVAL_HOUR
        if late:
            checkin_hour = min(ahour, 23)
            checkin_str = _hhmm(checkin_hour, amin)
        else:
            checkin_hour = min(max(ahour + 1, _CHECKIN_HOUR), 23)
            checkin_str = _hhmm(checkin_hour, 0)
    else:
        late = False
        checkin_hour = _CHECKIN_HOUR
        checkin_str = _hhmm(checkin_hour, 0)

    if hotel_name:
        day1.append({"time": checkin_str, "type": "checkin", "title": f"Check in — {hotel_name}",
                     "place": hotel_name,
                     "detail": "Late check-in — confirm reception hours" if late else "Drop bags, freshen up",
                     "transit": ""})

    if not late and checkin_hour <= 17:
        day1.append(_explore_slot(_hhmm(checkin_hour + 1, 30)))
    if day1 and not late and checkin_hour < 20:
        day1.append(_meal(_EVENING_MEAL, "Dinner"))
    days.append({"day": 1, "title": "Arrival & check-in" + (" (late arrival)" if late else ""),
                 "items": day1})

    # ── Middle + last days — always substantive (meals + explore fallback) ────
    for d in range(2, duration + 1):
        is_last = d == duration
        items: List[dict] = []

        if is_last:
            items.append({"time": _LAST_DAY_CHECKOUT, "type": "checkout",
                          "title": f"Check out — {hotel_name}" if hotel_name else "Hotel check-out",
                          "place": hotel_name or "",
                          "detail": "Store luggage if your flight is later", "transit": ""})
            # One last morning outing if anything is left.
            if act_q or evt_q:
                items.append(_explore_slot(_MORNING_SLOT))
            items.append(_meal(_LUNCH, "Lunch"))
        else:
            items.append(_explore_slot(_MORNING_SLOT))
            items.append(_meal(_LUNCH, "Lunch"))
            items.append(_explore_slot(_AFTERNOON_SLOT))
            items.append(_meal(_EVENING_MEAL, "Dinner"))

        days.append({"day": d, "title": "Departure day" if is_last else f"Day {d} — exploring",
                     "items": items})

    # Keep every day's items in chronological order (zero-padded HH:MM sorts lexically).
    for day in days:
        day["items"].sort(key=lambda it: it.get("time", "99:99"))

    logger.info(
        "itinerary.built days=%d activities=%d events=%d restaurants=%d late_arrival=%s",
        len(days), len(activities), len(events), len(restaurants), bool(arr and late),
    )
    return days
