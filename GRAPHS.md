# Marco AI Travel Planner — Architectural Topology

> Visual and flow documentation for the Marco system.
> For code conventions and invariants, see CLAUDE.md. For setup, see README.md.

---

## 1A. System Topology — High-Level Abstract View

*End-to-end LangGraph routing pipeline from `START` to `END`. The `master_planner` is treated here as a single opaque block — its internal WebSupervisor dispatch, CyberAgent Zero-Trust pipeline, DBSupervisor, and all seven sub-agents are deliberately hidden and expanded in Graph 1B below. Every user message passes through `validator` unconditionally before reaching any downstream node.*

```mermaid
graph TD
    classDef startEnd  fill:#A2C2E8,stroke:#333,stroke-width:2px
    classDef process   fill:#F0F4F8,stroke:#4A6B82,stroke-width:2px
    classDef router    fill:#FFEAA7,stroke:#D6A2E8,stroke-width:2px
    classDef cache     fill:#D4EDDA,stroke:#28A745,stroke-width:2px
    classDef asyncNode fill:#E3F2FD,stroke:#1E88E5,stroke-width:2px
    classDef hitl      fill:#FFF3CD,stroke:#FFC107,stroke-width:2px

    START((START)):::startEnd

    EXTRACT["extract_metadata\nresets 20 per-turn fields"]:::process
    VALIDATOR["validator\n3-stage: regex → vector → LLM"]:::process
    VALID_ROUTE{validation_status?}:::router

    HITL_RESUME["resume_hitl_context\nmerges clarification reply"]:::hitl
    ORCH["master_orchestrator\nclassifies intent"]:::process
    ORCH_ROUTE{orchestrator_route?}:::router

    PREFS["preferences_memory\nrecall / update user preferences"]:::process
    RESEARCHER["researcher\nReAct agent · isolated CyberAgent"]:::asyncNode

    CACHE_CHECK["cache_check\nembedding cosine similarity ≥ 0.85"]:::cache
    CACHE_ROUTE{cache_status?}:::router

    PLANNER["master_planner\nwave scheduler + Dual Supervisor dispatch\n▸ internals expanded in Graph 1B"]:::process
    PLANNER_ROUTE{planner_status?}:::router

    CRITIC["critic\ndeterministic budget + completeness gate"]:::process
    CRITIC_ROUTE{"passed AND\nattempts < cap?"}:::router

    HITL_APPROVAL["hitl_approval\nUser: approve / edit / cancel"]:::hitl
    HITL_ROUTE{hitl_decision?}:::router

    CACHE_STORE["cache_store\nbackground ThreadPoolExecutor write"]:::cache
    SUMMARIZER["summarizer\ncompacts history > 10 msgs"]:::asyncNode

    END((END)):::startEnd

    START --> EXTRACT --> VALIDATOR --> VALID_ROUTE
    VALID_ROUTE -- "blocked" --> END
    VALID_ROUTE -- "HITL resume" --> HITL_RESUME --> PLANNER
    VALID_ROUTE -- "approved" --> ORCH --> ORCH_ROUTE

    ORCH_ROUTE -- "preferences_memory" --> PREFS --> SUMMARIZER --> END
    ORCH_ROUTE -- "research" --> RESEARCHER --> END
    ORCH_ROUTE -- "cache_check" --> CACHE_CHECK --> CACHE_ROUTE

    CACHE_ROUTE -- "hit" --> END
    CACHE_ROUTE -- "miss" --> PLANNER --> PLANNER_ROUTE

    PLANNER_ROUTE -- "missing_required_info" --> END
    PLANNER_ROUTE -- "plan ready" --> CRITIC --> CRITIC_ROUTE

    CRITIC_ROUTE -- "failed: replan" --> PLANNER
    CRITIC_ROUTE -- "passed" --> HITL_APPROVAL --> HITL_ROUTE

    HITL_ROUTE -- "approved" --> CACHE_STORE --> SUMMARIZER --> END
    HITL_ROUTE -- "edit" --> PLANNER
    HITL_ROUTE -- "cancelled" --> END
```

---

