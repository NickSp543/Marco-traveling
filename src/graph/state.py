"""
AgentState — central shared memory passed between all graph nodes.
"""

import operator
from typing import Annotated, Any, Dict, List, TypedDict

from langgraph.graph.message import add_messages


# ── Typed sub-dicts ───────────────────────────────────────────────────────────

class BudgetBreakdownDict(TypedDict, total=False):
    budget: float
    flight_cost: float
    hotel_cost: float
    activities_cost: float
    total_estimated: float
    overage: float
    within_budget: bool


class CritiqueResultDict(TypedDict, total=False):
    passed: bool
    score: int
    reason: str
    issues: List[str]
    suggestions: List[str]
    completeness: Dict[str, Any]
    budget: BudgetBreakdownDict
    time_conflicts: List[str]  # Task 2.4 — advisory schedule conflicts (stored by critic_node, surfaced by API)


# ── AgentState ────────────────────────────────────────────────────────────────

class AgentState(TypedDict):
    """
    Central shared memory across all graph nodes.

    Per-turn fields (reset by extract_metadata on each new user message):
        tool_call_count, force_replan, critic_attempts, hitl_decision,
        hitl_feedback, hitl_edit_attempts, orchestrator_route,
        orchestrator_reason, cache_status, cache_answer, cache_matched_query,
        cache_similarity_score, planner_status, planner_task_results,
        planner_structured_results, planner_dependency_graph,
        planner_scheduler_result, context_enrichment_status, used_web_source.

    Persistent fields (survive across turns):
        messages, preferred_airline, food_preference, num_travelers,
        travel_preferences, is_admin, conversation_summary, trip_context.

    HITL fields (set when planner stops for missing info):
        awaiting_user_clarification, pending_trip_context,
        pending_missing_fields, pending_hitl_question,
        pending_planner_task_results, planning_mode.
    """

    messages: Annotated[list, add_messages]

    # lightweight metadata
    current_city: str
    total_budget: float
    tool_call_count: int

    # validator & orchestrator
    validation_status: str
    orchestrator_route: str
    orchestrator_reason: str

    # persistent user preferences
    preferred_airline: str
    food_preference: str
    num_travelers: int
    travel_preferences: str

    # session flags
    is_admin: bool
    conversation_summary: str

    # semantic cache
    cache_status: str
    cache_similarity_score: float
    cache_matched_query: str
    cache_answer: str
    force_replan: bool
    planning_query: str  # raw user text captured by cache_checker before HITL

    # trip context — stored as dict so LangGraph can JSON-serialise it;
    # deserialise with: TripContext(**state["trip_context"])
    trip_context: Dict[str, Any]
    context_enrichment_status: str
    planner_status: str

    planner_task_results: Dict[str, str]         # task_type.value → raw result string
    planner_structured_results: Dict[str, Any]   # serialised PlannerToolResults
    planner_dependency_graph: Dict[str, Any]     # serialised PlannerDependencyGraph
    planner_scheduler_result: Dict[str, Any]     # serialised SchedulerResult

    # HITL clarification
    awaiting_user_clarification: bool
    pending_trip_context: Dict[str, Any]
    pending_missing_fields: List[str]
    pending_hitl_question: str
    pending_planner_task_results: Dict[str, str]
    planning_mode: str

    # critic & HITL approval
    critic_attempts: int
    hitl_decision: str
    critique_result: CritiqueResultDict
    hitl_feedback: str
    hitl_edit_attempts: int
    over_budget: bool  # True when cheapest trip cost exceeds user's stated budget

    used_web_source: bool

    # Unbounded-consumption circuit breaker (Task 1.9 / LLM10). Per-turn counter of
    # WebSupervisor dispatch rounds; reset by extract_metadata, incremented once per
    # master_planner run. When it reaches max_agent_iterations the supervisor halts
    # agent execution and the planner proceeds on partial data. circuit_breaker_tripped
    # is the dedicated out-of-band signal (set by the planner) so the breaker notice
    # never pollutes planner_task_results.
    agent_iteration_count: int
    circuit_breaker_tripped: bool

    # Field-level outbound vetting cache (Task 1.3). Maps a TripContext free-text
    # field name → sha256 of the exact value last cleared by WebSupervisor's
    # outbound Lakera/regex scan. Persists across HITL pauses (operator.ior merges
    # the returned dict into the checkpoint) so unchanged fields skip re-vetting
    # while modified fields are re-scanned. NOT reset per turn: a hash match always
    # means that exact string already passed, so stale entries are self-correcting.
    vetted_field_hashes: Annotated[Dict[str, str], operator.ior]

    # Structured final plan — populated after a complete plan is generated.
    # Deserialise with: FinalPlan(**state["final_plan"])
    final_plan: Dict[str, Any]

    # Per-turn security events list — accumulated by WebSupervisor and validator
    # during this planning turn. Exposed (safe subset) via /session/{id}/state so
    # the React UI can display what was blocked/redacted in the current plan.
    # Reset to [] by extract_metadata at the start of each new turn.
    security_events: Annotated[List[Dict[str, Any]], operator.add]
