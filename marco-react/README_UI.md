# Marco — Frontend Architecture (`marco-react`)

> React 19 + Vite single-page app for the Marco AI Travel Planner.
> Talks to the FastAPI backend (`src/api/main.py`) over REST + **Server-Sent Events**.
> Companion docs: [README.md](../README.md) · [CLAUDE.md](../.claude/CLAUDE.md) · [GRAPHS.md](../GRAPHS.md) · [SECURITY.md](../SECURITY.md)

---

## 1. Overview

The UI is a **split-screen travel concierge**: a conversational panel on the left and a live "plan workspace" on the right — dynamic cards, an interactive Leaflet map, and a day-by-day timeline. It mirrors the backend's streaming LangGraph pipeline in real time; the same per-node events the Rich CLI prints are streamed to the browser as status pills.

| Concern | Choice |
|---|---|
| Framework | React 19 (`react`, `react-dom`) |
| Build / dev server | Vite 8 — `npm run dev` → `http://localhost:5173` (`strictPort: true`) |
| Styling | Inline style tokens + injected `<style>` blocks (light/dark theme objects); Tailwind/PostCSS configured |
| Auth | `@react-oauth/google` (Google SSO) + guest sessions |
| Map | `leaflet` + `leaflet.markercluster`, Carto Voyager/Dark tiles, OpenStreetMap Nominatim geocoding |
| Backend transport | `fetch` + REST and `EventSource` (SSE) against `VITE_API_URL` (default `http://localhost:8000`) |
| Persistence | `localStorage` (sessions, names, theme) namespaced per Google user; `sessionStorage` (geocoding + Wikipedia caches) |

### Source files

| File | Responsibility |
|---|---|
| `src/App.jsx` | App shell: splash/auth, sessions sidebar, split panels, SSE streaming, HITL controls, state, card modals, log overlay |
| `src/TravelMap.jsx` | Interactive Leaflet map — geocoding, pins, clustering, route lines, Wikipedia info card, `onMappedStops` reporting |
| `src/DayItinerary.jsx` | Day-by-day timeline — day tabs, vertical timeline, dead-click prevention via `mappedStops` prop |
| `src/sanitize.js` | DOMPurify wrappers — sanitizes every AI/web string before it hits `dangerouslySetInnerHTML` or a Leaflet tooltip |
| `src/main.jsx`, `src/index.css`, `src/App.css` | Vite entry + base styles |

---

## 2. Running the UI

Start the backend first, then the frontend in a second terminal.

### Step 1 — Start the backend

```bash
# From repo root
python -m uvicorn src.api.main:app --reload
```

The backend starts on `http://localhost:8000`. Verify it is up before opening the frontend:

```bash
curl -s http://localhost:8000/healthz
# Expected: {"status":"ok"}
```

> **Note:** If the backend is not running, SSE connections fail silently and the UI will appear to hang on first chat submission.

### Step 2 — Start the frontend

```bash
cd marco-react
npm install       # first time only
npm run dev
```

Open **`http://localhost:5173`** in your browser.

> **Note — localhost, not 127.0.0.1:** The session cookie is `SameSite=Lax`. The backend defaults to `localhost:8000`; using `127.0.0.1` as the frontend origin makes the two origins cross-site and the cookie will not be sent. Always use `localhost` for both.

### Port pinning

`vite.config.js` sets `server.port = 5173` with `strictPort: true`. Vite will **fail loudly** rather than silently drift to port 5174 if 5173 is occupied. This matters because the backend CORS allow-list and the `SameSite=Lax` cookie are both tied to the `localhost:5173` origin — a silent port drift breaks both.

### Environment variables

Create `marco-react/.env.local` (git-ignored) to override defaults:

```env
# Backend URL — default matches the uvicorn command above
VITE_API_URL=http://localhost:8000

# Cloudflare Turnstile site key (optional; omit to disable captcha in local dev)
VITE_TURNSTILE_SITE_KEY=

# Comma-separated admin Google emails (enables the live-log overlay for those accounts)
VITE_ADMIN_EMAILS=you@example.com
```

> **Note:** All `VITE_*` variables are inlined at build time and are visible in the browser bundle. Do not put secrets here.

### Production build

