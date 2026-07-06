"""
Entry point for the AI Travel Planner.

Run:  python run.py              — start the interactive terminal UI
      python run.py --check      — validate config and dependencies, then exit
"""

# ── Silence all third-party noise BEFORE any library import ──────────────────
# HuggingFace / sentence-transformers check these env-vars at import time, so
# they must be set here — setting them inside individual modules is too late.
import os
os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"
os.environ["TQDM_DISABLE"] = "1"
os.environ["TRANSFORMERS_VERBOSITY"] = "error"
os.environ["TOKENIZERS_PARALLELISM"] = "false"
os.environ["TORCHINDUCTOR_DISABLE"] = "1"
os.environ["TORCH_COMPILE_DISABLE"] = "1"
# ─────────────────────────────────────────────────────────────────────────────

import logging
import sys
import warnings

# `--debug` keeps third-party warnings and log output visible for live troubleshooting
# (e.g. if a demo misbehaves on stage); the default quiet mode suppresses both for a
# clean console. This only toggles the existing suppression — no logic changes.
DEBUG_MODE = "--debug" in sys.argv
if not DEBUG_MODE:
    warnings.warn = lambda *args, **kwargs: None  # suppress all third-party warnings
    logging.disable(logging.CRITICAL)             # suppress log output to the terminal

from src.config.settings import ConfigurationError, settings


