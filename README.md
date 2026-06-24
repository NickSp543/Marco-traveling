# Marco — AI Travel Planner

> Enterprise-grade AI travel planner powered by LangGraph, Groq/Gemini, and a local SQLite knowledge base.

Marco accepts natural-language trip requests, validates them through a multi-agent security pipeline, and returns a structured travel plan with flights, hotels, activities, visa requirements, currency conversion, cost estimates, and a packed day-by-day itinerary — rendered on an interactive map.

---

## Table of Contents

1. [Features](#features)
2. [Supported Destinations](#supported-destinations)
3. [Quick Start](#quick-start)
4. [Environment Variables](#environment-variables)
5. [Supported API Keys](#supported-api-keys)
6. [Example Session](#example-session)
7. [Admin Mode](#admin-mode)
8. [Testing](#testing)
9. [Architecture Overview](#architecture-overview)
10. [Project Status](#project-status)
11. [License](#license)

---

## Features

### Core Planning

- **Natural-language input** — accepts requests like "Plan a 7-day trip from TLV to Paris for $3000"
- **Dual LLM providers** — Groq (fast, cheap) or Gemini (capable), switchable via `.env`
- **HITL (Human-in-the-Loop)** — asks for missing details before planning, then lets you approve, edit, or cancel
- **Deterministic plan critic** — budget + completeness gate with configurable auto-replan cap
- **Smart Replanner** — re-runs only agents affected by parameter changes; unaffected results are reused from cache
- **Session memory** — airline, dietary, and travel preferences persist across conversations
- **PDF export** — completed plans exported to `data/exports/`

### Live Data & Itinerary

- **Dynamic live attractions, restaurants & events** — `ExperienceAgent` queries SerpAPI (Google Maps / Google Events) before falling back to the static SQLite database, so every plan shows real per-city top sights and current events:
  - Attractions cached to disk for **30 days**
  - Restaurants and events cached for **14 days** (they shift faster)
  - Falls back to SQLite transparently when `SERPAPI_KEY` is absent

- **Packed day-by-day itineraries** — each full travel day is structured with six slots:
  - 09:00 + 11:00 — two morning activities
  - 13:00 — lunch (real restaurant names from live data)
  - 14:30 + 16:30 — two afternoon activities
  - 19:30 — dinner
  - 21:00 — optional evening event (when one is available)
  - Departure day is lighter: one morning outing + checkout + lunch

- **Hybrid event scheduling** — live events are interleaved with attractions (every ~3 activity slots) via `_interleave()`, rather than being force-pinned to 21:00; only events that name a geocodable venue ("… at &lt;Venue&gt;") appear on the timeline so every event card has a map pin

- **Live web enrichment** — Serper.dev (primary) + Tavily (fallback) for web search and geocoding, live-flight lookups with time-conflict detection, booking deep-links, point-to-point transit routing, live currency rates

### Web UI

- **Full-stack web interface** — FastAPI backend streams progress via Server-Sent Events (SSE) to a React/Vite SPA:
  - Split conversation/plan view
  - Interactive Leaflet map with hotel, attraction, and airport pins; marker clustering; day route lines; type filters
  - **Map info card** — click any pin to fetch a Wikipedia description on demand (MediaWiki API, sessionStorage-cached), with a "Read more ↗" link
  - **Timeline synced to map** — dead-click prevention via `onMappedStops`: timeline rows are only clickable when their stop resolved to a geocoded pin; stops deduped by `stopId` (not name) so recurring restaurants keep separate pins
  - Google SSO + guest sessions, HITL approve/edit/cancel cards, light/dark theming, PDF/print export

- **Rich terminal REPL** — `python run.py` — always supported alongside the web UI

### Security

- **Dual Supervisor Architecture:**
  - `WebSupervisor` — security-aware coordinator, enforces the Zero-Trust pipeline
  - `DBSupervisor` — dispatches Tier 1 DB agents inside the WebSupervisor security perimeter
  - Both tiers run concurrently via `asyncio.gather`

- **Zero-Trust pipeline (6 steps):**
  1. Lakera Guard v2 outbound prompt-injection check
  2. Regex sanitization of user input
  3. URL/SSRF blocking for user-supplied URLs
  4. Google Safe Browsing inbound URL scan
  5. Microsoft Presidio PII redaction (fully local, no API key)
  6. Malicious-content + natural-language injection regex scan

- **In-loop researcher hardening** — `secure_tool` wraps every researcher tool with:
  - Argument allow-list (covert-channel control)
  - Per-tool egress policy (geocode/currency APIs cannot reach the open web)
  - Output scrubbing + `<<UNTRUSTED_DATA>>` delimiters
  - Per-run canary token to detect system-prompt leakage

- **Web-edge hardening** — DOMPurify (LLM-borne XSS), Pydantic payload validation, slowapi rate limiting, optional Cloudflare Turnstile CAPTCHA, signed HTTP-only session cookies with claim-on-first-use IDOR protection

- **Additional Epic 1 controls** — field-level vetting cache, Context Isolation (quarantine poisoned sub-agent output), memory-poisoning protection (AAI006), consumption circuit breaker (LLM10 / `max_agent_iterations`), Security Scorecard at session exit

> **See also:** [SECURITY.md](SECURITY.md) for the full threat model, pipeline details, and web-edge hardening (§10).

### Observability & Performance

- **Semantic caching** — 384-dim cosine similarity (MiniLM-L6-v2, threshold ≥ 0.85); repeated requests served instantly; background writes via `ThreadPoolExecutor` never block the user
- **Token tracking** — input/output tokens and estimated cost logged per LLM call
- **LangSmith tracing** — optional, via `LANGSMITH_API_KEY` + `LANGSMITH_TRACING=true`
- **Demo mode** — `DEMO_MODE=true` skips live web agents for fast, zero-cost presentations

---

## Supported Destinations

**Paris · London · Tokyo · New York · Berlin**

Adding a new destination requires entries in `src/config/city_registry.py` and SQLite rows in `src/utils/db_init.py`. No other files need changing.

---

## Quick Start

### Step 1 — Install dependencies

```bash
pip install -r requirements.txt
```

### Step 2 — Install Presidio PII redaction (local, no API key)

```bash
pip install presidio-analyzer presidio-anonymizer
python -m spacy download en_core_web_sm
```

> **Note:** `en_core_web_lg` gives better accuracy. Marco runs without Presidio — PII redaction is silently skipped until the spaCy model is present.

### Step 3 — Configure environment variables

Create `.env` in the project root:

```env
# Required — pick one LLM provider
LLM_PROVIDER=groq
GROQ_API_KEY=your_groq_key

# or:
# LLM_PROVIDER=gemini
# GOOGLE_API_KEY=your_google_key

# Required for the web UI (generate a real secret in production)
SESSION_COOKIE_SECRET=change-me

# Recommended — live data (all have offline fallbacks)
SERPAPI_KEY=your_serpapi_key          # Live attractions, restaurants, events, flights
SERPER_API_KEY=your_serper_key        # Primary web search + place geocoding
TAVILY_API_KEY=your_tavily_key        # Tier 2 web research + Serper fallback
OPENCAGE_API_KEY=your_opencage_key    # Place geocoding for map pins
TICKETMASTER_API_KEY=your_key         # Live events feed
EXCHANGERATE_API_KEY=your_key         # Live currency conversion

# Optional — security hardening (regex / fail-open fallbacks active without these)
# LAKERA_API_KEY=your_key
# GOOGLE_SAFE_BROWSING_KEY=your_key

# Optional — security toggles
# INBOUND_SEMANTIC_SCAN=true          # Adds ~50 ms; off by default
# SECURITY_STRICT_MODE=true           # Block all URLs when no Safe Browsing key

# Optional — observability
# LANGSMITH_API_KEY=your_key
# LANGSMITH_TRACING=true
```

> **Tip:** Generate a secure session secret with:
> ```bash
> python3 -c "import secrets; print(secrets.token_hex(32))"
> ```

### Step 4 — Health check (recommended)

```bash
python run.py --check
```

Validates the LLM provider key, travel database, cache directory, embedding model, and optional API keys — without starting the app. Fix any `[FAIL]` items before proceeding.

### Step 5 — Run

#### Option A: Terminal UI (Rich REPL)

```bash
python run.py
```

#### Option B: Full-stack web UI

Run the backend and frontend in two separate terminals.

**Terminal 1 — Backend (FastAPI + SSE)**

```bash
python -m uvicorn src.api.main:app --reload
```

Backend runs at `http://127.0.0.1:8000`.

**Terminal 2 — Frontend (React/Vite)**

```bash
cd marco-react
npm install        # first time only
npm run dev
```

Frontend runs at `http://localhost:5173` — open this in your browser.

> **Note:** The web UI requires `SESSION_COOKIE_SECRET` in `.env`. The API server automatically enables stricter security posture at startup (`API_STRICT_SECURITY=true`). Set `API_STRICT_SECURITY=false` to use relaxed posture for local API debugging.

---

## Environment Variables

All configuration lives in `src/config/settings.py` and is loaded from `.env` at startup.

| Variable | Required | Default | Purpose | Fallback when absent |
|---|---|---|---|---|
| `LLM_PROVIDER` | Yes | `gemini` | `groq` or `gemini` | Defaults to `gemini` |
| `GROQ_API_KEY` | If `LLM_PROVIDER=groq` | — | Groq LLM inference | Startup error |
| `GOOGLE_API_KEY` | If `LLM_PROVIDER=gemini` | — | Gemini LLM inference | Startup error |
| `LLM_MODEL` | No | Provider default | Override model name | `llama-3.1-8b-instant` / `gemini-2.5-flash` |
| `SESSION_COOKIE_SECRET` | Web UI | Dev default (insecure) | Signs HTTP-only session cookies | Warns at startup; web UI still works locally |
| `SERPAPI_KEY` | No | — | Live attractions, restaurants, events, flights via SerpAPI | Static SQLite DB data |
| `SERPER_API_KEY` | No | — | Primary web search + place geocoding (Serper.dev) | Tavily fallback → static coordinates |
| `TAVILY_API_KEY` | No | — | Tier 2 web research + Serper fallback | Offline/static data |
| `OPENCAGE_API_KEY` | No | — | Place geocoding (OpenCage) | Static city-centre coordinates |
| `TICKETMASTER_API_KEY` | No | — | Live events from Ticketmaster | Static mock event list |
| `EXCHANGERATE_API_KEY` | No | — | Live currency exchange rates | Static baseline rates |
| `LAKERA_API_KEY` | No | — | Lakera Guard v2 outbound injection detection | Compiled-regex fallback (fail-open) |
| `GOOGLE_SAFE_BROWSING_KEY` | No | — | Inbound URL safety scan | All URLs pass through (fail-open) |
| `TURNSTILE_SECRET` | No | — | Cloudflare Turnstile CAPTCHA on chat routes | CAPTCHA check disabled |
| `FRONTEND_ORIGIN` | No | — | Extra CORS origin for a deployed frontend | Only `localhost:5173` allowed |
| `INBOUND_SEMANTIC_SCAN` | No | `false` | Embedding-based paraphrase-injection scan on web tool results | Off |
| `SECURITY_STRICT_MODE` | No | `false` | Block all URLs when no Safe Browsing key (recommended for production) | Fail-open |
| `API_STRICT_SECURITY` | No | `true` | API server opts into fail-closed security posture at startup | Enabled |
| `DEMO_MODE` | No | `false` | Skip live web agents; all results from local DB (fast, zero API cost) | Off |
| `LANGSMITH_API_KEY` | No | — | LangSmith tracing | Disabled |
| `LANGSMITH_TRACING` | No | `false` | Enable LangSmith tracing | Off |
| `LANGSMITH_PROJECT` | No | `marco-travel-planner` | LangSmith project name | Default name |
| `ADMIN_EMAILS` | No | `` | Comma-separated Google emails with admin access (server log stream) | No admin |
| `SECURITY_AUDIT_LOG` | No | `true` | Append security events to HMAC hash-chained `security_audit.db` | Enabled |
| `AUDIT_HMAC_KEY` | No | Dev default | HMAC signing key for the audit log — **override in production** | Insecure dev default |

---

## Supported API Keys

| Key | Provider | Purpose | Fallback | Required? |
|---|---|---|---|---|
| `GROQ_API_KEY` | [Groq](https://console.groq.com/) | LLM inference (fast, cheap) | — | If `LLM_PROVIDER=groq` |
| `GOOGLE_API_KEY` | [Google AI Studio](https://aistudio.google.com/) | Gemini LLM inference | — | If `LLM_PROVIDER=gemini` |
| `SERPAPI_KEY` | [SerpAPI](https://serpapi.com/) | Live attractions, restaurants, events (Google Maps/Events), live flights (Google Flights); 30-day disk cache (attractions) / 14-day (restaurants + events) | Static SQLite DB | No |
| `SERPER_API_KEY` | [Serper.dev](https://serper.dev/) | Primary web search + place geocoding (Google-grade results) | Tavily fallback | No |
| `TAVILY_API_KEY` | [Tavily](https://tavily.com/) | Tier 2 web research + fallback when Serper is absent | Offline static data | No |
| `OPENCAGE_API_KEY` | [OpenCage](https://opencagedata.com/) | Place geocoding for map pins | Static city-centre coordinates | No |
| `TICKETMASTER_API_KEY` | [Ticketmaster](https://developer.ticketmaster.com/) | Live events feed | Static mock event list | No |
| `EXCHANGERATE_API_KEY` | [ExchangeRate-API](https://www.exchangerate-api.com/) | Live currency conversion | Static baseline rates | No |
| `LAKERA_API_KEY` | [Lakera](https://www.lakera.ai/) | Outbound prompt-injection detection (Zero-Trust Step 1) | Compiled-regex scan (fail-open) | No |
| `GOOGLE_SAFE_BROWSING_KEY` | [Google Safe Browsing](https://developers.google.com/safe-browsing) | Inbound URL malware/phishing scan (Zero-Trust Step 4) | Fail-open; set `SECURITY_STRICT_MODE=true` to flip to fail-closed | No |
| `TURNSTILE_SECRET` | [Cloudflare Turnstile](https://www.cloudflare.com/products/turnstile/) | CAPTCHA on chat routes (Denial-of-Wallet protection) | CAPTCHA disabled | No |
| `LANGSMITH_API_KEY` | [LangSmith](https://smith.langchain.com/) | LLM call tracing and observability | Disabled | No |

---

## Example Session

```
Marco: Welcome! I'm Marco, your AI travel planner.
You: Plan a 7-day trip to Paris with a budget of $3000

Marco: I'll need a few more details to plan your trip:
  → What's your departure airport? (e.g. TLV, JFK, LHR)
  → What country is your passport from?

You: From TLV, Israeli passport

Marco: [Runs planner — dispatches all 7 agents in parallel ...]

─── Section 1 — Database Data ────────────────────────────────
Trip Summary
- Origin: TLV (Tel Aviv) → Paris, France
- Duration: 7 days | Budget: $3,000.00 USD

Flights
- El Al: LY315, $450  •  Air France: AF1502, $520

Hotels
- Hotel Louvre Rivoli: $120.00/night (4 stars)  •  ...

Activities, Restaurants, Weather, Visa ...

─── Section 2 — Live Web Data ────────────────────────────────
Currency (live): 3000.00 USD = 2760.00 EUR
Upcoming events: Jazz Festival at Parc Floral (June 14–15) ...
Top hotels by reviews: ...

─── Section 3 — Notes and Assumptions ───────────────────────
Your $3,000 budget comfortably covers this 7-day Paris trip ...

Critic score: 8/10 ✓  Plan is within budget.

[A] Approve  [E] Edit  [C] Cancel  →  a

Marco: Plan approved! Saving to cache in the background.
```

---

## Admin Mode

Append `ADMIN00` to the session ID prompt to enable the async reviewer, which critiques the approved plan and appends its analysis to the terminal:

```
Session ID: mysessionADMIN00
```

---

## Testing

### Run tests

```bash
# Full test suite
pytest

# Core integration audit suite
pytest tests/test_validator.py \
       tests/test_hitl_resume.py \
       tests/test_cache_store.py \
       tests/test_cache_store_check.py \
       tests/test_web_supervisor.py \
       tests/test_planner_dependency_graph.py -v

# Fully offline web API tests (zero HTTP calls, zero API cost)
pytest tests/test_web_api_mocked.py -v

# Semantic cache integration tests
pytest tests/test_semantic_cache.py tests/test_semantic_cache_mission2.py -v

# P0 regression tests
pytest tests/test_p0_fixes.py -v

# Security / prompt-injection red-team regression suite
pytest tests/test_injection_red_team.py -v
```

### Audit Coverage Summary

| Test File | What It Confirms |
|---|---|
| `test_validator.py` | 3-stage validation (regex → vector → LLM) catches Blocked Scope and Prompt Injection without crashing |
| `test_hitl_resume.py` | HITL state recovery: `resume_hitl_context` merges clarification replies into `pending_trip_context` and clears the pause flag |
| `test_cache_store_check.py` | `DEFAULT_HIT_THRESHOLD = 0.85` (inclusive); `cache_store._executor` is a `ThreadPoolExecutor` singleton; `run_cache_store` returns immediately (fire-and-forget) |
| `test_web_supervisor.py` | Dual Supervisor routing: DB + web tier dispatch, cross-tier result merging, failed-tier isolation, CyberAgent integration, vetted context forwarded to `DBSupervisor` |
| `test_planner_dependency_graph.py` | `diff_changed_tasks`: `origin_airport` change invalidates `fetch_flights` **and** `transport_live_research` (Tier 2), while `fetch_hotels` is preserved; dual-format task registry resolves both string and enum keys |
| `test_injection_red_team.py` | Adversarial regression: HITL injection bypass blocked, `hitl_feedback` sanitizer, NL-injection redaction, `secure_tool` arg cap + output scrub + delimiters, strict-mode URL fail-closed, canary leak detection, output sanitizer |

---

## Architecture Overview

The system runs in two concurrent tiers, coordinated by a security-aware supervisor.

```
User message
  │
  ▼
3-stage Validator (regex → vector → Groq LLM)
  │
  ▼
Master Orchestrator → cache_check / preferences_memory / researcher
  │ cache miss
  ▼
Master Planner (wave scheduler)
  │
  ▼
WebSupervisor ─── CyberAgent (6-step Zero-Trust pipeline)
  │
  ├─ asyncio.gather ────────────────────────────────────────────────────────────┐
  │                                                                              │
  │  DBSupervisor (Tier 1)                  _dispatch_web_agents (Tier 2)       │
  │  ┌───────────────────────────┐          ┌───────────────────────────────┐   │
  │  │ asyncio.gather            │          │ asyncio.gather                │   │
  │  │  TransportAgent           │          │  TransportWebAgent            │   │
  │  │  StayAgent                │          │  StayWebAgent                 │   │
  │  │  ExperienceAgent          │          │  ExperienceWebAgent           │   │
  │  │   ├─ SerpAPI (live) ──┐   │          │  ManagerWebAgent              │   │
  │  │   └─ SQLite (fallback) │   │          │  (deterministic direct calls, │   │
  │  │  (no CyberAgent)       │   │          │   no LLM/ReAct loop)          │   │
  │  └────────────────────────┘   │          └───────────────────────────────┘   │
  └──────────────────────────────────────────────────────────────────────────────┘
  │ merged results (both tiers + existing_results)
  ▼
Critic (deterministic budget gate)
  │
  ▼
HITL Approval → cache_store (background ThreadPoolExecutor) → summarizer
  │
  ▼
Itinerary Builder (packed schedule, hybrid event interleaving via _interleave)
  │
  ▼
React UI — interactive Leaflet map + synced timeline + Wikipedia info cards
```

### Key architectural notes

- **Tier 1 DB agents** (`TransportAgent`, `StayAgent`, `ExperienceAgent`) — serve SQLite-backed data deterministically; dispatched by `DBSupervisor`
- **Tier 2 web agents** (`TransportWebAgent`, `StayWebAgent`, `ExperienceWebAgent`, `ManagerWebAgent`) — fetch live data via deterministic direct tool calls (`asyncio.gather`); no LLM/ReAct loop; secured by the WebSupervisor perimeter
- **Live-data hybrid layer in `ExperienceAgent`** — calls `fetch_live_attractions_sync`, `fetch_live_restaurants_sync`, and `fetch_live_events_sync` against SerpAPI first; results are disk-cached and shared across parallel agent runs; falls back to SQLite transparently when the key is absent
- **Semantic cache** — 384-dim MiniLM-L6-v2 vectors with cosine similarity ≥ 0.85 threshold; background `ThreadPoolExecutor` writes never block the user

For full Mermaid diagrams, dependency DAG, and wave scheduling tables, see [GRAPHS.md](GRAPHS.md).

For developer conventions, exact invariants, and security pipeline details, see [.claude/CLAUDE.md](.claude/CLAUDE.md).

---

## Project Status

| Phase | Focus | Status |
|---|---|---|
| P0 — Blocking fixes | `asyncio` safety, stale state reset, HITL loop cap, initial test suite | Done |
| P1 — High priority | City registry, settings module, planner decomposition, token tracking | Done |
| P2 — Important | Dead code removal, typed state, logging standards, mock tests, semantic cache | Done |
| Epic 3 — Hierarchical Agents & Security | `WebSupervisor` + `CyberAgent` Zero-Trust pipeline, 4 Tier 2 web agents, Microsoft Presidio PII redaction (local), Lakera Guard v2, `diff_changed_tasks` cascade fix, regression audit passed | Done |
| Dual Supervisor Architecture | `DBSupervisor` for Tier 1 DB agents, `dispatch_tracker.py` for thread-safe CLI status, tier-split task registry, full test coverage | Done |
| Prompt-Injection Hardening (OWASP LLM / ASI) | In-loop `secure_tool` (arg allow-list + output scrub + delimiters), NL-injection inbound scan, optional semantic scan, canary prompt-leak detection, HITL injection-scan reorder + feedback sanitizer, fail-closed strict mode, output sanitizer, red-team regression suite | Done |
| Epic 1 — Security & Hardening (1.1–1.9) | Researcher `secure_tool` wrapping + parallelization, URL/SSRF blocking, per-tool egress allow-list, field-level vetting cache, Context Isolation, memory-poisoning protection (AAI006), consumption circuit breaker (LLM10), Security Scorecard — see [SECURITY.md](SECURITY.md) | Done |
| Epic 2 — Live Data, Speed & Quality (2.2–2.6) | Serper.dev primary search + place geocoding (Tavily fallback), map-URL generation, transit routing, booking deep-links, live-flight lookups, time-conflict critic, day-by-day itinerary builder | Done |
| Full-Stack UI | FastAPI SSE server, React/Vite SPA, interactive Leaflet map (pins/clustering/route/filters), timeline synced to map, Google SSO/guest sessions, HITL cards, PDF/print export | Done |
| Dynamic Attractions & Rich Itineraries | `ExperienceAgent` live data via SerpAPI (attractions + restaurants + events, 30/14-day disk cache, SQLite fallback); packed days (09:00 + 11:00 + 13:00 + 14:30 + 16:30 + 19:30 + 21:00); hybrid event scheduling (`_interleave`, venue-filtered); Wikipedia map info card (MediaWiki API, sessionStorage cache); `onMappedStops` dead-click prevention; itinerary stop dedup by `stopId` | Done |
| P4 — Future | `AsyncSqliteSaver` migration, hardened `output_sanitizer` + `SECURITY_STRICT_MODE` for public deploys, expand beyond 5 cities | Planned |

---

## License

MIT
