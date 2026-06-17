"""
Web search tool — real-time travel information via Serper.dev (primary) or Tavily (fallback).

Async-native: exposes both a synchronous ``func`` and an ``asyncio``-friendly
``coroutine`` so the tool can be fanned out concurrently inside the parallelized
researcher (``asyncio.gather``) without blocking the event loop.

Routes through the unified _web_search() in web_api_tools — Serper.dev first,
Tavily as fallback.  Reads keys from the central settings object (never os.getenv).
Falls back gracefully when both keys are absent.
"""

from __future__ import annotations

import asyncio

from langchain_core.tools import StructuredTool
from pydantic import BaseModel, Field

from src.utils.logger import get_logger

logger = get_logger("search_tools")

_WEB_SEARCH_DESCRIPTION = (
    "Search the web for real-time travel information not available in the local "
    "database. Use for current events, travel advisories, currency rates, or any "
    "up-to-date info. query: natural-language search string. Requires "
    "SERPER_API_KEY (primary) or TAVILY_API_KEY (fallback) to be set in .env."
)


class WebSearchInput(BaseModel):
    """Argument schema for the web_search tool (preserved across secure_tool)."""

    query: str = Field(description="Natural-language search string.")


def _web_search_sync(query: str) -> str:
    """Sync wrapper around the unified async _web_search()."""
    from src.tools.web_api_tools import _web_search
    try:
        try:
            asyncio.get_running_loop()
            # A loop is already running in this thread — spin up a worker thread
            # with its own event loop to avoid "cannot run nested event loop" errors.
            import concurrent.futures
            with concurrent.futures.ThreadPoolExecutor() as pool:
                future = pool.submit(asyncio.run, _web_search(query))
                return future.result()
        except RuntimeError:
            # No running loop — safe to call asyncio.run directly.
            return asyncio.run(_web_search(query))
    except Exception as e:
        logger.warning("search_tools.web_search. status=error error=%s", e)
        return f"Web search error: {e}"


async def _web_search_async(query: str) -> str:
    """Async path — delegates to the unified _web_search()."""
    from src.tools.web_api_tools import _web_search
    return await _web_search(query)


# StructuredTool exposes BOTH func and coroutine, so secure_tool() can wrap it
# transparently and the researcher can await it via .ainvoke without blocking
# the event loop during concurrent fan-out.
web_search = StructuredTool.from_function(
    func=_web_search_sync,
    coroutine=_web_search_async,
    name="web_search",
    description=_WEB_SEARCH_DESCRIPTION,
    args_schema=WebSearchInput,
)
