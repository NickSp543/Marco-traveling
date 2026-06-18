# Marco — AI Travel Planner

> Enterprise-grade AI travel planner powered by LangGraph, Groq/Gemini, and a local SQLite knowledge base.

Marco accepts natural-language trip requests, validates them through a multi-agent security pipeline, and returns a structured travel plan covering flights, hotels, activities, visa requirements, currency conversion, and cost estimates.

---

## Features

- **Natural-language input** — "Plan a 7-day trip from TLV to Paris for $3000"
- **Dual Supervisor Architecture** — `WebSupervisor` acts as the security-aware coordinator enforcing the full 6-step `CyberAgent` Zero-Trust pipeline; a dedicated `DBSupervisor` exclusively dispatches the three Tier 1 DB agents while `WebSupervisor._dispatch_web_agents()` runs the four Tier 2 web agents; both tiers execute concurrently in a single `asyncio.gather` wave, combining fast deterministic SQLite results with live web intelligence
- **Zero-Trust security layer** — `WebSupervisor` + `CyberAgent` enforce a 6-step pipeline on every dispatch: Lakera Guard v2 outbound injection check, regex sanitization, Google Safe Browsing inbound URL scan, **Microsoft Presidio PII redaction** (fully local, no API key), and a malicious-content **+ natural-language injection** regex scan; `DBSupervisor` has no `CyberAgent` of its own — it operates inside the `WebSupervisor` security perimeter
- **In-loop prompt-injection hardening (researcher)** — the four Tier 2 web agents are **deterministic direct-call** agents (no LLM/ReAct loop) and are covered by the perimeter alone; the in-loop layer hardens the one remaining LLM ReAct loop — the `researcher`: `secure_tool` wraps every researcher tool with a tight argument allow-list (covert-channel control) + per-tool egress policy, scrubs tool output for injection, and wraps free-text results in `<<UNTRUSTED_DATA>>` delimiters; a per-run **canary token** detects system-prompt leakage; the HITL path scans harm/injection **before** fast-approve; an **output sanitizer** defuses markdown-image / `javascript:` exfiltration for the web UI. Optional toggles: `INBOUND_SEMANTIC_SCAN` (embedding-based paraphrase detection) and `SECURITY_STRICT_MODE` (fail-closed URL blocking)
- **Epic 1 — Enterprise Security & Hardening (OWASP LLM 2025 + Agentic AI 2026)** — the researcher now wraps its tools with `secure_tool` and decomposes queries into **parallel** sub-queries (`asyncio.gather`); strict **user-input URL/SSRF blocking** in the validator (`BLOCKED_MALICIOUS_URL`); a **per-tool egress allow-list** (`_TOOL_NETWORK_POLICY` — geocode/currency APIs cannot reach the open web); **field-level outbound vetting cache** (sha256 hashes skip re-vetting unchanged `TripContext` fields across HITL replans); **Context Isolation** (poisoned sub-agent outputs are dropped wholesale, not just redacted — cascading-hallucination prevention); **Memory-poisoning protection** (AAI006 — user preferences sanitized before the SQLite checkpoint); a **consumption circuit breaker** (LLM10 — halts runaway agent loops via `max_agent_iterations`); and a **Security Scorecard** that quantifies every neutralized threat in a `rich` table at session exit. Full details in **[SECURITY.md](SECURITY.md)**
- **Epic 2 — Live Data, Speed & Quality** — **Serper.dev** is now the primary web-search and place-geocoding engine (Google-grade results via `google.serper.dev`), with **Tavily as an automatic fallback** through the unified `_web_search()`; **place-level geocoding + map-URL generation** (`geocode_place` / `build_map_url`); **point-to-point public-transport routing** (Task 2.5 — Google Maps transit deep links + a haversine ETA from verified coordinates, no API key); **booking deep-links** (Task 2.6 — Google Flights / Booking.com / GetYourGuide, pure deterministic URL builders); **live-flight lookups** feeding a **deterministic time-conflict critic** (Task 2.4 — flags impossible/late flight-arrival vs. hotel check-in, advisory-only); and a **day-by-day itinerary builder** that turns the flat plan into a timed per-day schedule
- **Full-stack web UI (FastAPI + React/Vite)** — `src/api/main.py` streams graph progress (per-node status + backend logs) to a React SPA over **Server-Sent Events**; the UI renders a split conversation/plan view, an **interactive Leaflet map** (hotel/attraction/airport pins, marker clustering, a day route line, type filters) and a **day-by-day timeline synced to the map by place name**, plus Google SSO/guest sessions, HITL approve/edit/cancel cards, light/dark theming, and PDF/print export. The original Rich terminal REPL (`python run.py`) remains fully supported
- **Web-edge security (API + SPA hardening)** — the internet-facing layer is hardened against 4 vectors on top of the in-graph defences: **DOMPurify** sanitizes all AI/web content before it hits the DOM (LLM-borne XSS); strict **Pydantic** models enforce length/type/enum limits on every route (payload tampering → 422 before the graph); **slowapi** rate-limits the budget-spending chat routes + optional **Cloudflare Turnstile** (Denial-of-Wallet); and a signed **HTTP-only session cookie** (Google or guest) with **claim-on-first-use session ownership** stops IDOR — `GET /session/{id}/state` for someone else's id returns **403**. CORS is locked to explicit origins. Full details in **[SECURITY.md](SECURITY.md)** §10
- **Tier 1 DB agents** — `TransportAgent`, `StayAgent`, `ExperienceAgent` serve SQLite-backed flight, hotel, activity, weather, and event data deterministically (dispatched via `DBSupervisor`)
- **Tier 2 Hierarchical Web Agents** — `TransportWebAgent`, `StayWebAgent`, `ExperienceWebAgent`, `ManagerWebAgent` fetch live pricing, events, geocoding, and currency data via **deterministic direct tool calls** (`asyncio.gather`, no LLM/ReAct loop — args derive from `TripContext`), dispatched via `_dispatch_web_agents()`
- **Smart Replanner** — detects parameter changes and re-runs only the affected agents (e.g. changing `origin_airport` re-runs flights and `transport_live_research`, while reusing hotels and activities from cache); `allowed_tasks` is passed to both tiers, each filtering independently
- **Semantic caching** — 384-dim cosine similarity (MiniLM-L6-v2, threshold ≥ 0.85) serves repeated requests instantly, with background `ThreadPoolExecutor` writes that never block the user
- **HITL (Human-in-the-Loop)** — the agent asks for missing trip details before planning, then resumes; users can approve, edit, or cancel the final plan
- **Deterministic plan critic** — budget + completeness gate with configurable auto-replan cap
- **PDF export** — completed plans exported to `data/exports/` via `export_plan_to_pdf`
- **Dual LLM providers** — Groq (fast, cheap) or Gemini (capable), switchable via `.env`
- **Session memory** — airline, dietary, and travel preferences persist across conversations
- **Token tracking** — input/output tokens and estimated cost logged per LLM call
- **LangSmith tracing** — optional observability via `LANGSMITH_API_KEY` + `LANGSMITH_TRACING=true`

