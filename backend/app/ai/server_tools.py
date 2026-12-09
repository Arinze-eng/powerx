"""Tools available to an offline server assistant job.

The live editor exposes simulation, serial, electrical audit, and other tools
that require a browser. Do not offer them to a model that cannot execute them.
"""
from __future__ import annotations

from typing import Any

from .tools import SKILL_TOOL_NAME, tools_for_mode

SERVER_TOOL_NAMES = frozenset({
    SKILL_TOOL_NAME, 'read_file', 'write_file', 'list_parts', 'list_boards',
    'describe_part', 'add_board', 'move_board', 'remove_board',
    'set_active_board', 'add_component', 'set_property', 'move_component',
    'remove_component', 'add_wire', 'remove_wire', 'compile',
})


def server_tools_for_mode(mode: str, skill_read: bool) -> list[dict[str, Any]] | None:
    tools = tools_for_mode(mode, skill_read)
    if tools is None:
        return None
    return [tool for tool in tools if tool['function']['name'] in SERVER_TOOL_NAMES]


def server_allowed_tool_names(mode: str, skill_read: bool) -> frozenset[str]:
    return frozenset(tool['function']['name'] for tool in (server_tools_for_mode(mode, skill_read) or []))
