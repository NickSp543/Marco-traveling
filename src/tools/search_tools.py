"""
Web search tool — real-time travel information via Tavily.

Async-native: exposes both a synchronous ``func`` and an ``asyncio``-friendly
``coroutine`` so the tool can be fanned out concurrently inside the parallelized
researcher (``asyncio.gather``) without blocking the event loop. The blocking
Tavily HTTP call is off-loaded to a worker thread via ``asyncio.to_thread`` on
the async path.

Reads ``TAVILY_API_KEY`` from the central settings object (never ``os.getenv``).
Falls back gracefully when the key is absent.
"""

from __future__ import annotations

import asyncio

from langchain_core.tools import StructuredTool
from pydantic import BaseModel, Field

from src.config.settings import settings
from src.utils.logger import get_logger

logger = get_logger("search_tools")

_MAX_RESULTS = 3

_WEB_SEARCH_DESCRIPTION = (
    "Search the web for real-time travel information not available in the local "
    "database. Use for current events, travel advisories, currency rates, or any "
    "up-to-date info. query: natural-language search string. Requires "
    "TAVILY_API_KEY to be set in .env."
)


class WebSearchInput(BaseModel):
    """Argument schema for the web_search tool (preserved across secure_tool)."""

    query: str = Field(description="Natural-language search string.")


def _web_search_sync(query: str) -> str:
    """Blocking Tavily lookup. Returns a graceful message on any failure."""
    api_key = settings.tavily_api_key
    if not api_key:
        return (
            "Web search is unavailable: TAVILY_API_KEY is not set. "
            "Add it to your .env file to enable real-time search."
        )

    try:
        from langchain_community.tools.tavily_search import TavilySearchResults

        search = TavilySearchResults(max_results=_MAX_RESULTS, tavily_api_key=api_key)
        results = search.invoke(query)
        if not results:
            return "No web results found."
        return "\n\n".join(
            f"Source: {r.get('url', 'N/A')}\n{r.get('content', '')}" for r in results
        )
    except ImportError:
        return (
            "Web search requires langchain-community. "
            "Install it with: pip install langchain-community"
        )
    except Exception as e:  # pragma: no cover - network/runtime guard
        logger.warning("search_tools.web_search. status=error error=%s", e)
        return f"Web search error: {e}"


async def _web_search_async(query: str) -> str:
    """Async path — off-loads the blocking Tavily call to a worker thread."""
    return await asyncio.to_thread(_web_search_sync, query)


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