---

## Supported Destinations

**Paris · London · Tokyo · New York · Berlin**

Adding a new destination requires entries in `src/config/city_registry.py` and SQLite rows in `src/utils/db_init.py`. No other files need changing.

---

## Quick Start

### 1. Install dependencies

```bash
pip install -r requirements.txt
```

### 2. Install Presidio PII redaction (local, no API key)

```bash
pip install presidio-analyzer presidio-anonymizer
python -m spacy download en_core_web_sm
```

> For best accuracy you can use `en_core_web_lg` instead of `en_core_web_sm`.
> Marco runs without Presidio installed — PII redaction is silently skipped until the spaCy model is present.

### 3. Configure

Create `.env` in the project root:

```env
# Required — pick one LLM provider
LLM_PROVIDER=groq
GROQ_API_KEY=your_groq_key

# or:
# LLM_PROVIDER=gemini
# GOOGLE_API_KEY=your_google_key

# Recommended — web enrichment tools (all have offline fallbacks)
SERPER_API_KEY=your_key          # Epic 2 — primary web search + place geocoding (Tavily is the fallback)
TAVILY_API_KEY=your_key          # Tier 2 web research + fallback search engine when SERPER_API_KEY absent
OPENCAGE_API_KEY=your_key        # Geocoding (static city coordinates fallback)
TICKETMASTER_API_KEY=your_key    # Live events (static mock list fallback)
EXCHANGERATE_API_KEY=your_key    # Live currency rates (static baseline fallback)

# Optional — security hardening (regex / fail-open fallbacks are active without these)
# LAKERA_API_KEY=your_key              # Lakera Guard v2 outbound prompt-injection detection
# GOOGLE_SAFE_BROWSING_KEY=your_key   # Inbound URL safety scan

# Optional — security toggles (defaults preserve current behaviour)
# INBOUND_SEMANTIC_SCAN=true          # Embedding-based paraphrase-injection scan on web research (Step 6b)
# SECURITY_STRICT_MODE=true           # Fail-CLOSED: block all URLs when no Safe Browsing key (internet-facing deploys)

# Optional — observability
# LANGSMITH_API_KEY=your_key
# LANGSMITH_TRACING=true
```