## 1B. System Topology — Micro View (Inside `master_planner`)

*Zooms into the `master_planner` dispatch cycle. `WebSupervisor` enforces the 6-step Zero-Trust pipeline through `CyberAgent`. Steps 1–2 are outbound sanitisation before dispatch; Step 3 fans out via `asyncio.gather` to two concurrent branches: `DBSupervisor` (which runs the three Tier 1 DB agents in a nested parallel gather) and `_dispatch_web_agents()` (which runs the four Tier 2 web agents in a nested parallel gather); Steps 4–6 are inbound inspection on the merged results from both branches. A single injection-flagged TripContext field in Step 1 hard-blocks the entire dispatch and returns a `security_alert` without running any sub-agent. `DBSupervisor` has no `CyberAgent` — it receives the vetted `TripContext` from Step 2 and operates entirely inside this Zero-Trust perimeter.*

```mermaid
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

    subgraph TIER2 ["Tier 2 · Hierarchical Web Agents  (asyncio.gather · tools secure_tool-wrapped)"]
        TW_AGT["TransportWebAgent\ngeocode_location · transport_live_research\nOpenCage geocoding · Tavily transport search"]:::tier2Node
        SW_AGT["StayWebAgent\nstay_live_research\nTavily reviews search"]:::tier2Node
        EW_AGT["ExperienceWebAgent\nfetch_live_events · fetch_breweries\nexperience_web_research\nTicketmaster API · Open Brewery DB"]:::tier2Node
        MW_AGT["ManagerWebAgent\nlive_currency_conversion · fetch_country_metadata\nweb_research_tavily\ndirect async calls — no LLM loop"]:::tier2Node
    end

    SECTOOL["secure_tool wrapper (in-loop, ASI02/LLM01)\narg allow-list (Tavily query ≤300) · output scrub\n<<UNTRUSTED_DATA>> delimiters · canary leak check"]:::secStep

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
    TIER2 -. "every tool call" .-> SECTOOL
    TIER1 & TIER2 -- "new results" --> MERGE
    MERGE --> STEP4 --> STEP5 --> STEP6 --> STEP6B --> MP_OUT
```

---

## 2A. Async Task Dependency DAG — High-Level Abstract Flow

*Conceptual view of how TripContext inputs flow through the security boundary and parallel agent waves before producing the final dependent calculations. Individual tools and TripContext fields are intentionally omitted at this level of abstraction; see Graph 2B for the full breakdown.*

```mermaid
graph TD
    classDef contextNode fill:#EDE7F6,stroke:#7B1FA2,stroke-width:2px
    classDef secNode     fill:#FCE4EC,stroke:#E91E63,stroke-width:2px
    classDef waveNode    fill:#E3F2FD,stroke:#1E88E5,stroke-width:2px
    classDef calcNode    fill:#FFF3E0,stroke:#FFB74D,stroke-width:2px
    classDef resultNode  fill:#F0F4F8,stroke:#4A6B82,stroke-width:2px

    TC_IN["TripContext Inputs\ndestination_city · origin_airport · origin_country\ndestination_country · total_budget\ntravel_month · duration_days"]:::contextNode

    OUT_SEC["Outbound Security\nStep 1: Lakera Guard v2 injection check (async, per field)\nStep 2: regex sanitization (always runs)\n— WebSupervisor · CyberAgent —"]:::secNode

    subgraph WAVE1 ["Parallel Agent Wave 1  (asyncio.gather · Step 3)"]
        DB_GRP["DBSupervisor → Tier 1 DB Agents\nTransportAgent · StayAgent · ExperienceAgent\n3 agents · deterministic SQLite tools\nnested asyncio.gather · no CyberAgent"]:::waveNode
        WEB_GRP["_dispatch_web_agents() → Tier 2 Web Agents\nTransportWebAgent · StayWebAgent\nExperienceWebAgent · ManagerWebAgent\n4 agents · LLM ReAct loops + direct async calls"]:::waveNode
    end

    IN_SEC["Inbound Security\nStep 4: Google Safe Browsing URL scan\nStep 5: Presidio PII redaction (fully LOCAL · asyncio.to_thread)\nStep 6: regex malicious-content scan (always runs)\n— WebSupervisor · CyberAgent —"]:::secNode

    WAVE2["Wave 2 · Dependent Calculations\ncalculate_trip_cost\n— waits for: fetch_flights + fetch_hotels —"]:::calcNode

    RESULT["Plan Generation\ngenerate_final_plan() → Tuple[str, FinalPlan]\nformat + optional web fallback → final answer"]:::resultNode

    TC_IN --> OUT_SEC
    OUT_SEC -- "vetted TripContext" --> DB_GRP & WEB_GRP
    DB_GRP & WEB_GRP -- "merged raw_results" --> IN_SEC
    IN_SEC --> WAVE2
    WAVE2 --> RESULT
```

