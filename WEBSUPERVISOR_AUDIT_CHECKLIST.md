# `WebSupervisor.dispatch()` — Manual Security Audit Checklist

> **Why this file exists.** The Tier 2 web agents are now **deterministic direct-call** agents with no in-loop `secure_tool` wrapping (see invariant #26 in [.claude/context/security.md](.claude/context/security.md); invariant numbering map in [SECURITY.md](SECURITY.md#invariant-map--where-each-numbered-invariant-lives)). That means the **entire** indirect-injection / egress / output-quarantine defence for the planning path lives inside `WebSupervisor.dispatch()` — `src/agents/web_supervisor.py`. Static graph analysis (graphify) cannot prove this perimeter is intact, because the tool→state dataflow runs through plain dict returns the AST tracer can't follow. **This perimeter must therefore be reviewed by hand on every change.**
>
> **Run this checklist before merging any PR that touches** `web_supervisor.py`, `db_supervisor.py`, `cyber_agent.py`, `_secure_tools.py`, any `sub_agents/web_agents/*.py`, or `planner.py`'s dispatch call site.

---

## How to scope the review fast

```bash
graphify path "WebSupervisor" "CyberAgent"        # confirm WebSupervisor still owns the CyberAgent
graphify path "DBSupervisor" "CyberAgent"          # MUST be test-only / inferred — DBSupervisor owns none
graphify explain "secure_tool"                      # confirm only researcher.py imports it
git diff --stat origin/main -- src/agents/web_supervisor.py src/agents/cyber_agent.py
git diff --stat origin/main -- src/agents/sub_agents/experience_agent.py src/tools/web_api_tools.py src/services/itinerary.py
```

---

## A. Step ordering & ownership (invariants #4, #22, #28)

- [ ] The six steps run in the documented order: **1** Lakera → **2** regex sanitize → **3** dual dispatch → **4** Safe Browsing → **5** Presidio → **6** scrub/quarantine (→ **6b** optional semantic). No step reordered or removed.
- [ ] `WebSupervisor` is the **only** owner of `CyberAgent` on the planning path. The planner does **not** call `CyberAgent` directly.
- [ ] `DBSupervisor` still owns **no** `CyberAgent` and is invoked **only** from `WebSupervisor.dispatch()` (never directly from the planner). It receives the **Step-2-vetted** `TripContext`, never raw input.
- [ ] Steps 1–2 (outbound) run **before** dispatch; Steps 4–6 (inbound) run **after** both tiers complete.

## B. Outbound vetting (Steps 1–2, invariants #3, #29)

- [ ] Every free-text `_OUTBOUND_CONTEXT_FIELDS` value is scanned (Lakera + regex), including any field **added by enrichment** (no cached hash ⇒ it IS scanned).
- [ ] The field-hash vetting cache uses `_field_hash` (sha256), **not** salted `hash()` — survives a HITL process restart.
- [ ] A Lakera/regex hit hard-blocks dispatch and returns `{"security_alert": …}` — it does not silently continue.
- [ ] Lakera absence/timeout falls back to compiled regex (never stalls — invariant #6).

## C. Dispatch fan-out (Step 3, invariants #3, #31)

- [ ] Both branches run under `asyncio.gather(..., return_exceptions=True)` — a failing **agent** does not block others; a failing **tier** does not block the other tier.
- [ ] No sub-agent mutates shared `AgentState`; each returns its own `PlannerToolResults`, merged by the supervisor afterward.
- [ ] `allowed_tasks` (replan) is forwarded to **both** tiers; each registry filter (`get_db_agents_for_tasks` / `get_web_agents_for_tasks`) selects independently.
- [ ] The consumption circuit breaker (`consumption_budget_exceeded`) is checked; on trip, dispatch returns `existing_results` **unchanged** and signals via `circuit_breaker_tripped` — **no** synthetic key injected into `planner_task_results`.

## D. Tier 2 = deterministic direct-call (invariant #26 — the change this checklist guards)

- [ ] No Tier 2 web agent imports `secure_tool` or `create_react_agent`. (`grep -rn "secure_tool\|create_react_agent" src/agents/sub_agents/web_agents/` should return only docstring/comment mentions.)
- [ ] Every Tier 2 tool call uses **args computed from `TripContext`** — never an argument string derived from a previous tool's untrusted output. *If a PR introduces LLM-chosen tool args in a Tier 2 agent, it MUST either stay deterministic or be converted to a `secure_tool`-wrapped ReAct agent — do not ship LLM-chosen args without `secure_tool`.*
- [ ] `secure_tool` remains wired in `researcher.py` (`_SECURE_TOOLS = [secure_tool(t) for t in ALL_TOOLS]`) — the in-loop ring for the one remaining ReAct loop is unchanged.

## E. Inbound scrub & quarantine (Steps 4–6, invariants #7, #8, #28)

- [ ] **Every** key in the merged results dict (both tiers + `existing_results`) is iterated by Step 6 — no key bypasses scrubbing. Verify the loop covers newly added result keys (incl. the free-form `*_web_research` strings tracked in `_WEB_AGENT_EXTRA_KEYS`).
- [ ] Step 6 uses `scrub_inbound_text` → `Tuple[str, bool]`; a high-severity hit **drops the whole value** (substitutes `_INBOUND_BLOCK_NOTICE`) — it does not merely redact-in-place. (`outputs_quarantined++`.)
- [ ] Step 4 Safe Browsing honours `SECURITY_STRICT_MODE` (fail-closed) vs default (fail-open).
- [ ] Step 5 Presidio runs via `asyncio.to_thread`, credentials-only, passthrough when spaCy model absent (never crashes).
- [ ] Step 6b semantic scan stays gated by `inbound_semantic_scan` (default off) and uses embeddings only (no LLM — invariant #6/#27).

## F. No-LLM / availability guarantee (invariants #6, #27)

- [ ] No new LLM call or unbounded network call was added to `CyberAgent` or any inline guard. All inline guards remain pure regex / arithmetic; external security APIs stay optional with fail-safe fallbacks.

## G. Tests & graph refresh

- [ ] `pytest tests/test_web_supervisor.py tests/test_injection_red_team.py tests/test_sub_agents_parallel.py -v` passes.
- [ ] `graphify update .` run and any topology drift reconciled back into [GRAPHS.md](GRAPHS.md) / [SubG.md](SubG.md).

---

## H. ExperienceAgent Live-Data Path (feat/dynamic-attractions-rich-itineraries)

- [ ] SerpAPI results enter `ExperienceAgent.run()` via `_activities_live_or_db` / `_restaurants_live_or_db` / `_events_live_or_db`, are stored in `PlannerToolResults.raw_results`, and reach WebSupervisor Steps 4–6 through the normal merged-results path — **no bypass of the inbound scrub**.
- [ ] The disk cache at `~/.cache/travel-agent/` is **not** a trust boundary: cached content is passed through `PlannerToolResults` and re-scrubbed by Steps 4–6 on every use, not trusted as pre-vetted.
- [ ] `fetch_live_attractions_sync`, `fetch_live_restaurants_sync`, and `fetch_live_events_sync` each return `[]` on API key absence, placeholder key (`startswith("your_")`), non-200 HTTP status, or any exception — no stub data injected, no exception propagated to the caller.
- [ ] Venue-tagged event names (`"<Title> at <Venue>"`) are constructed by Marco's own code in `web_api_tools.py` (`fetch_live_events_sync`) — the format string is controlled by Marco, not reproduced verbatim from SerpAPI, reducing the injection surface to the `title` and `venue.name` fields only.
- [ ] `SERPAPI_KEY` validation occurs before any network call: `_serpapi_get()` checks `not api_key or api_key.startswith("your_")` and returns `None` immediately — no external request is made with an unconfigured key.
- [ ] `fetch_live_*_sync` are synchronous functions called only via `asyncio.to_thread(...)` inside `ExperienceAgent.run()` — no new `async def` boundary is introduced, and no `asyncio.run()` nesting occurs.

---

## I. Itinerary Builder — Venue Extraction & Event Filtering

- [ ] `_event_place(name)` extracts the venue by regex (`r"\s+at\s+(.+)$"`) and returns the matched text — it only moves a substring of the event name, it does not evaluate or execute it.
- [ ] The `venued_events` filter (`[e for e in events if _event_place(e) != e]`) ensures **only** events with an extractable venue reach the timeline; events whose name carries no " at <Venue>" suffix are excluded from scheduling (they remain in the plan's Live Events section).
- [ ] `_interleave(acts, evts, gap=3)` is pure Python — no network calls, no LLM calls, and no access to `AgentState`; it cannot be influenced by injected content beyond the already-scrubbed event and activity name strings it receives.

---

## Appendix — graphify analysis noise (read before trusting god-node / coupling metrics)

graphify exposes **no native denylist / ignore-node config** (verified against the CLI — there is no settings file for node exclusions). When reviewing `graphify-out/GRAPH_REPORT.md`, **manually discount these cross-cutting infrastructure nodes** — they inflate degree/betweenness without representing architectural coupling:

| Node | Why it's noise |
|---|---|
| `get_logger()` / `Logger` | Logging factory imported almost everywhere. Ranked #3 by degree (45 edges) with the **highest** betweenness (0.363) purely because every module logs. Not a design hotspot. |
| `get_model()` | LLM factory — same cross-cutting pattern. |
| `AgentState` (god node) | Legitimately central shared state — **review hotspot, not noise**, but ~27 of its edges are INFERRED; verify before acting on them. |
| `CyberAgent` (god node, 87 edges) | Legitimately central by security design (it deliberately sits on every sensitive path). ~31 edges INFERRED — treat those as hypotheses. |

> If graphify later adds a node-exclusion config, encode `get_logger`/`Logger`/`get_model` there and delete this appendix.