```bash
cd marco-react
npm run build
```

Output goes to `marco-react/dist/`. A `vercel.json` is present for Vercel static deployment. For production, set `VITE_API_URL` to the deployed backend URL and configure the backend with:

```env
FRONTEND_ORIGIN=https://your-app.vercel.app
COOKIE_SAMESITE=none
COOKIE_SECURE=true
```

---

## 3. Live Data Streams

The backend is a LangGraph `StateGraph`; the UI never blocks — it **streams** everything.

### 3.1 Chat stream (graph progress) — SSE

`executeChat()` opens `GET /chat/stream/{session_id}?message=...` and reads the response body as a stream, parsing `data:` SSE frames:

```
ev.type === 'node'   → dispatchNode({type:'NODE', node})   // light up a status pill
ev.type === 'done'   → append assistant reply, dispatchNode({type:'DONE'}),
                        then re-fetch the canonical session state
ev.type === 'error'  → surface a graceful error bubble
```

Per-node events drive a **status-pill timeline** (`NODE_LABELS`): `extract_metadata → validator → master_orchestrator → cache_check → master_planner → critic → hitl_approval → cache_store → …`, each rendered active/done as the graph advances.

A `useReducer` (`nodeReducer`, actions `START | NODE | DONE | RESET | SET_HITL`) owns the active/completed node sets and the global `isLoading` flag, making streaming progress a single, predictable state machine.

### 3.2 Backend log stream — SSE

A second, always-on `EventSource` connects to `GET /logs/stream` and appends structured log lines (`{time, level, name, message}`) into a capped 500-line ring buffer, rendered in a toggleable full-screen **log overlay** with level-based coloring. This makes the agent pipeline observable from the browser during a demo.

### 3.3 Canonical state re-sync

After every `done` event, HITL action, or session switch, `fetchState(sid)` calls `GET /session/{sid}/state` and reconciles the authoritative graph state (`values` + `next`):

- Rebuilds the message list from `messages`.
- Reads `cache_status` / `cache_ttl` into the KPI strip.
- Reads `critic_results` / `critique_result` into the critic-score badge.
- Derives HITL pending from `next.length > 0` + `awaiting_hitl_decision` / `awaiting_user_clarification`.
- Pulls `planner_task_results`, `planner_structured_results`, `final_plan`, and `web_enrichment.coordinates` for the map and card modals.

Streaming gives instant feedback; the state re-sync guarantees the UI converges to exactly what the LangGraph checkpoint holds, including across page reloads.

---

## 4. The Interactive Map (`TravelMap.jsx`)

`TravelMap` renders the trip geographically and stays in two-way sync with the conversation and the day-by-day timeline.

### 4.1 Coordinates and geocoding

Coordinates are resolved in this priority order:

1. **Backend-supplied** `web_enrichment.coordinates` — used instantly, no network request.
2. **Client-side Nominatim geocoding** — OpenStreetMap search, serialized with a minimum 1 100 ms gap between requests to comply with Nominatim's usage policy.

The geocoding cache lives in `sessionStorage` under key `marco_geo_cache_v1` (JSON map of query string → `{lat, lng}`). Misses are stored in a module-level `Set` (`geoMissCache`) — in memory only, so failed lookups are retried fresh on page reload.

Geocoding runs in two phases:

- **Phase 1 — instant pins:** items with backend-supplied coordinates are added to the `stops` array immediately.
- **Phase 2 — serial geocoding:** remaining items are geocoded one at a time through Nominatim, each qualifying the query with the destination city name. Pins appear incrementally as each call resolves. A progress bar (`Finding locations… N%`) is shown while Phase 2 is running.

Each Nominatim query optionally includes a ±0.75° viewbox centered on the known city coordinates, which prevents wrong-city matches for common place names (e.g. "Central Park" resolving to the wrong continent).

### 4.2 Stop identity and deduplication

Each stop is assigned a **stopId** deterministically on the frontend:

- **Itinerary stops** → `d<dayNum>_i<itemIdx>` (e.g. `d2_i3`), generated by `makeStopId(dayNum, idx)`. Unique per day-slot, not per place name — a restaurant that recurs on two different days gets two separate stopIds and two pins.
- **Overview-only stops** (flat hotel/activity lists) → `hotel_<i>` / `act_<i>`, deduped by `name|lat4|lng4` to avoid clutter.