---

## 2B. Async Task Dependency DAG — Detailed DAG (Micro View)

*Full drill-down. Every TripContext field is mapped to the exact tools it unblocks, based on `_TASK_REQUIREMENTS` in `planner_dependencies.py`. Three result keys — `transport_live_research`, `stay_live_research`, and `experience_web_research` — are **not** `PlannerTaskType` enum members; they are free-form strings produced by Tier 2 agents and tracked via `_WEB_AGENT_EXTRA_KEYS`. The `calculate_trip_cost` node (Wave 2) has two explicit `PlannerDependency` edges (`fetch_flights`, `fetch_hotels`) plus a `duration_days` context requirement. `DBSupervisor` sits between the outbound security boundary and the Tier 1 agents — it has no CyberAgent of its own.*

> **Colour key:** green = SQLite DB tool (`dbTool`) · red/pink = live web API tool (`webTool`) · indigo dashed = free-form web result key, not a `PlannerTaskType` enum member (`freeWebKey`) · orange = Wave 2 calculation · purple = TripContext input field · red dashed = CyberAgent security boundary · violet = DBSupervisor dispatcher

```mermaid
graph TD
    classDef contextStyle  fill:#EDE7F6,stroke:#7B1FA2,stroke-width:1px
    classDef securityStyle fill:#FCE4EC,stroke:#E91E63,stroke-width:1px,stroke-dasharray:4
    classDef dbsStyle      fill:#F3E5F5,stroke:#9C27B0,stroke-width:2px
    classDef dbTool        fill:#E8F5E9,stroke:#4CAF50,stroke-width:2px
    classDef webTool       fill:#FCE4EC,stroke:#E91E63,stroke-width:2px
    classDef freeWebKey    fill:#E8EAF6,stroke:#3F51B5,stroke-width:2px,stroke-dasharray:3
    classDef calcTask      fill:#FFF3E0,stroke:#FFB74D,stroke-width:2px

    subgraph TC ["TripContext Inputs"]
        OA[origin_airport]:::contextStyle
        OC[origin_country]:::contextStyle
        DC[destination_city]:::contextStyle
        DCO[destination_country]:::contextStyle
        DD[duration_days]:::contextStyle
        TB[total_budget]:::contextStyle
        TM[travel_month]:::contextStyle
    end

    subgraph SEC ["WebSupervisor · CyberAgent Security Boundary"]
        C_OUT["Sanitize Outbound\nStep 1 · Lakera Guard v2 async injection check\nStep 2 · regex strip — always runs"]:::securityStyle
        DBS_STEP["DBSupervisor\nnested asyncio.gather · no CyberAgent\nreceives vetted TripContext from Step 2"]:::dbsStyle
        C_IN["Inspect Inbound\nStep 4 · Google Safe Browsing URL scan\nStep 5 · Presidio PII redaction LOCAL asyncio.to_thread\nStep 6 · regex malicious-content scan — always runs"]:::securityStyle
    end

    subgraph W1_DB ["Wave 1 · Tier 1 DB Agents  (via DBSupervisor · asyncio.gather)"]
        subgraph TA ["TransportAgent  agent_name=transport_agent"]
            FF[fetch_flights\ndb_tools.fetch_flights]:::dbTool
            CV[check_visa\ndb_tools.get_visa_requirement]:::dbTool
        end
        subgraph SA ["StayAgent  agent_name=stay_agent"]
            FH[fetch_hotels\ndb_tools.fetch_hotels]:::dbTool
        end
        subgraph EA ["ExperienceAgent  agent_name=experience_agent"]
            FA[fetch_activities]:::dbTool
            FR[fetch_restaurants]:::dbTool
            FW[fetch_weather]:::dbTool
            EV[events_finder]:::dbTool
            LT[local_transport_guide]:::dbTool
            AT[airport_transfer_info]:::dbTool
        end
    end

    subgraph W1_WEB ["Wave 1 · Tier 2 Hierarchical Web Agents  (via _dispatch_web_agents · asyncio.gather)"]
        subgraph TWA ["TransportWebAgent  agent_name=transport_web_agent  ReAct loop"]
            GL[geocode_location\nOpenCage API]:::webTool
            TLR["transport_live_research\ntavily_transport_search\nfree-form key"]:::freeWebKey
        end
        subgraph SWA ["StayWebAgent  agent_name=stay_web_agent  ReAct loop"]
            SLR["stay_live_research\ntavily_reviews_search\nfree-form key"]:::freeWebKey
        end
        subgraph EWA ["ExperienceWebAgent  agent_name=experience_web_agent  ReAct loop"]
            LE[fetch_live_events\nTicketmaster API]:::webTool
            FB[fetch_breweries\nOpen Brewery DB]:::webTool
            EWR["experience_web_research\nfree-form key"]:::freeWebKey
        end
        subgraph MWA ["ManagerWebAgent  agent_name=manager_web_agent  direct async"]
            LC[live_currency_conversion\nExchangeRate-API]:::webTool
            CM[fetch_country_metadata\nRestCountries API]:::webTool
            WT[web_research_tavily\nTavily general research]:::webTool
        end
    end

    subgraph W2 ["Wave 2 · Dependent Calculations  (after flights + hotels complete)"]
        CTC[calculate_trip_cost\ncalc_tools]:::calcTask
    end

    TC --> C_OUT

    C_OUT --> DBS_STEP
    DBS_STEP --> W1_DB
    C_OUT --> W1_WEB

    OA & DC --> FF
    OC & DCO --> CV
    DC --> FH
    DC --> FA & FR & LT & AT
    DC & TM --> FW & EV

    DC --> GL & TLR & SLR & FB & EWR & CM & WT
    DC --> LE
    DC & TB & OC --> LC

    W1_DB  --> C_IN
    W1_WEB --> C_IN

    C_IN --> W2
    FF & FH & DD & TB --> CTC
```

