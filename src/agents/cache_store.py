"""
Cache store agent.

Stores successful full-trip answers in the semantic cache after a cache miss.

This is used only for requests that passed through cache_check and then
continued to the legacy planner/agent because no cached answer was found.
"""
import atexit
from concurrent.futures import ThreadPoolExecutor

from langchain_core.messages import AIMessage, HumanMessage

from src.graph.state import AgentState
from src.models.cache import CacheStatus
from src.services.cache_compression import compress_answer
from src.services.semantic_cache import store_cache_entry
from src.utils.logger import get_logger

logger = get_logger("cache_store")

_executor = ThreadPoolExecutor(max_workers=3, thread_name_prefix="cache_store")
atexit.register(_executor.shutdown, wait=True)  # flush pending writes on clean exit


def _background_store(query: str, answer: str, trip_context: dict, source: str = "db") -> None:
    """
    Compresses and stores a cache entry in the background.

    Runs in a daemon thread — failures are logged but never propagated,
    so the user experience is never affected.
    """
    try:
        compressed = compress_answer(answer)

        logger.info("Cache store writing entry. query=%s answer_chars=%d source=%s", query, len(answer), source)

        store_cache_entry(
            query=query,
            answer=answer,
            route="cache_check",
            compressed_answer=compressed,
            source=source,
            trip_context=trip_context or None,
        )
        logger.info("Background cache store completed for query=%s", query)
    except Exception as error:
        logger.error("Background cache store failed: %s", error)


def run_cache_store(state: AgentState) -> dict:
    """
    Fires a background thread to store the latest final AI answer in the
    semantic cache, then returns immediately without blocking the user.

    Skips when:
      - awaiting_user_clarification is True (HITL mid-conversation)
      - cache_status != "miss"
      - query or final answer is missing
    """
    if state.get("awaiting_user_clarification"):
        logger.info("Cache store skipped: awaiting user clarification (HITL).")
        return {}

    if state.get("cache_status") != CacheStatus.MISS.value:
        return {}

    query = _get_latest_user_query(state)
    answer = _get_latest_final_ai_answer(state)

    if not query or not answer:
        logger.info("Cache store skipped: missing query or final answer.")
        return {}

    # Don't cache plans for unsupported/unknown destinations — structured key
    # would be None (required field missing), falling back to raw text which
    # would store a broken plan and serve it as a future cache hit.
    stored_ctx = state.get("trip_context") or {}
    if not stored_ctx.get("destination_city"):
        logger.info("Cache store skipped: destination_city is None/unsupported.")
        return {}

    # #21 Cache integrity (LLM01·LLM04) — never persist a plan whose final text
    # still carries a high-severity injection signature (a poisoned web result
    # that survived into the answer). Storing it would serve the poison as a
    # future cache HIT. Complements the Step 6 quarantine + the #9 destination
    # guard above. Pure regex via the CyberAgent; fail-safe (skip-cache on error).
    destination = stored_ctx.get("destination_city")
    try:
        from src.agents.cyber_agent import CyberAgent
        _, _answer_high = CyberAgent().scrub_inbound_text(answer, key="cache_answer")
        if _answer_high:
            from src.services.security_scorecard import scorecard
            scorecard.record_cache_poisoning_prevented()
            logger.warning(
                "Cache store skipped: final answer flagged high-severity injection "
                "(not caching a potentially poisoned plan)."
            )
            return {}

        # #23 Goal-consistency / drift (AAI T6·T7) — a legitimate plan always names
        # its destination. If the final text never mentions the requested city, the
        # plan likely drifted or was manipulated away from the user's goal; do not
        # cache it (and flag it). Deterministic, no LLM. Lenient by design (only the
        # destination name is required) to avoid false positives on valid plans.
        if destination and destination.lower() not in answer.lower():
            from src.services.security_scorecard import scorecard
            scorecard.record_goal_drift_blocked()
            logger.warning(
                "Cache store skipped: final plan does not mention destination '%s' "
                "(possible goal drift / misaligned plan).", destination,
            )
            return {}
    except Exception as _e:
        # Integrity checks are a guard, never a hard dependency of caching health.
        logger.warning("Cache integrity/goal-consistency check skipped: %s", _e)

    trip_ctx = state.get("trip_context") or {}
    source = "web" if state.get("used_web_source") else "db"
    future = _executor.submit(_background_store, query, answer, trip_ctx, source)
    future.add_done_callback(
        lambda f: logger.error("Cache store future raised unexpectedly: %s", f.exception())
        if f.exception() else None
    )
    logger.info("Cache store submitted to background thread for query=%s", query)
    
    return {}


def _get_latest_user_query(state: AgentState) -> str:
    """
    Returns the original planning query captured by cache_checker before HITL.

    cache_checker saves the raw user text to state["planning_query"] at the
    start of every planning flow — before any HITL messages are added — so
    store and lookup always use the same text for embedding comparison.
    Falls back to the latest HumanMessage when planning_query is absent.
    """
    planning_query = state.get("planning_query", "")
    if planning_query:
        logger.info("Cache store query (from planning_query): %s", planning_query)
        return planning_query

    for message in reversed(state.get("messages", [])):
        if isinstance(message, HumanMessage):
            content = message.content
            return content if isinstance(content, str) else str(content)

    return ""


def _get_latest_final_ai_answer(state: AgentState) -> str:
    """
    Returns the latest final AIMessage content that is not a tool-call request.
    """
    for message in reversed(state.get("messages", [])):
        if not isinstance(message, AIMessage):
            continue

        if getattr(message, "tool_calls", None):
            continue

        content = message.content
        return content if isinstance(content, str) else str(content)

    return ""