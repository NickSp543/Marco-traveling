# Marco React — Frontend SPA

Browser frontend for the **Marco AI Travel Planner**. React 19 + Vite 8, talks to the FastAPI backend over REST and Server-Sent Events.

> **Before you start:** the backend must be running on `http://localhost:8000` (session cookie requires a matching origin — use `localhost`, not `127.0.0.1`).

```bash
npm install
npm run dev      # → http://localhost:5173
npm run build    # production bundle → dist/
```

`npm run preview` serves the production build locally. `npm run lint` runs ESLint.

---

## What it does

- **Interactive map** — Leaflet + marker-cluster; click any pin to fetch a Wikipedia info card on demand.
- **Day timeline** — attractions grouped by day; clicking a row pans the map, switching days reframes the viewport. Sync is two-way.
- **SSE streaming** — live graph-node progress pills while the backend plans. Admin accounts also see a real-time backend log overlay.
- **Auth** — Google One Tap login; session managed via an `HttpOnly` cookie set by the backend.
- **Security** — all AI and web content is passed through DOMPurify before DOM injection.

---

## Key dependencies

| Package | Version | Role |
|---|---|---|
| `react` / `react-dom` | 19 | UI framework |
| `vite` | 8 | Dev server and bundler |
| `leaflet` | 1.9 | Interactive map |
| `leaflet.markercluster` | 1.5 | Pin clustering |
| `@react-oauth/google` | 0.13 | Google OAuth login |
| `@marsidev/react-turnstile` | 1.5 | Cloudflare Turnstile CAPTCHA |
| `dompurify` | 3 | XSS sanitization |

No UI framework at runtime — all styling is inline style tokens. (`tailwindcss` is a build-only PostCSS tool; it ships no runtime.)

---

## Source layout

| File | Role |
|---|---|
| `src/main.jsx` | React root |
| `src/App.jsx` | All state (chat, plan, auth, SSE); wizard / chat / plan routing |
| `src/TravelMap.jsx` | Leaflet map, Wikipedia cards, day-viewport sync |
| `src/DayItinerary.jsx` | Day-by-day timeline panel |
| `src/sanitize.js` | DOMPurify wrapper |

---

## Environment variables

Place overrides in `marco-react/.env.local`. All `VITE_*` vars are inlined at build time — do not put secrets here.

| Variable | Default | Enables |
|---|---|---|
| `VITE_API_URL` | `http://localhost:8000` | Backend base URL |
| `VITE_TURNSTILE_SITE_KEY` | _(empty)_ | Cloudflare CAPTCHA (skipped when unset) |
| `VITE_GOOGLE_CLIENT_ID` | _(empty)_ | Google OAuth login (skipped when unset) |
| `VITE_ADMIN_EMAILS` | _(empty)_ | Comma-separated emails that see the live log overlay |

---

## Port note

Vite is pinned to **5173** with `strictPort: true` — if the port is taken the server fails loudly instead of silently drifting to 5174 (which breaks CORS and the session cookie).

---

## See also

- [`README_UI.md`](./README_UI.md) — detailed UI architecture and component interactions
- [`../README.md`](../README.md) — backend setup and project overview
- [`../SECURITY.md`](../SECURITY.md) — security model and threat mitigations