### 4. Run

```bash
python run.py
```

The app validates your `.env` on startup and prints a clear error if any required key is missing. Use `python run.py --check` to run the health check without starting the REPL.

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
### 5. Running the Application (Full Stack)

Marco uses a dual-stack setup: a FastAPI backend for the AI logic and a React/Vite frontend for the modern UI. You will need to run both concurrently in separate terminal windows.

#### Terminal 1: Start the Backend (API)
Open a terminal in the root of the project (`travel-agent/`) and start the FastAPI server:

```bash
python -m uvicorn src.api.main:app --reload
```
*The backend will start running at `http://127.0.0.1:8000`.*

#### Terminal 2: Start the Frontend (UI)
Open a **new** terminal, navigate into the React directory, and start the Vite development server:

```bash
cd marco-react
npm run dev
```
*The frontend will start running (usually at `http://localhost:5173`). Open this link in your browser to start chatting with Marco!*


## Admin Mode

Append `ADMIN00` to the session ID prompt to enable the async reviewer, which critiques the approved plan and appends its analysis to the terminal:

```
Session ID: mysessionADMIN00
```

---

## Testing

```bash
# Run the full test suite
pytest

# Audit suite — core integration checks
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
```

### Audit Coverage Summary

| Test File | What It Confirms |
|---|---|
| `test_validator.py` | 3-stage validation (regex → vector → LLM) catches Blocked Scope and Prompt Injection without crashing |
| `test_hitl_resume.py` | HITL state recovery: `resume_hitl_context` merges clarification replies into `pending_trip_context` and clears the pause flag |
| `test_cache_store_check.py` | `DEFAULT_HIT_THRESHOLD = 0.85` (inclusive); `cache_store._executor` is a `ThreadPoolExecutor` singleton; `run_cache_store` returns immediately (fire-and-forget) |
| `test_web_supervisor.py` | Dual Supervisor routing: DB + web tier dispatch, cross-tier result merging, failed-tier isolation, CyberAgent integration, vetted context forwarded to `DBSupervisor` |
| `test_planner_dependency_graph.py` | `diff_changed_tasks`: `origin_airport` change invalidates `fetch_flights` **and** `transport_live_research` (Tier 2), while `fetch_hotels` is preserved; dual-format task registry resolves both string and enum keys |
| `test_injection_red_team.py` | Adversarial regression: HITL injection bypass blocked (legit answers preserved), `hitl_feedback` sanitizer, inbound NL-injection redaction with benign-prose preservation, `secure_tool` arg cap + output scrub + delimiters, strict-mode URL fail-closed, canary leak detection, output sanitizer |

---

