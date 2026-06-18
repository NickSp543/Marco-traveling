graph TD
    classDef plannerNode    fill:#F0F4F8,stroke:#4A6B82,stroke-width:2px,font-weight:bold
    classDef supervisorNode fill:#FCE4EC,stroke:#E91E63,stroke-width:2px,font-weight:bold
    classDef dbsNode        fill:#F3E5F5,stroke:#9C27B0,stroke-width:2px,font-weight:bold
    classDef secStep        fill:#FCEAEA,stroke:#E91E63,stroke-width:1px,stroke-dasharray:4
    classDef blockNode      fill:#FFCDD2,stroke:#B71C1C,stroke-width:2px
    classDef tier1Node      fill:#E8F5E9,stroke:#4CAF50,stroke-width:2px
    classDef tier2Node      fill:#E3F2FD,stroke:#1E88E5,stroke-width:2px
    classDef mergeNode      fill:#FFF9C4,stroke:#F9A825,stroke-width:2px

    MP_IN(["master_planner\ntriggers WebSupervisor dispatch"]):::plannerNode
    WS["WebSupervisor\nsecurity-aware coordinator · owns CyberAgent"]:::supervisorNode

    STEP1["Step 1 — Outbound: Lakera Guard v2\nasync injection check per TripContext field\n(destination_city · destination_country\n origin_country · origin_airport)\nHard-blocks dispatch if any field is flagged\nFallback: compiled regex when LAKERA_API_KEY absent"]:::secStep

    BLOCK(["BLOCKED\nsecurity_alert returned\ndispatch aborted"]):::blockNode

    STEP2["Step 2 — Outbound: Regex sanitization\nalways runs — strips residual injection phrases\nproduces sanitized TripContext copy via model_copy()"]:::secStep

    DBS["DBSupervisor\nTier 1 parallel dispatcher · nested asyncio.gather\nno CyberAgent — receives vetted TripContext from Step 2\noperates inside this Zero-Trust perimeter"]:::dbsNode

    WD["_dispatch_web_agents()\nTier 2 parallel dispatcher · nested asyncio.gather\nrecord_outcome per agent via CyberAgent ref"]:::dbsNode

    subgraph TIER1 ["Tier 1 · DB-backed Agents  (asyncio.gather — via DBSupervisor)"]
        T_AGT["TransportAgent\nfetch_flights · check_visa"]:::tier1Node
        S_AGT["StayAgent\nfetch_hotels"]:::tier1Node
        E_AGT["ExperienceAgent\nfetch_activities · fetch_restaurants\nfetch_weather · events_finder\nlocal_transport_guide · airport_transfer_info"]:::tier1Node
    end

    subgraph TIER2 ["Tier 2 · Hierarchical Web Agents  (asyncio.gather · deterministic direct-call · no LLM/ReAct loop)"]
        TW_AGT["TransportWebAgent\ngeocode_location · transport_live_research\nOpenCage geocoding · Tavily transport search\ndirect async calls — no LLM loop"]:::tier2Node
        SW_AGT["StayWebAgent\nstay_live_research\nTavily reviews search\ndirect async calls — no LLM loop"]:::tier2Node
        EW_AGT["ExperienceWebAgent\nfetch_live_events · fetch_breweries\nexperience_web_research\nTicketmaster API · Open Brewery DB\ndirect async calls — no LLM loop"]:::tier2Node
        MW_AGT["ManagerWebAgent\nlive_currency_conversion · fetch_country_metadata\nweb_research_tavily\ndirect async calls — no LLM loop"]:::tier2Node
    end

    MERGE["Merge raw_results\ncombined Dict[str, str] from both tiers + existing_results\n(failed agents do not block others; failing tier does not block the other)"]:::mergeNode

    STEP4["Step 4 — Inbound: Google Safe Browsing v4\nURL scan — malicious links → [BLOCKED MALICIOUS URL]\nfail-open by default · fail-CLOSED under SECURITY_STRICT_MODE"]:::secStep

    STEP5["Step 5 — Inbound: Microsoft Presidio PII redaction\nfully LOCAL · asyncio.to_thread · no API key required\ncredentials only: CREDIT_CARD · EMAIL · PHONE · IBAN · CRYPTO\n(NER names excluded) · passthrough if model absent"]:::secStep

    STEP6["Step 6 — Inbound: Regex scan (scrub_inbound_text)\ncode: script · eval · DROP TABLE → [redacted]\nNL injection: 'ignore previous instructions' → [redacted]"]:::secStep

    STEP6B["Step 6b — Optional semantic scan\nsettings.inbound_semantic_scan (default off)\nfree-form *_web_research vs vector_guard corpus"]:::secStep

    MP_OUT(["Return Dict[str, str]\nto master_planner"]):::plannerNode

    MP_IN --> WS --> STEP1
    STEP1 -- "injection flagged" --> BLOCK
    STEP1 -- "clear" --> STEP2
    STEP2 -- "Step 3: asyncio.gather" --> DBS & WD
    DBS --> TIER1
    WD --> TIER2
    TIER1 & TIER2 -- "new results" --> MERGE
    MERGE --> STEP4 --> STEP5 --> STEP6 --> STEP6B --> MP_OUT