---

## 3. WebSupervisor · CyberAgent 6-Step Zero-Trust Pipeline

```
OUTBOUND ──► Step 1 │ Async Lakera Guard v2 injection check (per TripContext field)
                    │   Hard-blocks dispatch if flagged.
                    │   Fallback: compiled regex (always available, no key needed).
                    │
             Step 2 │ Synchronous regex sanitization — always runs.
                    │   Strips residual injection phrases even after Step 1 clears.
                    │
DISPATCH ──► Step 3 │ Concurrent dual dispatch via asyncio.gather — two parallel branches:
                    │   Branch A: DBSupervisor.dispatch()
                    │     → nested asyncio.gather(TransportAgent, StayAgent, ExperienceAgent)
                    │     DBSupervisor has no CyberAgent; receives vetted TripContext from Step 2;
                    │     operates inside this Zero-Trust perimeter.
                    │   Branch B: _dispatch_web_agents()
                    │     → nested asyncio.gather(TransportWebAgent, StayWebAgent,
                    │                              ExperienceWebAgent, ManagerWebAgent)
                    │     Each Tier 2 ReAct tool is secure_tool-wrapped (see In-Loop block
                    │     below) — indirect injection is scrubbed BEFORE it re-enters the loop.
                    │   A failing agent does not block others;
                    │   a failing tier does not block the other tier.
                    │
INBOUND  ──► Step 4 │ Google Safe Browsing v4 URL scan.
                    │   Replaces malicious links with [BLOCKED MALICIOUS URL].
                    │   Default: fail-open (empty list when key absent — no false blocks).
                    │   SECURITY_STRICT_MODE: fail-CLOSED — block all URLs when no key.
                    │
             Step 5 │ Microsoft Presidio PII redaction — fully LOCAL, no API key.
                    │   Runs via asyncio.to_thread (non-blocking).
                    │   Requires: python -m spacy download en_core_web_sm
                    │   Redacts ONLY credentials: CREDIT_CARD, EMAIL, PHONE, IBAN, CRYPTO.
                    │   NER entities (PERSON, LOCATION, ORG, DATE) intentionally EXCLUDED
                    │   so airline/hotel/city names survive. Passthrough if model absent.
                    │
             Step 6 │ Regex scan — always runs (CyberAgent.scrub_inbound_text):
                    │   • code/markup: <script>, eval(), os.system(), DROP TABLE → [redacted]
                    │   • NL injection: "ignore previous instructions", "system prompt:",
                    │     "disregard your guidelines" → [redacted] (benign prose preserved).
                    │
            Step 6b │ OPTIONAL semantic scan (settings.inbound_semantic_scan, default off).
                    │   Scores free-form *_web_research keys vs vector_guard corpus
                    │   (embeddings, no LLM). Flagged → replaced with safe static notice.
                    │
            Return Dict[str, str] to master_planner
```

