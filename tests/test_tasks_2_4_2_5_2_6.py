"""
Tests for Tasks 2.4 (time-conflict critic), 2.5 (point-to-point routing),
and 2.6 (booking deep-links).
"""

import json

import pytest

from src.agents.critic import _parse_clock_hour, _detect_time_conflicts, critique_plan
from src.services.booking_links import (
    attraction_booking_url,
    flight_booking_url,
    hotel_booking_url,
)
from src.services import routing


# ── Task 2.6 — booking deep-links ────────────────────────────────────────────

def test_flight_link_basic():
    url = flight_booking_url("TLV", "Paris", "2026-07-01")
    assert url.startswith("https://www.google.com/travel/flights?")
    assert "TLV" in url and "Paris" in url and "2026-07-01" in url


def test_flight_link_without_date():
    url = flight_booking_url("TLV", "Paris")
    assert "on+" not in url and url  # no date clause, still a valid link


def test_hotel_link_with_name_and_dates():
    url = hotel_booking_url("Paris", name="Hotel Louvre", checkin="2026-07-01", checkout="2026-07-06")
    assert url.startswith("https://www.booking.com/searchresults.html?")
    assert "Hotel+Louvre+Paris" in url and "checkin=2026-07-01" in url and "checkout=2026-07-06" in url


def test_attraction_link():
    assert attraction_booking_url("Eiffel Tower", "Paris").startswith(
        "https://www.getyourguide.com/s/?"
    )


def test_booking_links_empty_inputs_return_blank():
    assert flight_booking_url("", "Paris") == ""
    assert flight_booking_url("TLV", "") == ""
    assert hotel_booking_url("") == ""
    assert hotel_booking_url(None, name=None) == ""
    assert attraction_booking_url("") == ""
    assert attraction_booking_url(None) == ""


def test_booking_links_are_url_encoded():
    # Spaces and ampersands must be percent/plus-encoded, never raw.
    url = attraction_booking_url("Bar & Grill Tour", "New York")
    assert " " not in url and "Bar+%26+Grill" in url


# ── Task 2.4 — time-conflict critic ──────────────────────────────────────────

@pytest.mark.parametrize("text,expected", [
    ("2026-07-17 08:05", (8, 5)),
    ("8:05 PM", (20, 5)),
    ("12:00 AM", (0, 0)),
    ("12:30 PM", (12, 30)),
    ("23:40", (23, 40)),
    ("", None),
    ("no clock here", None),
    (None, None),
])
def test_parse_clock_hour(text, expected):
    assert _parse_clock_hour(text) == expected


def _flights_raw(arrival):
    return json.dumps([{"airline": "ITA", "price": 400, "arrival_time": arrival}])


def test_late_arrival_flags_two_conflicts():
    issues, suggestions = _detect_time_conflicts({"fetch_live_flights": _flights_raw("2026-07-17 23:40")})
    assert len(issues) == 2  # impossible check-in + no day-1 activities
    assert any("check-in" in i for i in issues)
    assert any("day-1" in i for i in issues)
    assert suggestions


def test_predawn_arrival_flags_conflicts():
    issues, _ = _detect_time_conflicts({"fetch_live_flights": _flights_raw("2026-07-17 02:00")})
    assert len(issues) == 2


def test_afternoon_arrival_no_hard_conflict():
    issues, suggestions = _detect_time_conflicts({"fetch_live_flights": _flights_raw("2026-07-17 16:30")})
    assert issues == []           # advisory only
    assert suggestions            # but a "keep day 1 light" suggestion exists


def test_morning_arrival_clean():
    issues, suggestions = _detect_time_conflicts({"fetch_live_flights": _flights_raw("2026-07-17 10:00")})
    assert issues == [] and suggestions == []


def test_no_flight_data_no_conflicts():
    assert _detect_time_conflicts({}) == ([], [])
    assert _detect_time_conflicts({"fetch_live_flights": "not json"}) == ([], [])
    assert _detect_time_conflicts({"fetch_live_flights": "[]"}) == ([], [])


def test_uses_cheapest_flight_for_conflict():
    raw = json.dumps([
        {"airline": "Pricey", "price": 900, "arrival_time": "2026-07-17 10:00"},
        {"airline": "Cheap", "price": 300, "arrival_time": "2026-07-17 23:50"},
    ])
    issues, _ = _detect_time_conflicts({"fetch_live_flights": raw})
    assert issues and all("23:50" in i for i in issues)  # cheapest (late) flight drives it


def _state(arrival):
    return {
        "total_budget": 5000,
        "trip_context": {"duration_days": 5, "num_travelers": 1, "total_budget": 5000},
        "planner_structured_results": {
            "flights": [{"price": 400}], "hotels": [{"price_per_night": 100}],
            "activities": [{"price": 20}], "visa": {"x": 1}, "cost": {"total_cost": 900},
        },
        "planner_task_results": {"fetch_live_flights": _flights_raw(arrival)},
    }


def test_critique_time_conflict_is_advisory_not_blocking():
    r = critique_plan(_state("2026-07-17 23:40"))
    assert r.passed is True                 # never blocks on time (budget is fine)
    assert len(r.time_conflicts) == 2
    assert r.score < 10                      # but the score is penalised
    assert any("schedule conflict" in r.reason for _ in [0])


def test_critique_clean_arrival_no_conflicts():
    r = critique_plan(_state("2026-07-17 10:00"))
    assert r.time_conflicts == []
    assert r.score == 10


# ── Task 2.5 — point-to-point routing ────────────────────────────────────────

def test_transit_directions_url():
    url = routing.transit_directions_url("Hotel A, Paris", "Louvre, Paris")
    assert url.startswith("https://www.google.com/maps/dir/?")
    assert "travelmode=transit" in url and "origin=Hotel" in url


def test_transit_directions_url_empty():
    assert routing.transit_directions_url("", "X") == ""
    assert routing.transit_directions_url("X", "") == ""


def test_haversine_and_estimate():
    # Louvre -> Eiffel Tower ~ 3 km
    km = routing.haversine_km((48.8606, 2.3376), (48.8584, 2.2945))
    assert 2.5 < km < 4.0
    mins = routing.estimate_transit_minutes(km)
    assert mins % 5 == 0 and 10 <= mins <= 30


def test_city_fare_lookup():
    network, fare = routing._city_fare("Paris")
    assert network and isinstance(fare, (int, float))
    assert routing._city_fare("Atlantis") == (None, None)
    assert routing._city_fare(None) == (None, None)


def test_render_connections_md_with_and_without_estimate():
    conns = [
        {"to": "Eiffel Tower", "directions_url": "http://x", "network": "RATP Metro",
         "fare_usd": 2.10, "distance_km": 3.2, "est_minutes": 20},
        {"to": "Louvre", "directions_url": "http://y", "network": "RATP Metro", "fare_usd": 2.10},
    ]
    md = routing.render_connections_md(conns, "Hotel Louvre")
    assert "Getting Around" in md and "Eiffel Tower" in md and "Louvre" in md
    assert "min" in md and "transit directions" in md


def test_render_connections_md_empty():
    assert routing.render_connections_md([], "Hotel") == ""


@pytest.mark.asyncio
async def test_build_connections_no_hotel_or_attractions():
    assert await routing.build_connections(city="Paris", hotel_name="", attraction_names=["X"]) == []
    assert await routing.build_connections(city="Paris", hotel_name="H", attraction_names=[]) == []
    assert await routing.build_connections(city="", hotel_name="H", attraction_names=["X"]) == []
