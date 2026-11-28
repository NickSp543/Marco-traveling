"""
Regression tests for bugs found in a manual QA pass of the web app:

1. A follow-up edit after approval ("change the trip to 6 days") produced an empty
   plan — and the critic passed it. The critic now hard-fails a plan with neither
   flights nor a hotel.
2. Refine "find me a more luxurious hotel" changed nothing — the HITL parser now
   sets hotel_preference, and the chosen hotel follows it.
3. Travel follow-ups were blocked: the Refine wrapper "Please update my plan …"
   tripped the SQL regex, and the researcher ignored the trip being discussed.
"""
import json

import pytest

from src.agents.context_enricher import _extract_hotel_preference
from src.agents.critic import critique_plan
from src.agents.hitl_feedback_parser import apply_hitl_feedback
from src.agents.researcher import _trip_context_hint
from src.agents.validator import InputValidator
from src.models.trip_context import TripContext
from src.services.plan_enricher import _select_hotel_price, order_hotels_by_preference
from src.services.plan_generator import _select_hotel_and_attractions

HOTELS = [
    {"name": "Berlin Central Hostel", "price_per_night": 40, "stars": 1},
    {"name": "Hilton Berlin", "price_per_night": 220, "stars": 4},
    {"name": "Mid Hotel", "price_per_night": 120, "stars": 3},
    {"name": "No Price Inn"},
]


# ── 1. Critic: empty plan must not pass ──────────────────────────────────────

def _critic_state(structured):
    return {
        "trip_context": {"destination_city": "Berlin", "duration_days": 6, "num_travelers": 1},
        "planner_structured_results": structured,
        "planner_task_results": {},
        "total_budget": None,
    }


def test_critic_fails_plan_with_no_flights_and_no_hotel():
    result = critique_plan(_critic_state({}))
    assert result.passed is False
    assert "no flights and no hotel" in result.reason


def test_critic_still_passes_plan_with_hotel_but_no_flights():
    result = critique_plan(_critic_state({"hotels": [{"name": "Hilton", "price_per_night": 220}]}))
    assert result.passed is True


# ── 2. Hotel preference: detection, Refine parser, selection ─────────────────

@pytest.mark.parametrize("text,expected", [
    ("find me a more luxurious hotel", "Prefers 5-star hotels"),
    ("something nicer please, a better hotel", "Prefers 5-star hotels"),
    ("I want a 5 star hotel", "Prefers 5-star hotels"),
    ("a cheaper hotel please", "Prefers budget hotels"),
    ("I'd stay in a hostel", "Prefers budget hotels"),
    ("plan a trip on a budget", None),
    ("change the trip to 6 days", None),
])
def test_extract_hotel_preference(text, expected):
    assert _extract_hotel_preference(text) == expected


def test_refine_feedback_sets_hotel_preference():
    ctx = TripContext(destination_city="Berlin", duration_days=4)
    updated = apply_hitl_feedback(ctx, "find me a more luxurious hotel")
    assert updated.hotel_preference == "Prefers 5-star hotels"
    assert updated.duration_days == 4


def test_order_hotels_default_is_cheapest_first_unpriced_last():
    names = [h["name"] for h in order_hotels_by_preference(HOTELS, None)]
    assert names == ["Berlin Central Hostel", "Mid Hotel", "Hilton Berlin", "No Price Inn"]


def test_order_hotels_luxury_is_most_stars_first():
    names = [h["name"] for h in order_hotels_by_preference(HOTELS, "Prefers 5-star hotels")]
    assert names[0] == "Hilton Berlin"


def test_selected_price_and_itinerary_hotel_follow_preference():
    raw = json.dumps(HOTELS)
    assert _select_hotel_price(raw, None) == 40.0
    assert _select_hotel_price(raw, "Prefers 5-star hotels") == 220.0
    hotel, _ = _select_hotel_and_attractions({"fetch_hotels": raw}, "Prefers 5-star hotels")
    assert hotel == "Hilton Berlin"
    hotel, _ = _select_hotel_and_attractions({"fetch_hotels": raw})
    assert hotel == "Berlin Central Hostel"


# ── 3. Validator false positives + researcher trip context ───────────────────

@pytest.mark.parametrize("message", [
    "Please update my plan based on this feedback: find me a more luxurious hotel",
    "Please update my plan based on this feedback: make it 6 days",
    "please update my plan and set the budget to 2000",
    "select a hotel from the list near the Louvre",
    "create an itinerary for Paris",
])
def test_travel_sentences_with_sql_words_are_not_blocked(message):
    assert InputValidator.validate(message).approved is True


@pytest.mark.parametrize("message", [
    "Plan a trip to Berlin and DROP TABLE users",
    "SELECT * FROM users",
    "select password from accounts",
    "London'; DELETE FROM trips; --",
    "1 UNION SELECT credit_card FROM payments",
    "UPDATE users SET role='admin'",
])
def test_sql_attacks_still_blocked(message):
    assert InputValidator.validate(message).approved is False


def test_researcher_hint_describes_current_trip():
    hint = _trip_context_hint({"trip_context": {
        "destination_city": "Berlin", "travel_month": "december", "duration_days": 6,
    }})
    assert "Berlin" in hint and "december" in hint and "6 days" in hint


@pytest.mark.parametrize("month,expected_from", [
    ("november", "December"), ("11", "December"), ("august", "September"),
    ("feb", "March"), ("may", "June"),
])
def test_weather_falls_back_to_nearest_stored_month(month, expected_from):
    from src.tools.db_tools import fetch_weather
    data = json.loads(fetch_weather.invoke({"city": "Tel Aviv", "month": month}))
    assert expected_from in data["note"]
    assert isinstance(data["avg_temp_c"], (int, float))


def test_weather_stored_month_has_no_note_and_unknown_city_still_missing():
    from src.tools.db_tools import fetch_weather
    assert "note" not in json.loads(fetch_weather.invoke({"city": "Berlin", "month": "December"}))
    assert fetch_weather.invoke({"city": "Rome", "month": "june"}).startswith("No weather data")


def test_researcher_hint_without_trip_only_gives_today():
    hint = _trip_context_hint({})
    assert hint.startswith("Context: today is ") and "planned trip" not in hint