### In-Loop Tool Security — Tier 2 ReAct hardening (`_secure_tools.py`)

Steps 1–6 are a **perimeter** on the merged output. Each Tier 2 agent is an LLM ReAct loop that ingests untrusted web data *before* the perimeter — so the boundary is pushed **inward**:

```
secure_tool(tool)  per Tier 2 tool call:
  1. Arg allow-list (_ARG_POLICY): per-tool max length; free-text Tavily query ≤300;
     injection phrases stripped  → closes the tool-argument covert channel (ASI02).
  2. Output scrub (scrub_inbound_text) BEFORE the result re-enters the LLM context.
  3. Free-text Tavily output wrapped in <<UNTRUSTED_DATA>> … <</UNTRUSTED_DATA>>;
     JSON tools (geocode/currency/metadata) left clean for downstream parsers.
  + UNTRUSTED_DATA_GUARD appended to each web-agent system prompt (instruction/data split).
  + Canary token (_canary.py) per run → output dropped if the system prompt leaks (LLM07).
  ManagerWebAgent makes no LLM tool-arg decisions (direct async) → structurally immune.
```

> **HITL path:** `validate_input(is_hitl=True)` scans harm + injection BEFORE the
> `_is_hitl_safe` fast-approve; `hitl_feedback` is sanitized and wrapped in
> `<<UNTRUSTED_USER_NOTE>>` before the Notes LLM. **Output:** `output_sanitizer.py`
> defuses markdown-image / `javascript:` exfiltration for any future web surface.

---

## 4. Wave Scheduling Breakdown

| Wave | Trigger | Executed By | Agents / Tasks |
|---|---|---|---|
| **Wave 1** | All required `TripContext` fields present | `WebSupervisor.dispatch()` → concurrent dual dispatch: `DBSupervisor` (Tier 1, nested `asyncio.gather`) **and** `_dispatch_web_agents()` (Tier 2, nested `asyncio.gather`) | All 7 sub-agents in parallel: `TransportAgent`, `StayAgent`, `ExperienceAgent` (via `DBSupervisor`) · `TransportWebAgent`, `StayWebAgent`, `ExperienceWebAgent`, `ManagerWebAgent` (via `_dispatch_web_agents`) |
| **Wave 2** | `fetch_flights` + `fetch_hotels` + `fetch_activities` completed | `asyncio.gather` (single task) | `calculate_trip_cost` via `calc_tools` |
| **Web fallback** | Any DB section returned empty after Wave 1 | `fill_missing_with_web()` in `plan_enricher.py` | Targeted Tavily searches per empty section |
| **Replanning (cached)** | `force_replan=True` + previous `trip_context` present | `analyze_replanning()` then `WebSupervisor.dispatch(allowed_tasks=...)` | Only invalidated tasks re-run; each tier's registry call filters independently; preserved results merged immediately |