> **Note — dedup key:** `addStop()` checks whether `stopId.startsWith('d')` to choose the right dedup strategy. Itinerary stops compare by stopId; overview stops compare by name+location. Using stopId for itinerary stops is critical — name-based dedup would silently drop pins for places that recur across days.

**When flat lists are skipped:** if `itinerary` is non-empty, the flat `hotels` and `activities` props are not added to the map at all. The itinerary is the source of truth; the flat lists would duplicate every stop.

### 4.3 Pins, clustering, and route

Four typed pin colors map to stop categories:

| Category | Color | Types |
|---|---|---|
| Transit / destination | Teal `#0d6e87` | `flight`, `destination`, `airport` |
| Accommodation | Amber `#a9712f` | `hotel`, `checkin`, `checkout` |
| Explore | Green `#2c7a55` | `activity`, `event`, `free` |
| Food | Red `#b04a30` | `meal` |

Additional map behaviors:

- **Clustering:** `leaflet.markercluster` collapses dense pins. Both Leaflet and the markercluster plugin are dynamically imported (`import('leaflet')`) inside effects to keep them out of the initial bundle until a plan exists.
- **Route polylines:** a dashed polyline connects stops in the day view; a lighter polyline spans all days in overview. Point-to-point transit legs from Task 2.5 are a separate clickable layer with travel time and Google Maps directions links.
- **Tile swap:** basemap swaps between Carto Voyager (light) and `dark_all` (dark) when the app theme changes.
- **Fit-bounds:** `fitBounds` frames all visible pins on first render and on panel/day navigation, but respects a `userPannedRef` guard so a user's manual pan is never overridden by an incremental geocoding update.

### 4.4 Pan-to-selected (post-geocoding fix)

When `selectedStop` changes, the map pans to that stop's coordinates. However, if the user clicked a timeline row before that stop finished geocoding, no coordinates existed yet and the pan was a no-op.

**Fix:** after every geocoding batch (`setStops([...result])`), the marker-render effect checks `selectedStop` against the newly available stops and pans if a match is found. A pending selection is honored as soon as its geocoding completes, never silently dropped.

### 4.5 Wikipedia info card

Clicking a pin or a timeline row opens a **Wikipedia info card** — a floating overlay that gives a brief contextual description of the selected stop.

**UX flow:**

1. User clicks a pin or a clickable timeline row.
2. The info card appears in the top-right corner of the map immediately, showing the stop name and a "Loading description…" placeholder.
3. `fetchSummary(stop.name, destinationCity)` fires a Wikipedia search in the background.
4. On resolution, the card renders the Wikipedia extract (up to 320 characters, truncated with "…") and a **"Read more ↗"** link to the full Wikipedia article.
5. If no article is found, the card shows "No description available for this spot."
6. Clicking the ✕ close button clears `selectedStop` and dismisses the card.

**`fetchSummary` internals:**

`cleanForSearch(title)` normalizes the plan title before querying:

- Strips parentheticals (`(...)`).
- Removes compound name tails (` & ...` suffix).
- Drops trailing words that are not part of a real place name: `"day trip"`, `"walk"`, `"tour"`, `"entry"`, `"masterclass"`, `"experience"`.

The cleaned base is joined with the city name (e.g. `"Tsukiji Outer Market Tokyo"`) and sent to the **MediaWiki search generator API** (`action=query&generator=search&gsrlimit=1&prop=extracts&exintro=1&explaintext=1&exchars=420`). The search generator is fuzzy — slightly non-canonical names still resolve to the right article.

**Caching:** results (hits and misses alike) are stored in `sessionStorage` under key `marco_wiki_cache_v1`, keyed by `"<cleanedBase>|<city>"` (lowercased). There is no TTL — the cache persists for the browser tab's lifetime and is cleared when the tab closes. A re-selection of the same stop returns instantly from cache with no Wikipedia request.

A 6-second `AbortController` timeout cancels stalled requests. The React effect is keyed on `[selectedStop, stops]` and sets a `cancelled` flag on cleanup, so responses from slow or out-of-order fetches are silently discarded.

