# Marco — Frontend Architecture (`marco-react`)

> React 19 + Vite single-page app for the Marco AI Travel Planner.
> Talks to the FastAPI backend (`src/api/main.py`) over REST + **Server-Sent Events**.
> Companion to the backend docs: [README.md](../README.md) · [CLAUDE.md](../.claude/CLAUDE.md) · [GRAPHS.md](../GRAPHS.md) · [SECURITY.md](../SECURITY.md)

---

## 1. Overview

The UI is a **split-screen travel concierge**: a conversational panel on the left and a live "plan workspace" on the right (dynamic cards, an **interactive Leaflet map**, and a **day-by-day timeline**). It is intentionally a small, dependency-light surface that mirrors the backend's streaming graph in real time — the same per-node events the Rich CLI prints are streamed to the browser and rendered as status pills.

| Concern | Choice |
|---|---|
| Framework | React 19 (`react`, `react-dom`) |
| Build / dev server | Vite 8 (`npm run dev` → `http://localhost:5173`) |
| Styling | Inline style tokens + injected `<style>` blocks (light/dark theme objects); Tailwind/PostCSS configured |
| Auth | `@react-oauth/google` (Google SSO) + guest sessions |
| Map | `leaflet` + `leaflet.markercluster`, Carto Voyager/Dark tiles, OpenStreetMap **Nominatim** geocoding |
| Backend transport | `fetch` + REST and **`EventSource`** (SSE) against `VITE_API_URL` (default `http://127.0.0.1:8000`) |
| Persistence | `localStorage` (sessions, names, theme), namespaced per Google user |

### Source map

| File | Responsibility |
|---|---|
| `src/App.jsx` | The whole app shell: splash/auth, sessions sidebar, split panels, SSE streaming, HITL controls, state management, card modals, log overlay |
| `src/TravelMap.jsx` | Interactive Leaflet map — geocoding, pins, clustering, route line, filters, fit-bounds, name-based highlight/focus |
| `src/DayItinerary.jsx` | Day-by-day timeline — day tabs + vertical timeline; click a stop → highlight it on the map |
| `src/main.jsx`, `src/index.css`, `src/App.css` | Vite entry + base styles |

---

## 2. Live Data Streams

The backend is a LangGraph `StateGraph`; the UI never blocks on a request — it **streams**.

### 2.1 Chat stream (graph progress) — SSE

`executeChat()` opens `GET /chat/stream/{session_id}?message=...` and reads the response body as a stream, parsing `data:` SSE frames:

```
ev.type === 'node'   → dispatchNode({type:'NODE', node})   // light up a status pill
ev.type === 'done'   → append assistant reply, dispatchNode({type:'DONE'}),
                        then re-fetch the canonical session state
ev.type === 'error'  → surface a graceful error bubble
```

Per-node events drive a **status-pill timeline** (`NODE_LABELS`): `extract_metadata → validator → master_orchestrator → cache_check → master_planner → critic → hitl_approval → cache_store → …`, each rendered active/done as the graph advances. This is the browser equivalent of the CLI's per-node spinner.

A `useReducer` (`nodeReducer`, actions `START | NODE | DONE | RESET | SET_HITL`) owns the active/completed node sets and the global `isLoading` flag, so streaming progress is a single, predictable state machine.

### 2.2 Backend log stream — SSE

A second, always-on `EventSource` connects to `GET /logs/stream` and appends structured backend log lines (`{time, level, name, message}`) into a capped 500-line ring buffer, rendered in a toggleable full-screen **log overlay** with level-based coloring. This makes the agent pipeline observable from the browser during a demo.

### 2.3 Canonical state re-sync

After every `done`, HITL action, or session switch, `fetchState(sid)` calls `GET /session/{sid}/state` and reconciles the **authoritative** graph state (`values` + `next`):