---

## 5. Replanner Task Invalidation Matrix (`diff_changed_tasks`)

When a user edits a trip parameter, `diff_changed_tasks` computes the exact intersection of Tier 1 (DB) and Tier 2 (Web) tasks that must be re-run, preserving all others.

| Changed Field | Invalidated — re-run | Preserved — reused from cache |
|---|---|---|
| `origin_airport` | `fetch_flights`, `check_visa`, `calculate_trip_cost` *(cascade)*, **`transport_live_research`** *(Tier 2 web key)* | `fetch_hotels`, `fetch_activities`, `fetch_restaurants`, `fetch_weather`, `events_finder`, `local_transport_guide`, `airport_transfer_info`, `stay_live_research`, `experience_web_research`, all Manager keys |
| `total_budget` | `calculate_trip_cost`, `live_currency_conversion` | `fetch_flights`, `fetch_hotels`, all experience tools, all web research keys |
| `destination_city` | **Full replan** — every `PlannerTaskType` value + `transport_live_research`, `stay_live_research`, `experience_web_research` | — |
| No change | ∅ (empty) | Everything |

> `transport_live_research`, `stay_live_research`, and `experience_web_research` are free-form Tier 2 result keys — not `PlannerTaskType` enum members. They are tracked explicitly via `_WEB_AGENT_EXTRA_KEYS` in `planner_dependencies.py`.
>
> `WebSupervisor.dispatch(allowed_tasks=...)` passes the same set to both `DBSupervisor` and `_dispatch_web_agents()`. Each tier's registry call (`get_db_agents_for_tasks` / `get_web_agents_for_tasks`) independently filters to agents that cover at least one invalidated task — no explicit per-tier splitting is required in the planner.

---

## 6. Semantic Cache Decision Flow

```
User message
    │
    ▼
extract_trip_context_deterministic()
    │  Cache key: {destination_city, duration_days, total_budget,
    │              origin_airport, origin_country, num_travelers, currency}
    ▼
force_replan = True? ──YES──► cache_status = "miss"  (always bypass)
    │ NO
    ▼
find_cached_answer(threshold=0.85)
    │
    ├─ Layer 1: SQLite pre-filter  — destination exact match + budget ±5%
    ├─ Layer 2: Python hard filter — duration bucket
    └─ Layer 3: Cosine similarity  — best match score vs threshold
                    │
                  ≥ 0.85? ──YES──► HIT  → AIMessage served instantly → END
                    │ NO
                    ▼
                  MISS → master_planner → … → critic → hitl_approval
                                                            │ approved
                                                            ▼
                                                    cache_store_node
                                                        └─ _executor.submit()
                                                              │ (background thread)
                                                              ▼
                                                    compress_answer()
                                                    store_cache_entry()  → SQLite
                                                    (returns to user immediately ↑)
```

> **Threshold is inclusive at 0.85.** Score `0.85` = HIT. Score `0.84` = MISS.
> `run_cache_store` guards on `state["trip_context"]["destination_city"]` — plans for
> unsupported or unknown destinations are never written to the cache.

---

## 6. Epic 1 — Security & Hardening Hooks (Tasks 1.1–1.9)

*The graph **topology is unchanged** by Epic 1 — every upgrade is internal to existing nodes. This section maps where the new defences hook into the flow, how the **consumption circuit breaker** short-circuits the `WebSupervisor` dispatch, and where the **SecurityScorecard** counters are incremented.*

### 6A. WebSupervisor dispatch with circuit breaker + Context Isolation