### 4.6 `onMappedStops` — reporting geocoding results upstream

After every geocoding update, `TravelMap` reports which stops actually got a pin:

```js
useEffect(() => {
  if (onMappedStops) onMappedStops(stops.map(s => s.stopId));
}, [stops, onMappedStops]);
```

`App.jsx` stores this in `mappedStops` state and passes it down to `DayItinerary` via the `mappedStops` prop. The report is incremental — `DayItinerary` re-evaluates row clickability each time a new batch of stops resolves.

### 4.7 Two-way sync with the timeline

| Signal | Direction | Effect |
|---|---|---|
| `selectedStop` (stopId) | App → Map | Active pin (enlarged, glowing), pan to pin, popup open, Wikipedia info card shown |
| `hoverStop` (stopId) | App → Map | Pin restyled (active appearance), no pan, no info card |
| `panel` / `activeDay` | App → Map | `fitBounds` to visible stops; tour playback stopped; `userPannedRef` reset |
| `onSelectStop(stopId)` | Map → App | Sets `selectedStop` state; DayItinerary highlights matching row |
| `onHoverStop(stopId)` | Map → App | Sets `hoverStop` state; DayItinerary highlights matching row |
| `onMappedStops(ids[])` | Map → App | Sets `mappedStops`; DayItinerary gates row clickability |

---

## 5. The Day-by-Day Timeline (`DayItinerary.jsx`)

`DayItinerary` renders the structured daily schedule from `final_plan.itinerary` as an interactive vertical timeline synced to the map.

### 5.1 Dead-click prevention (`mappedStops` prop)

**Before this feature:** clicking a timeline row for a stop that failed geocoding would call `onSelectStop` but the map had no matching pin, so nothing happened — a silent dead click.

**After:** `DayItinerary` accepts `mappedStops` (string array of stopIds) from `App.jsx`. Row clickability is gated on:

```js
const clickable = meta.isPlace && (mappedSet === null || mappedSet.has(stopId));
```

| `mappedStops` state | Row behavior |
|---|---|
| `null` (not yet reported) | **Optimistic** — all place rows are clickable. Avoids a jarring state where the whole timeline is grey while the map loads. |
| Reported, stopId present | Row is fully clickable — pointer cursor, hover highlight, `onSelectStop` fires, `"· map"` badge shown. |
| Reported, stopId absent | Row is **inert** — default cursor, no hover handler, no `onSelectStop` call, no `"· map"` badge. The row content is still fully visible. |

The `"· map"` badge next to a stop's title is only rendered for clickable rows, so the visual affordance exactly matches the functional affordance.

### 5.2 Timeline slot structure

The backend's `itinerary.py` emits a packed daily schedule. A representative day:

| Time | Type | Content |
|---|---|---|
| 08:00 | `meal` | Breakfast |
| 09:00 | `activity` | Morning attraction 1 |
| 11:00 | `activity` | Morning attraction 2 |
| 13:00 | `meal` | Lunch |
| 14:30 | `activity` | Afternoon attraction 1 |
| 16:30 | `activity` | Afternoon attraction 2 |
| 19:00 | `meal` | Dinner |
| 21:00 | `event` | Evening event (show, night market, etc.) |

Hotel `checkin` is anchored to Day 1 morning; `checkout` to the final afternoon. `flight` items receive a distinct tinted background. Transit hints (`item.transit`) are shown in the type's accent color below the detail line.

### 5.3 Date-aware day tabs

When `App.jsx` supplies a `startMs` prop (Unix timestamp of the trip start date), day tabs include the calendar date:

```
Day 1 · Jun 24    Day 2 · Jun 25    …
```

Without `startMs`, tabs fall back to `Day 1`, `Day 2`, etc.

### 5.4 Play day tour

The "▷ Play day tour" button triggers a programmatic fly-through of the current day's stops via `tourControlRef`. The map flies to each pin sequentially (1 150 ms per stop), opens its popup, and fires `onSelectStop`. The button label switches to "■ Stop tour" while playing.

---

## 6. State Management

All app state lives in `App.jsx` via React hooks — no external store.