def _run_health_check() -> int:
    """
    Validates configuration and key dependencies.  Returns 0 on success, 1 on failure.
    Called by `python run.py --check`.
    """
    checks_passed = 0
    checks_failed = 0

    def _ok(label: str, detail: str = "") -> None:
        nonlocal checks_passed
        checks_passed += 1
        suffix = f"  ({detail})" if detail else ""
        print(f"  [OK]  {label}{suffix}")

    def _fail(label: str, detail: str = "") -> None:
        nonlocal checks_failed
        checks_failed += 1
        suffix = f"  ({detail})" if detail else ""
        print(f"  [FAIL] {label}{suffix}")

    print("\nMarco - startup health check\n" + "-" * 40)

    # 1. Required API key
    try:
        settings.validate_startup()
        _ok("LLM provider key", f"provider={settings.llm_provider} model={settings.resolved_model_name}")
    except ConfigurationError as exc:
        _fail("LLM provider key", str(exc).replace("\n", " "))

    # 2. SQLite travel DB
    try:
        if settings.travel_db_path.exists():
            _ok("Travel database", str(settings.travel_db_path))
        else:
            _fail("Travel database", f"not found at {settings.travel_db_path}  — run: python -m src.utils.db_init")
    except Exception as exc:
        _fail("Travel database", str(exc))

    # 3. Semantic cache dir
    try:
        settings.cache_dir.mkdir(parents=True, exist_ok=True)
        _ok("Cache directory", str(settings.cache_dir))
    except Exception as exc:
        _fail("Cache directory", str(exc))

    # 4. Embedding model (lazy-load check only — no download triggered)
    try:
        from sentence_transformers import SentenceTransformer  # noqa: F401
        _ok("Embedding model package (sentence-transformers)")
    except ImportError as exc:
        _fail("Embedding model package", str(exc))

    # 5. Optional web API keys
    print("\n  Optional web API keys:")
    opt_keys = [
        ("OPENCAGE_API_KEY",     settings.opencage_api_key),
        ("TICKETMASTER_API_KEY", settings.ticketmaster_api_key),
        ("EXCHANGERATE_API_KEY", settings.exchangerate_api_key),
        ("TAVILY_API_KEY",       settings.tavily_api_key),
    ]
    for name, val in opt_keys:
        if val and not val.startswith("your_"):
            print(f"    [SET]   {name}")
        else:
            print(f"    [UNSET] {name}  (fallback data will be used)")

    # SERPAPI_KEY is read directly from the environment by the live-data helpers
    # (src/tools/web_api_tools.py), not via settings — absence degrades to the static DB.
    serpapi_key = os.getenv("SERPAPI_KEY", "")
    if serpapi_key and not serpapi_key.startswith("your_"):
        print("    [SET]   SERPAPI_KEY  (live attractions/restaurants/events enabled)")
    else:
        print("    [UNSET] SERPAPI_KEY  (static DB fallback will be used)")

    # 6. Goal-integrity / invariant consistency checks — catch config drift that would
    #    otherwise surface as a mid-run crash or a silently-wrong agent decision.
    print("\n  Invariant & consistency checks:")

    # 6a. Supported-city lists in the LLM prompts must match the registry. A city present
    #     in SUPPORTED_CITIES but absent from a hardcoded prompt list passes regex validation
    #     yet the Groq/planner stage rejects or ignores it (the documented "Tel Aviv bug").
    try:
        from src.config.city_registry import SUPPORTED_CITIES
        from src.prompts.validator_prompt import VALIDATOR_SYSTEM_PROMPT
        from src.prompts.planner_prompt import PLANNER_SYSTEM_PROMPT
        drift = sorted(
            city for city in SUPPORTED_CITIES
            if city not in VALIDATOR_SYSTEM_PROMPT or city not in PLANNER_SYSTEM_PROMPT
        )
        if drift:
            _fail("Supported-city prompt consistency", f"in registry but missing from a prompt list: {', '.join(drift)}")
        else:
            _ok("Supported-city prompt consistency", f"{len(SUPPORTED_CITIES)} cities aligned across registry + prompts")
    except Exception as exc:
        _fail("Supported-city prompt consistency", str(exc))

    # 6b. Every PlannerTaskType must have a _TASK_REQUIREMENTS entry (invariant #15); a
    #     missing one raises KeyError mid-plan.
    try:
        from src.models.planner import PlannerTaskType
        from src.agents.planner_dependencies import _TASK_REQUIREMENTS
        unmapped = sorted(t.value for t in PlannerTaskType if t not in _TASK_REQUIREMENTS)
        if unmapped:
            _fail("PlannerTaskType requirements map", f"no _TASK_REQUIREMENTS entry for: {', '.join(unmapped)}")
        else:
            _ok("PlannerTaskType requirements map", f"all {len(list(PlannerTaskType))} task types mapped")
    except Exception as exc:
        _fail("PlannerTaskType requirements map", str(exc))

    # 6c. Semantic-cache hit threshold must be the canonical 0.85 (invariant #11).
    try:
        from src.services.semantic_cache import DEFAULT_HIT_THRESHOLD
        if DEFAULT_HIT_THRESHOLD == 0.85:
            _ok("Semantic cache hit threshold", "0.85 (inclusive)")
        else:
            _fail("Semantic cache hit threshold", f"expected 0.85, found {DEFAULT_HIT_THRESHOLD}")
    except Exception as exc:
        _fail("Semantic cache hit threshold", str(exc))

    # 6d. spaCy model for Presidio PII redaction (CyberAgent Step 5). Optional — absent
    #     means PII redaction passes text through unchanged (never crashes).
    try:
        import spacy
        if spacy.util.is_package("en_core_web_sm"):
            print("    [SET]   spaCy model en_core_web_sm  (Presidio PII redaction active)")
        else:
            print("    [UNSET] spaCy model en_core_web_sm  (PII redaction passthrough — run: python -m spacy download en_core_web_sm)")
    except ImportError:
        print("    [UNSET] spaCy not installed  (PII redaction passthrough)")

    # Summary
    print("\n" + "-" * 40)
    if checks_failed:
        print(f"  {checks_passed} passed, {checks_failed} failed - fix the issues above and re-run.\n")
        return 1
    print(f"  All {checks_passed} checks passed. Marco is ready.\n")
    return 0


from src.main import run

if __name__ == "__main__":
    if "--check" in sys.argv:
        sys.exit(_run_health_check())

    try:
        settings.validate_startup()
    except ConfigurationError as exc:
        print(f"\n[Marco] Configuration error:\n{exc}\n")
        raise SystemExit(1)

    settings.configure_tracing()
    run()