```mermaid
graph TD
    classDef plannerNode    fill:#F0F4F8,stroke:#4A6B82,stroke-width:2px,font-weight:bold
    classDef supervisorNode fill:#FCE4EC,stroke:#E91E63,stroke-width:2px,font-weight:bold
    classDef secStep        fill:#FCEAEA,stroke:#E91E63,stroke-width:1px,stroke-dasharray:4
    classDef blockNode      fill:#FFCDD2,stroke:#B71C1C,stroke-width:2px
    classDef scoreNode      fill:#E1F5FE,stroke:#0288D1,stroke-width:2px
    classDef mergeNode      fill:#FFF9C4,stroke:#F9A825,stroke-width:2px

    MP(["master_planner round\niteration_count from AgentState"]):::plannerNode
    CB{"consumption_budget_exceeded\n(iteration_count >= max_agent_iterations)?"}:::secStep
    HALT(["CIRCUIT BREAKER TRIP (LLM10)\ndispatch returns existing_results UNCHANGED\nplanner sets state.circuit_breaker_tripped=True\nSCORECARD: consumption_circuit_breaks++"]):::blockNode

    S1["Steps 1-2 OUTBOUND (per-field, hash-cached · Task 1.3)\nscan only fields whose sha256 changed\nLakera v2 + regex sanitize → update vetted_field_hashes in place"]:::secStep
    S1BLOCK(["security_alert\noutbound injection → dispatch aborted"]):::blockNode
    DISPATCH["Step 3 — dual asyncio.gather\nDBSupervisor (Tier1) + _dispatch_web_agents (Tier2)\nTier2 tools secure_tool-wrapped:\narg cap + egress allow-list (_TOOL_NETWORK_POLICY) + UNTRUSTED_DATA"]:::supervisorNode
    EGRESS(["SCORECARD: covert_egress_prevented++\n(site:/inurl: toward unapproved domain stripped)"]):::scoreNode

    MERGE["Merge raw_results (both tiers + existing)"]:::mergeNode
    S4["Step 4 — Safe Browsing URL scan"]:::secStep
    S5["Step 5 — Presidio PII redaction (local)"]:::secStep
    S6{"Step 6 — scrub_inbound_text per key\nhigh_severity?"}:::secStep
    QUAR(["CONTEXT ISOLATION (Task 1.7)\nDROP whole value → _INBOUND_BLOCK_NOTICE\nSCORECARD: outputs_quarantined++\n(NL redactions → inbound_nl_injections_redacted++)"]):::blockNode
    OUT(["Return Dict[str,str] to master_planner\n(clean — no synthetic keys)"]):::plannerNode

    MP --> CB
    CB -- "yes (budget exceeded)" --> HALT
    CB -- "no" --> S1
    S1 -- "injection flagged" --> S1BLOCK
    S1 -- "clear" --> DISPATCH
    DISPATCH -. "tool arg directive" .-> EGRESS
    DISPATCH --> MERGE --> S4 --> S5 --> S6
    S6 -- "yes" --> QUAR
    S6 -- "no" --> OUT
    QUAR --> OUT
```

### 6B. Where the SecurityScorecard hooks in

`src/services/security_scorecard.py` is a process-wide, thread-safe singleton (leaf module — no circular imports). Each defensive control increments its counter at the exact point of neutralization; the table is printed once at CLI exit (`main.py`, after the REPL loop).

| Counter | Incremented at | OWASP / ASI |
|---|---|---|
| `malicious_urls_blocked` | `validator.InputValidator.validate` / HITL path — `BLOCKED_MALICIOUS_URL` | LLM01 · SSRF |
| `inbound_nl_injections_redacted` | `CyberAgent.scrub_inbound_text` (per NL pattern) | LLM01 |
| `covert_egress_prevented` | `_secure_tools._enforce_egress_policy` (directive stripped) | ASI02 · LLM06 |
| `prompt_leaks_prevented` | `_canary.leaked` (canary surfaced) | LLM07 |
| `outputs_quarantined` | `WebSupervisor` Step 6 (high-severity output dropped) | LLM01 · LLM05 |
| `memory_poisoning_prevented` | `preferences_memory_agent._update_preferences` (drop) | AAI006 |
| `consumption_circuit_breaks` | `planner._run_master_planner_async` (breaker tripped) | LLM10 |

> **Out-of-band breaker signalling.** The breaker NEVER injects a synthetic key into `planner_task_results`. It returns the partial results dict unchanged and signals the trip via `AgentState.circuit_breaker_tripped` (bool) + the scorecard counter. `consumption_budget_exceeded()` is the single source of truth for the threshold, shared by `WebSupervisor.dispatch` (halt) and the planner (record + flag).