> **Tier 2 security is perimeter-based.** The four Tier 2 web agents are **deterministic direct-call** agents — their tool args derive from `TripContext`, not from an LLM reading untrusted text — so there is no in-loop covert channel and no `secure_tool` wrapping on this path. Their entire injection defence is the `WebSupervisor` 6-step Zero-Trust pipeline shown above (Steps 1-2 vet inputs; Steps 4-6 scrub/quarantine the merged output). The in-loop `secure_tool` / `<<UNTRUSTED_DATA>>` / canary controls apply **only** to the `researcher` (the one remaining LLM ReAct loop) — see the next sub-graph.

---

## Researcher Sub-Graph — Parallel Execution Flow (Epic 1, Task 1.1 + Step 2)

*The `researcher` answers factual travel lookups on the NON-planning path. It holds its **own isolated `CyberAgent`** (outside the `WebSupervisor` boundary, invariant #5). Epic 1 wrapped every researcher tool with `secure_tool` and converted the sequential ReAct loop into a **bounded loop with per-wave parallel tool fan-out** (`asyncio.gather`), collapsing N serial tool round-trips into one concurrent burst per wave.*

```mermaid
graph TD
    classDef node      fill:#E3F2FD,stroke:#1E88E5,stroke-width:2px
    classDef secStep   fill:#FCEAEA,stroke:#E91E63,stroke-width:1px,stroke-dasharray:4
    classDef blockNode fill:#FFCDD2,stroke:#B71C1C,stroke-width:2px
    classDef gather    fill:#FFF9C4,stroke:#F9A825,stroke-width:2px

    IN(["researcher_node (sync LangGraph node)\nrun_researcher(state)"]):::node
    BRIDGE["_run_async_safely\nThreadPoolExecutor(1) + asyncio.run\nclean event loop in async hosts (invariant #13-style)"]:::node

    INJ{"_cyber.check_prompt_injection(user_msg)\n(Lakera v2 / regex fallback)"}:::secStep
    BLOCK(["BLOCKED — prompt injection\nreturn safe refusal"]):::blockNode

    CORE["_aresearch (async core)\nmodel.bind_tools(_SECURE_TOOLS)\nsystem += UNTRUSTED_DATA_GUARD + parallel directive + canary"]:::node

    WAVE{"reasoning wave < _MAX_RESEARCH_WAVES?\nmodel.ainvoke(conversation)"}:::node
    TOOLS{"response.tool_calls?"}:::node

    GATHER["asyncio.gather over ALL tool_calls in this wave\n— executed CONCURRENTLY —"]:::gather
    T1["secure_tool(tool_a).ainvoke\narg cap + egress allow-list + output scrub"]:::secStep
    T2["secure_tool(tool_b).ainvoke"]:::secStep
    T3["secure_tool(tool_c).ainvoke"]:::secStep
    APPEND["append ToolMessages → loop to next wave\n(dedupe identical (name,args) → loop guard)"]:::node

    CANARY{"_canary leaked in final answer?"}:::secStep
    LEAK(["DROP output → safe fallback\nSCORECARD: prompt_leaks_prevented++"]):::blockNode
    OUTSEC["_secure_response_async\nawait redact PII (Presidio) + block malicious URLs"]:::secStep
    OUT(["AIMessage → END"]):::node

    IN --> BRIDGE --> INJ
    INJ -- "flagged" --> BLOCK
    INJ -- "clean" --> CORE --> WAVE
    WAVE -- "yes" --> TOOLS
    TOOLS -- "tool calls" --> GATHER
    GATHER --> T1 & T2 & T3
    T1 & T2 & T3 --> APPEND --> WAVE
    TOOLS -- "final answer" --> CANARY
    CANARY -- "yes" --> LEAK
    CANARY -- "no" --> OUTSEC --> OUT
    WAVE -- "budget reached" --> OUT
```

**Key properties**

- **Parallelism:** within each wave, every tool the model requests runs concurrently via `asyncio.gather` — independent lookups (flights + hotels + visa) no longer serialize. The system prompt's *parallel directive* nudges the model to batch independent tool calls into one wave.
- **In-loop hardening:** all tools are `secure_tool`-wrapped (arg cap, `_TOOL_NETWORK_POLICY` egress allow-list, output injection-scrub, `<<UNTRUSTED_DATA>>` delimiters). The async-native `web_search` tool exposes a `coroutine` and routes through the **unified `_web_search()`** (Epic 2 Task 2.2 — **Serper.dev** primary, **Tavily** fallback); the blocking HTTP call is off-loaded via `asyncio.to_thread`, so it never blocks the event loop during fan-out. The Serper search/places hosts are pinned in `_TOOL_NETWORK_POLICY`, so the egress allow-list still applies to the new engine.
- **Isolation:** the worker-thread bridge (`_run_async_safely`) runs the async core in a dedicated event loop per turn (two short-lived calls: the injection probe, then the research core) — required because the LangGraph node is dispatched synchronously via `graph.stream`.
- **Canary + outbound scrub:** a per-run canary token catches system-prompt leakage (drop → `prompt_leaks_prevented++`); the final answer is PII-redacted and URL-scanned by the researcher's own `CyberAgent` before return.

---

## Plan-Enrichment Sub-Flow — Concurrent Geocoding Fan-Out (Epic 2, Task 2.5)

*The other place Marco fans out concurrently is the **deterministic** plan-enrichment that runs inside `master_planner` after `WebSupervisor` returns the vetted results. It uses `asyncio.gather` the same way the agent waves do — but with **no LLM and no ReAct loop**: it is pure I/O parallelism over the Serper geocoder.*

`services/routing.build_connections()` builds hotel → attraction "how do I get there" links. To attach a real distance/time estimate it must geocode the hotel **and** every attraction (capped at `_MAX_ATTRACTIONS = 3`) to verified place-level coordinates. Rather than serialize those lookups, it issues them in one wave:

```python
coord_results = await asyncio.gather(
    _geocode_coords(hotel_name, city),
    *[_geocode_coords(n, city) for n in names],
    return_exceptions=True,          # one failed geocode never sinks the batch
)
```

**Key properties**

- **Parallel, fail-safe I/O:** all `geocode_place` (Serper `/places`) calls run concurrently; `return_exceptions=True` isolates per-place failures, exactly like the agent-wave pattern. A failed or city-level-only geocode simply omits the *estimate* — the Google Maps transit deep link is always emitted.
- **Honesty gate (invariant #35):** an ETA is computed **only** when both endpoints return `status == "verified_live"` with non-zero, distinct coordinates — never from a city-level fallback (which would collapse to ~0 km).
- **Feeds the timeline:** `services/itinerary.build_itinerary()` consumes these connections (transit hints) plus the live flight arrival time to produce `FinalPlan.itinerary`, whose item `title`s match the map pins so the React timeline can sync a day's stops to the Leaflet map by name.