## Architecture Overview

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
WebSupervisor ─── CyberAgent (6-step Zero-Trust: Steps 1-2 outbound · Steps 4-6 inbound)
  │
  ├─ asyncio.gather ────────────────────────────────────────────────────────────┐
  │                                                                              │
  │  DBSupervisor (Tier 1)                  _dispatch_web_agents (Tier 2)       │
  │  ┌───────────────────────────┐          ┌───────────────────────────────┐   │
  │  │ asyncio.gather            │          │ asyncio.gather                │   │
  │  │  TransportAgent           │          │  TransportWebAgent            │   │
  │  │  StayAgent                │          │  StayWebAgent                 │   │
  │  │  ExperienceAgent          │          │  ExperienceWebAgent           │   │
  │  │  (no CyberAgent)          │          │  ManagerWebAgent              │   │
  │  └───────────────────────────┘          │  (deterministic direct calls: │   │
  │                                          │   no LLM/ReAct loop; secured  │   │
  │                                          │   by the perimeter, Steps 4-6)│   │
  │                                          └───────────────────────────────┘   │
  └──────────────────────────────────────────────────────────────────────────────┘
  │ merged results (both tiers + existing_results)
  ▼
Critic (deterministic budget gate)
  │
  ▼
HITL Approval → cache_store (background ThreadPoolExecutor) → summarizer
```

For full Mermaid diagrams, dependency DAG, and wave scheduling tables, see [GRAPHS.md](GRAPHS.md).
For developer conventions, exact invariants, and security pipeline details, see [.claude/CLAUDE.md](.claude/CLAUDE.md).

---

## Project Status

| Phase | Focus | Status |
|---|---|---|
| P0 — Blocking fixes | `asyncio` safety, stale state reset, HITL loop cap, initial test suite | Done |
| P1 — High priority | City registry, settings module, planner decomposition, token tracking | Done |
| P2 — Important | Dead code removal, typed state, logging standards, mock tests, semantic cache | Done |
| **Epic 3 — Hierarchical Agents & Security** | `WebSupervisor` + `CyberAgent` Zero-Trust pipeline, 4 Hierarchical Web Agents, **Microsoft Presidio** PII redaction (local), Lakera Guard v2, `diff_changed_tasks` cascade fix, Regression Audit passed | **Done** |
| **Dual Supervisor Architecture** | `DBSupervisor` for Tier 1 DB agents, `dispatch_tracker.py` for thread-safe CLI status, tier-split task registry, full test coverage | **Done** |
| **Prompt-Injection Hardening (OWASP LLM / ASI)** | In-loop `secure_tool` (arg allow-list + output scrub + `<<UNTRUSTED_DATA>>` delimiters), NL-injection inbound scan, optional semantic scan, canary prompt-leak detection, HITL injection-scan reorder + feedback sanitizer, fail-closed strict mode, output sanitizer, `test_injection_red_team.py` regression suite | **Done** |
| **Epic 1 — Security & Hardening (1.1–1.9)** | Researcher `secure_tool` wrapping + parallelization, user-input URL/SSRF blocking, per-tool egress allow-list (least privilege), field-level vetting cache, Context Isolation (output quarantine), memory-poisoning protection (AAI006), consumption circuit breaker (LLM10), Security Scorecard observability — see [SECURITY.md](SECURITY.md) | **Done** |
| **Epic 2 — Live Data, Speed & Quality (2.2–2.6)** | Serper.dev primary search + place geocoding (Tavily fallback), map-URL generation, point-to-point transit routing, booking deep-links, live-flight lookups, deterministic time-conflict critic, day-by-day itinerary builder | **Done** |
| **Full-Stack UI** | FastAPI SSE server (`src/api/main.py`), React/Vite SPA, interactive Leaflet map (pins/clustering/route/filters), day-by-day timeline synced to the map, Google SSO/guest sessions, HITL cards, PDF/print export | **Done** |
| P4 — Future | `AsyncSqliteSaver` migration, harden `output_sanitizer` + `SECURITY_STRICT_MODE` for public deploys, expand beyond 5 cities | Planned |

---

## License

MIT