- **`useReducer`** — streaming node machine (Section 3.1 status pills).
- **`useState`** — sessions, messages, HITL flags (`hitlPending`, `graphPaused`, `showUpdateInput`), live `agentState` snapshot, theme/animation toggles, active card modal, panel mode (`split | left | right`), new-plan form fields, date-range picker state (`draftStart`, `draftEnd`, `calY`, `calM`), and `mappedStops` forwarded from `TravelMap`.
- **`useRef`** — SSE `AbortController`, log `EventSource`, `tourControlRef` (map tour API), DOM scroll anchors, outside-click handlers.
- **`useMemo` + `React.memo`** — `MemoizedMessage` prevents re-running the markdown renderer for unchanged messages during high-frequency streaming.
- **`localStorage`** — session list, per-session display names, active session; namespaced by Google `sub`. Guests get an ephemeral session with no persistence.
- **`sessionStorage`** — geocoding cache (`marco_geo_cache_v1`) and Wikipedia cache (`marco_wiki_cache_v1`); survive navigation within the tab, cleared on tab close.

### HITL on the web

The plan-review card maps UI actions to the backend's decision vocabulary:

- `approve → "approved"`
- `reject → "edit"`
- `cancel → "cancelled"`

Each action posts to `POST /session/{id}/resume`. The backend resumes the paused LangGraph run via a `Command`/`GraphInterrupt` against the same checkpoint — identical to the CLI's `[A]/[E]/[C]` prompt. A cache-hit awaiting approval is a distinct path resolved locally and recorded in `localStorage`.

### Authentication & cookie wiring

Every visitor — Google or guest — is authenticated by a signed HTTP-only session cookie issued by the backend.

1. Splash screen: "Sign in with Google" passes the raw Google credential; "Continue as Guest" sets `guest: true`.
2. `onEnter` is `async`: it awaits `POST /auth/session` (`credentials: 'include'`) to establish the cookie **before** setting `activeSession`, so no session-scoped fetch or SSE fires unauthenticated.
3. Every backend call sends the cookie: `credentials: 'include'` on `fetch`, `withCredentials: true` on the log `EventSource`.

> **Note:** Because the cookie is `HttpOnly`, JS never sees it (XSS cannot steal the session). The backend enforces claim-on-first-use ownership — a request for another user's `session_id` returns 403.

---

## 7. Backend Endpoints Consumed

Every call sends credentials (`credentials: 'include'` / `withCredentials: true`). Session-scoped routes are owner-checked (403 on mismatch).

| Method · Path | Used for |
|---|---|
| `POST /auth/session` | Exchange Google credential or `guest:true` → signed HTTP-only cookie (called first, on entry) |
| `GET /chat/stream/{session_id}?message=` | SSE — stream graph node events + final reply (rate-limited, captcha-gated, owner-checked) |
| `GET /logs/stream` | SSE — live backend log feed (admin-only; gated by `VITE_ADMIN_EMAILS`) |
| `GET /session/{id}/state` | Canonical graph state re-sync (owner-checked) |
| `POST /session/{id}/resume` | HITL approve / edit / cancel (LangGraph `Command`, owner-checked) |
| `GET /sessions` | Session list (own sessions only) |
| `DELETE /session/{id}` · `DELETE /sessions` | Delete one or all sessions (owner-checked) |
| `PATCH /session/{id}` | Rename session (owner-checked) |

> **Security note:** The backend applies its full Zero-Trust pipeline and `output_sanitizer` before content reaches this UI (see [SECURITY.md](../SECURITY.md) §10). As a client backstop, **DOMPurify** (`src/sanitize.js`) sanitizes every AI/web string before it hits `dangerouslySetInnerHTML` or a Leaflet tooltip. Booking and routing links are plain `https` deep links from deterministic builders — never constructed from raw AI output.

---

## 8. Geocoding & Map Data Flow

This section traces the complete pipeline from a backend itinerary stop through to a clickable, Wikipedia-described map pin.

### 8.1 Stop identity assignment

`services/itinerary.py` (`build_itinerary`) emits `final_plan.itinerary` — an array of day objects each with an `items` array. Items do not carry a stopId; that is assigned on the frontend by position:

```js
function makeStopId(dayNum, idx) { return `d${String(dayNum)}_i${idx}`; }
```

