<!-- Section 1B — Micro View (Inside master_planner)
     Source: GRAPHS.md § "1B. System Topology — Micro View"
     Last synced from branch: feat/dynamic-attractions-rich-itineraries -->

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
        E_AGT["ExperienceAgent\nfetch_activities · fetch_restaurants\nfetch_weather · events_finder\nlocal_transport_guide · airport_transfer_info\n▸ live first (SerpAPI, disk cache) → DB fallback\n_activities_live_or_db · _restaurants_live_or_db · _events_live_or_db"]:::tier1Node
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