- rebuilds the message list from `messages`,
- reads `cache_status` / `cache_ttl` into the KPI strip,
- reads `critic_results` / `critique_result` into the critic-score badge,
- derives **HITL pending** from `next.length > 0` + `awaiting_hitl_decision` / `awaiting_user_clarification` (and a distinct cache-hit approval path),
- pulls `planner_task_results`, `planner_structured_results`, `final_plan`, and `web_enrichment.coordinates` for the map and the card modals.

Streaming gives instant feedback; the state re-sync guarantees the UI converges to exactly what the checkpoint holds (including across reloads — LangGraph's `SqliteSaver` is the source of truth).

---

## 3. The Interactive Map (`TravelMap.jsx`)

Renders the trip geographically and stays in sync with the conversation and the timeline.

- **Coordinates:** uses backend-supplied `web_enrichment.coordinates` when present, else **client-side geocodes** the destination via OpenStreetMap **Nominatim** as a fallback. Hotels, activities, and the origin airport are geocoded per-place (throttled ~200 ms between requests to respect Nominatim usage) with a live progress bar.
- **Pins:** four typed pin classes — `destination` 📍, `hotel` 🏨, `activity` 🎯, `airport` ✈️ — as custom `divIcon`s with hover/active glow and rich tooltips.
- **Clustering & route:** `leaflet.markercluster` collapses dense pins; a dashed **route polyline** connects the destination → ordered activities; `fitBounds` frames all visible pins. Tiles swap between Carto **Voyager** (light) and **dark_all** (dark) with the app theme.
- **Filters & sidebar:** filter chips (All / Hotels / Attractions / Airport) and a grouped, scrollable pin list; hovering or clicking a list row flies the map to that pin and opens its tooltip.
- **Two-way sync with the timeline (by name):**
  - `highlightName` (string) → fly to the single matching pin (exact then fuzzy name match).
  - `focusNames` (string[]) → zoom/`fitBounds` to all pins for the selected itinerary day.

  These props are driven by `DayItinerary`'s `onSelectItem` / `onDayChange` callbacks. The match is **by place name**, which works because the backend's `services/itinerary.py` deliberately gives each timed item a `title` equal to the hotel/activity name the map geocodes (see CLAUDE.md invariant #38).

Leaflet and the markercluster plugin are **dynamically imported** (`import('leaflet')`) inside effects, keeping them out of the initial bundle until a plan exists.

---

## 4. The Day-by-Day Timeline (`DayItinerary.jsx`)

Consumes `final_plan.itinerary` — the deterministic per-day schedule the backend builds (`build_itinerary`, Tasks 2.4/2.5). It renders **day tabs** + a **vertical timeline** of timed items, each with a type icon (`flight ✈️`, `checkin 🏨`, `activity 🎯`, `event 🎫`, `meal 🍽️`, `free 🌿`, `checkout 🛄`), an optional detail line, and a transit hint (`🚇 ≈N min · Network`) sourced from the Task 2.5 point-to-point connections.

- "Place" items (`checkin`, `activity`, `event`, `checkout`) are **clickable** → `onSelectItem(item)` bubbles up to set the map's `highlightName`.
- Changing the active day → `onDayChange(day)` feeds the map's `focusNames` so the map reframes to that day's stops.

This is the "interactive day-by-day timeline synced to map" feature: the schedule and the geography are a single linked view.

---

## 5. State Management

All app state lives in `App.jsx` via React hooks (no external store):

- **`useReducer`** for the streaming node machine (Section 2.1).
- **`useState`** for sessions, messages, HITL flags (`hitlPending`, `graphPaused`, `showUpdateInput`, cache-hit approval flags), the live `agentState` snapshot, theme/animation toggles, the active card modal, panel mode (`split | left | right`), and the new-plan form fields.
- **`useRef`** for the SSE `AbortController`, the log `EventSource`, and DOM scroll anchors / outside-click handlers.
- **`useMemo` + `React.memo`** (`MemoizedMessage`) so the lightweight markdown renderer doesn't re-run for unchanged messages during high-frequency streaming.
- **`localStorage`** persists the session list, per-session display names, and active session — **namespaced by Google `sub`** for signed-in users; guests get an ephemeral random session with no persistence.

### HITL on the web

The plan-review card maps UI actions to the backend's decision vocabulary (`approve → approved`, `reject → edit`, `cancel → cancelled`) and posts to `POST /session/{id}/resume`. The backend resumes the **paused** LangGraph run via a `Command`/`GraphInterrupt` against the same checkpoint — so approve/edit/cancel from the browser is identical to the CLI's `[A]/[E]/[C]` prompt. A cache-hit awaiting approval is handled as a distinct, no-resume path (resolved locally + recorded in `localStorage`).

### Authentication & cookie wiring (Vector 3)

Every visitor — Google **or** guest — is authenticated by a signed, **HTTP-only** session cookie issued by the backend. The flow:

1. On the splash screen, "Sign in with Google" passes the **raw Google credential** through, and "Continue as Guest" sets `guest: true`.
2. `onEnter` is `async`: it **`await`s** `POST /auth/session` (`credentials: 'include'`) to establish the cookie **before** setting `activeSession` — so no session-scoped fetch/SSE fires unauthenticated.
3. **Every** backend call then sends the cookie: `credentials: 'include'` on `fetch`, `withCredentials: true` on the log `EventSource`.

Because the cookie is `HttpOnly`, JS never sees it (an XSS foothold can't steal the session); the backend enforces **claim-on-first-use ownership**, so a request for another user's `session_id` returns **403**. The cookie is read-only client state — there is no token in `localStorage`.

> **Same-site requirement (dev).** `BASE_URL` defaults to `http://localhost:8000` (not `127.0.0.1`) so the API is **same-site** with the Vite origin (`localhost:5173`); a `SameSite=Lax` cookie is then sent over plain HTTP with no TLS. For cross-site production set `COOKIE_SAMESITE=none` + `COOKIE_SECURE=true` (HTTPS) and `FRONTEND_ORIGIN` on the backend.

---

## 6. Backend Endpoints Consumed

All calls send credentials (`credentials: 'include'` / `withCredentials: true`); session-scoped routes are **owner-checked** (403 on mismatch).

| Method · Path | Used for |
|---|---|
| `POST /auth/session` | Exchange Google credential **or** `guest:true` → signed HTTP-only cookie (called first, on entry) |
| `GET /chat/stream/{session_id}?message=` | SSE — stream graph node events + final reply (rate-limited, captcha-gated, owner-checked) |
| `GET /logs/stream` | SSE — live backend log feed |
| `GET /session/{id}/state` | Canonical graph state re-sync (owner-checked) |
| `POST /session/{id}/resume` | HITL approve / edit / cancel (LangGraph `Command`, owner-checked) |
| `GET /sessions` · `DELETE /session/{id}` · `DELETE /sessions` · `PATCH /session/{id}` | Session list (own only) / delete / rename — owner-checked |

> **Security note.** The backend applies its full Zero-Trust pipeline + `output_sanitizer` before content reaches this UI (see [SECURITY.md](../SECURITY.md) §10). As a client backstop, **DOMPurify** (`src/sanitize.js`) sanitizes every AI/web string before it hits `dangerouslySetInnerHTML` or a Leaflet tooltip; the booking/routing links rendered here are plain `https` deep links from deterministic builders.

---

## 7. Running the UI

```bash
# Terminal 1 — backend (from repo root)
python -m uvicorn src.api.main:app --reload      # → http://localhost:8000

# Terminal 2 — frontend
cd marco-react
npm install
npm run dev                                       # → http://localhost:5173
```

> Use `http://localhost:8000` (the default `BASE_URL`), not `127.0.0.1:8000`, so the session cookie is same-site with the UI. Override with `VITE_API_URL` in other environments.

Set `VITE_API_URL` if the backend is not on `127.0.0.1:8000`. Build for production with `npm run build` (output in `dist/`); `vercel.json` is present for static deployment.
