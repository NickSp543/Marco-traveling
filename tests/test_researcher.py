"""
Tests for the researcher agent — run_researcher.

The researcher core is async (parallel per-wave tool fan-out via asyncio.gather)
but is driven from a synchronous LangGraph node. LLM calls (model.ainvoke) and
secure-wrapped tool invocations (tool.ainvoke) are fully mocked.
"""

from unittest.mock import patch, MagicMock, AsyncMock
from langchain_core.messages import AIMessage, HumanMessage


def _make_state(content="What are the visa requirements for Japan?"):
    return {"messages": [HumanMessage(content=content)], "tool_call_count": 0}


def _ai_msg(content="Here is the answer.", tool_calls=None):
    return AIMessage(content=content, tool_calls=tool_calls or [])


def _fake_tool(name, result="result"):
    tool = MagicMock()
    tool.name = name
    tool.ainvoke = AsyncMock(return_value=result)
    return tool


class TestResearcher:

    def test_empty_state_returns_default_message(self):
        from src.agents.researcher import run_researcher
        result = run_researcher({"messages": [], "tool_call_count": 0})
        assert result["messages"]
        assert "travel research question" in result["messages"][0].content.lower()

    def test_clean_answer_returned_immediately(self):
        """Model returns a final answer with no tool calls → core exits after 1 wave."""
        from src.agents.researcher import run_researcher

        final = _ai_msg("Japan requires a visa for most nationalities.")

        with patch("src.agents.researcher.get_model") as mock_get_model:
            mock_model = MagicMock()
            mock_model.ainvoke = AsyncMock(return_value=final)
            mock_get_model.return_value = mock_model

            result = run_researcher(_make_state())

        assert result["messages"][0].content == "Japan requires a visa for most nationalities."
        mock_model.ainvoke.assert_called_once()

    def test_repeated_tool_call_stops_early(self):
        """Identical tool call issued twice → researcher stops with a loop-detection message."""
        from src.agents.researcher import run_researcher

        call = {"name": "check_visa", "args": {"country": "Japan"}, "id": "1"}
        repeated = _ai_msg(tool_calls=[call])

        with patch("src.agents.researcher.get_model") as mock_get_model, \
             patch("src.agents.researcher._SECURE_TOOL_BY_NAME",
                   {"check_visa": _fake_tool("check_visa", "Visa required.")}):
            mock_model = MagicMock()
            mock_model.ainvoke = AsyncMock(return_value=repeated)
            mock_get_model.return_value = mock_model

            result = run_researcher(_make_state())

        content = result["messages"][0].content
        assert "repeated" in content.lower() or "loop" in content.lower()

    def test_max_waves_reached_returns_limit_message(self):
        """Model returns a fresh tool call every wave → researcher hits _MAX_RESEARCH_WAVES."""
        from src.agents.researcher import run_researcher, _MAX_RESEARCH_WAVES

        calls = [
            {"name": f"tool_{i}", "args": {"step": i}, "id": str(i)}
            for i in range(_MAX_RESEARCH_WAVES + 2)
        ]
        fake_tools = {
            f"tool_{i}": _fake_tool(f"tool_{i}")
            for i in range(_MAX_RESEARCH_WAVES + 2)
        }

        step = [0]

        def _ainvoke(msgs):
            call = calls[step[0]]
            step[0] += 1
            return _ai_msg(tool_calls=[call])

        with patch("src.agents.researcher.get_model") as mock_get_model, \
             patch("src.agents.researcher._SECURE_TOOL_BY_NAME", fake_tools):
            mock_model = MagicMock()
            mock_model.ainvoke = AsyncMock(side_effect=_ainvoke)
            mock_get_model.return_value = mock_model

            result = run_researcher(_make_state())

        content = result["messages"][0].content
        assert "limit" in content.lower() or "step" in content.lower() or "narrow" in content.lower()