Both `TravelMap.jsx` and `DayItinerary.jsx` use the **same** `makeStopId` function. This guarantees that the same itinerary item produces the same stopId in both components, so cross-component selection works by comparing stopIds rather than fragile place-name strings.

### 8.2 Geocoding pipeline (TravelMap)

When `itinerary`, `hotels`, `activities`, or `coords` props change:

1. **Source selection:** if `final_plan.itinerary` is non-empty, only itinerary items are geocoded. The flat hotel/activity lists are skipped entirely to avoid duplicating every stop.
2. **Phase 1:** items with backend-supplied coordinates are added to `stops` immediately.
3. **Phase 2:** remaining items are geocoded one at a time. Each call checks `sessionStorage['marco_geo_cache_v1']` first; a hit returns immediately, a miss is written back after the Nominatim response. Each resolved stop calls `setStops([...result])`, so pins appear incrementally.
4. **Rate limiting:** module-level `lastGeoRequestTime` enforces a minimum 1 100 ms gap between Nominatim requests.
5. **Deduplication:** `addStop()` uses stopId as the key for itinerary stops and `name|lat4|lng4` for overview stops.
6. **Unmapped stops:** items that Nominatim cannot resolve are added to `unmappedStops`, displayed in the legend footnote as `"N stops couldn't be located"`.

### 8.3 `onMappedStops` propagation

```
TravelMap: setStops([...result])
  └─ useEffect([stops, onMappedStops])
       └─ onMappedStops(stops.map(s => s.stopId))   // called on every geocoding update
            └─ App.jsx: setMappedStops(ids)
                 └─ <DayItinerary mappedStops={ids} />
                      └─ row clickable iff stopId in new Set(ids)
```

The report is incremental — each time a new batch of stops resolves, `DayItinerary` immediately re-evaluates row clickability with the updated set.

### 8.4 Pin rendering and selection

`renderMarkers()` redraws all markers whenever `stops`, `panel`, `activeDay`, `isDark`, `hoverStop`, or `selectedStop` changes. After redraw, if `selectedStop` matches a newly geocoded stop, the map pans to it — this is the post-geocoding pan fix (Section 4.4).

### 8.5 Wikipedia fetch lifecycle

```
selectedStop changes (non-null)
  └─ setInfo({ ..., loading: true })          → card appears with placeholder
  └─ fetchSummary(stop.name, city)
       ├─ cleanForSearch(title)               → normalize query
       ├─ check sessionStorage['marco_wiki_cache_v1']
       │    └─ cache hit → return instantly, no network request
       └─ MediaWiki search API (6s timeout)
            ├─ success → cache result, setInfo({ desc, wikiTitle, loading: false })
            └─ miss/error → cache null, setInfo({ desc: '', loading: false })

selectedStop cleared (null or new value)
  └─ cancelled = true → discard any in-flight response
  └─ setInfo(null) → card dismissed
```

### 8.6 DayItinerary clickability gate

```
mappedStops = null (geocoding in progress)
  → mappedSet = null
  → all place rows clickable (optimistic)

mappedStops = ["d1_i0", "d1_i1", "d2_i3", ...]
  → mappedSet = new Set([...])
  → row with stopId "d1_i0" → clickable (pin exists)
  → row with stopId "d1_i2" → inert (geocoding failed, no pin)

user clicks a clickable row
  → onSelectStop("d1_i0")
  → App.jsx: setSelectedStop("d1_i0")
  → TravelMap: renderMarkers activates pin, pans to it
  → TravelMap: fetchSummary fires, info card appears
```

### 8.7 End-to-end summary

```
backend itinerary.py
  └─ final_plan.itinerary (items without stopId)
       └─ TravelMap: makeStopId(day, idx)         → "d2_i3"
            ├─ Phase 1: backend coords             → instant pin
            ├─ Phase 2: Nominatim + cache          → incremental pins
            ├─ onMappedStops(["d1_i0", ...])
            │    └─ App.jsx setMappedStops
            │         └─ DayItinerary: row gates
            └─ selectedStop set by click (pin or row)
                 ├─ renderMarkers: active pin + pan
                 └─ fetchSummary: wiki cache → info card
```