---

## 7. Epic 2 — Live Search, Maps & Deterministic Plan-Enrichment Hooks (Tasks 2.2–2.6)

*Epic 2 adds **no new graph nodes** — the topology stays at 12 nodes. Two things change: (1) the **search engine** behind every web tool is now the unified `_web_search()` (Serper.dev primary → Tavily fallback), and (2) after `WebSupervisor` returns the vetted merged results, `master_planner` runs a **deterministic, no-LLM enrichment pipeline** (`plan_generator` / `plan_enricher` + the new `services/`) that builds map URLs, point-to-point connections, booking links, and the day-by-day itinerary. The time-conflict critic (Task 2.4) reads the live-flight result inside the existing `critic` node.*

```mermaid
graph TD
    classDef plannerNode fill:#F0F4F8,stroke:#4A6B82,stroke-width:2px,font-weight:bold
    classDef secNode     fill:#FCE4EC,stroke:#E91E63,stroke-width:2px
    classDef detNode     fill:#E8F5E9,stroke:#4CAF50,stroke-width:2px
    classDef searchNode  fill:#FFF3E0,stroke:#FB8C00,stroke-width:2px
    classDef criticNode  fill:#EDE7F6,stroke:#7B1FA2,stroke-width:2px

    WS["WebSupervisor.dispatch()\n6-step Zero-Trust → vetted merged results\n(includes fetch_live_flights, geocode_place coords)"]:::secNode

    SEARCH["Unified _web_search() (Task 2.2)\nSerper.dev /search + /places  →  Tavily fallback  →  static\negress-pinned in _TOOL_NETWORK_POLICY"]:::searchNode

    GEN(["master_planner → generate_final_plan()\nTuple[str, FinalPlan] (only LLM service)"]):::plannerNode

    subgraph DET ["Deterministic enrichment — no LLM, no network*"]
        MAP["build_map_url() (Task 2.3)\nplace-level coords → map URLs\n(*geocode_place uses Serper)"]:::detNode
        ROUTE["routing.build_connections() (Task 2.5)\nGoogle Maps transit deep links +\nhaversine ETA from verified coords only"]:::detNode
        BOOK["booking_links (Task 2.6)\nGoogle Flights / Booking.com / GetYourGuide\npure URL builders"]:::detNode
        ITIN["itinerary.build_itinerary()\nper-day timed schedule → FinalPlan.itinerary\n(titles match map pins for UI sync)"]:::detNode
    end

    CRITIC{"critic node\nbudget gate (hard) +\ntime-conflict 2.4 (advisory)"}:::criticNode
    OUT(["FinalPlan → AgentState\n→ Rich CLI  AND  FastAPI SSE → React UI\n(map pins + timeline)"]):::plannerNode

    WS --> GEN
    WS -. "web tools call" .-> SEARCH
    GEN --> MAP --> ROUTE --> BOOK --> ITIN --> CRITIC
    CRITIC -- "passed (budget)" --> OUT
```

**Hook summary**

| Epic 2 capability | Where it runs | Graph impact |
|---|---|---|
| Serper.dev primary search / places geocoding (2.2–2.3) | `web_api_tools._web_search`, `geocode_place`, `build_map_url` | none — same tools, new engine; egress-pinned (invariant #33) |
| Point-to-point transit routing (2.5) | `services/routing.py` in `generate_final_plan` enrichment | none — deterministic post-dispatch step |
| Booking deep-links (2.6) | `services/booking_links.py` enrichment | none — pure URL builders |
| Time-conflict critic (2.4) | `critic._detect_time_conflicts` inside the existing `critic` node | none — advisory; never flips `passed` (no extra replan edge) |
| Day-by-day itinerary | `services/itinerary.py` → `FinalPlan.itinerary` | none — consumed by the React timeline |
| Full-stack delivery | `src/api/main.py` (SSE) + `marco-react/` | the graph is unchanged; the API streams the **same** node events the CLI prints |
