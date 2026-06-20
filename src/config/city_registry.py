"""
City Registry — single source of truth for all city/airport/country/currency maps.

All other modules import from here. Adding a new supported city requires editing
only this file.
"""

from typing import Dict, FrozenSet

# ── Supported destination cities ──────────────────────────────────────────────

# Canonical city names (title-cased).
SUPPORTED_CITIES: FrozenSet[str] = frozenset({
    "Paris", "London", "Tokyo", "New York", "Berlin", "Tel Aviv",
})

# Keyword → canonical city name (lowercase keys for case-insensitive matching).
CITY_KEYWORDS: Dict[str, str] = {
    "paris":    "Paris",
    "london":   "London",
    "tokyo":    "Tokyo",
    "new york": "New York",
    "berlin":   "Berlin",
    "tel aviv": "Tel Aviv",
    "tel-aviv": "Tel Aviv",
    "telaviv":  "Tel Aviv",
}

# ── City → destination country ────────────────────────────────────────────────

COUNTRY_BY_CITY: Dict[str, str] = {
    "Paris":    "France",
    "London":   "United Kingdom",
    "Tokyo":    "Japan",
    "New York": "United States",
    "Berlin":   "Germany",
    "Tel Aviv": "Israel",
}

# ── City ↔ primary IATA airport code ─────────────────────────────────────────

# Canonical lowercase city name → primary IATA code.
AIRPORT_BY_CITY: Dict[str, str] = {
    "paris":    "CDG",
    "london":   "LHR",
    "tokyo":    "NRT",
    "new york": "JFK",
    "berlin":   "BER",
    "tel aviv": "TLV",
    "telaviv":  "TLV",
}

# IATA code → human-readable city name (expanded — includes common origin airports).
CITY_BY_AIRPORT: Dict[str, str] = {
    # North America
    "JFK": "New York", "LGA": "New York", "EWR": "New York",
    "LAX": "Los Angeles", "ORD": "Chicago", "ATL": "Atlanta",
    "DFW": "Dallas", "SFO": "San Francisco", "MIA": "Miami",
    # Europe
    "LHR": "London", "LGW": "London",
    "CDG": "Paris",  "ORY": "Paris",
    "TXL": "Berlin", "BER": "Berlin",
    # Middle East
    "TLV": "Tel Aviv",
    # Asia-Pacific
    "NRT": "Tokyo",  "HND": "Tokyo",
}

# ── Airport → origin country ─────────────────────────────────────────────────

# IATA code → canonical origin country. Lets the context enricher infer
# origin_country (a REQUIRED_TRIP_FIELD) directly from a stated departure
# airport/city, so the planner does not re-ask "which country are you from?"
# when the user already gave an origin like "from London" or "from TLV".
COUNTRY_BY_AIRPORT: Dict[str, str] = {
    # North America
    "JFK": "United States", "LGA": "United States", "EWR": "United States",
    "LAX": "United States", "ORD": "United States", "ATL": "United States",
    "DFW": "United States", "SFO": "United States", "MIA": "United States",
    # Europe
    "LHR": "United Kingdom", "LGW": "United Kingdom",
    "CDG": "France", "ORY": "France",
    "TXL": "Germany", "BER": "Germany",
    # Middle East
    "TLV": "Israel",
    # Asia-Pacific
    "NRT": "Japan", "HND": "Japan",
}

# ── City → local (destination) currency ──────────────────────────────────────

CURRENCY_BY_CITY: Dict[str, str] = {
    "london":   "GBP",
    "paris":    "EUR",
    "berlin":   "EUR",
    "tokyo":    "JPY",
    "new york": "USD",
    "tel aviv": "ILS",
}

# ── Origin/passport country → home currency ──────────────────────────────────

CURRENCY_BY_COUNTRY: Dict[str, str] = {
    "israel":         "ILS",
    "united states":  "USD",
    "usa":            "USD",
    "united kingdom": "GBP",
    "uk":             "GBP",
    "france":         "EUR",
    "germany":        "EUR",
    "japan":          "JPY",
    "australia":      "AUD",
    "canada":         "CAD",
    "india":          "INR",
}

# ── Country name aliases (natural language → canonical) ───────────────────────

COUNTRY_ALIASES: Dict[str, str] = {
    "israel":         "Israel",
    "israeli":        "Israel",
    "usa":            "United States",
    "u.s.":           "United States",
    "us":             "United States",
    "united states":  "United States",
    "america":        "United States",
    "american":       "United States",
    "uk":             "United Kingdom",
    "u.k.":           "United Kingdom",
    "united kingdom": "United Kingdom",
    "england":        "United Kingdom",
    "britain":        "United Kingdom",
    "british":        "United Kingdom",
    "france":         "France",
    "french":         "France",
    "germany":        "Germany",
    "german":         "Germany",
    "japan":          "Japan",
    "japanese":       "Japan",
}

# Normalisation map used by db_tools for visa lookups
# (canonical country → short DB key).
DB_COUNTRY_ALIASES: Dict[str, str] = {
    "united states":        "usa",
    "united kingdom":       "uk",
    "united arab emirates": "uae",
}
