"""Tool surface offered to the model, by assistant mode.

The backend only advertises the tools. The browser executes them against the
live editor (see frontend/src/components/assistant/assistantTools.ts) and sends
the results back as `tool` messages. Keep this list and the frontend executor
in sync: a tool name the executor does not know is reported back as an error.

Two modes get a tool surface now:

- ``act``: read and write the project, place and wire parts, move them, then
  build and drive the simulation.
- ``draw``: the authoring tools plus compile/run controls, so a requested
  circuit can be demonstrated in the simulator immediately after placement.

Both are advertised server-side; which one a request sees is decided by
``tools_for_mode``.
"""

from __future__ import annotations

from typing import Any


def _fn(name: str, description: str, properties: dict[str, Any], required: list[str]) -> dict[str, Any]:
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": False,
            },
        },
    }


_STR = {"type": "string"}
_NUM = {"type": "number"}
_BOOL = {"type": "boolean"}

# Tools that only touch the project (files, parts, wires). Shared by draw/act.
_DRAW_TOOLS: list[dict[str, Any]] = [
    _fn(
        "read_file",
        "Read the full content of a project file.",
        {"path": _STR},
        ["path"],
    ),
    _fn(
        "write_file",
        "Create or fully replace a project file (e.g. the sketch). Pass the complete file content.",
        {"path": _STR, "content": _STR},
        ["path", "content"],
    ),
    _fn(
        "list_parts",
        "Search the part catalogue for things that can be placed with add_component. "
        "Returns metadata ids, names, categories and pin counts. Use this before placing "
        "a part when you are unsure of its exact id (e.g. query 'led', 'temperature sensor'). "
        "An empty query lists the first page of everything.",
        {
            "query": _STR,
            "limit": {"type": "integer", "minimum": 1, "maximum": 60},
        },
        [],
    ),
    _fn(
        "list_boards",
        "List supported board types and the boards currently placed on the canvas. "
        "Use this before add_board when choosing an Arduino, ESP32, Pico, STM32 or Pi.",
        {"query": _STR},
        [],
    ),
    _fn(
        "add_board",
        "Place a supported development board on the canvas. `type` must be a board kind "
        "returned by list_boards. Returns the board instance id; use that id for wires and board tools.",
        {"type": _STR, "x": _NUM, "y": _NUM},
        ["type", "x", "y"],
    ),
    _fn(
        "move_board",
        "Move a board instance on the canvas. Attached wires follow the board pins.",
        {"board_id": _STR, "x": _NUM, "y": _NUM},
        ["board_id", "x", "y"],
    ),
    _fn(
        "remove_board",
        "Remove a board from the canvas, including wires attached to it. This does not delete other boards.",
        {"board_id": _STR},
        ["board_id"],
    ),
    _fn(
        "set_active_board",
        "Select which placed board is active for editing, compiling and running code.",
        {"board_id": _STR},
        ["board_id"],
    ),
    _fn(
        "add_component",
        "Place a part on the canvas. `type` is the part's metadata id from list_parts "
        "(e.g. 'led', 'resistor', 'pushbutton'). Returns the new component id. "
        "Leave room around existing parts: coordinates are canvas pixels, origin top-left.",
        {
            "type": _STR,
            "x": _NUM,
            "y": _NUM,
            "properties": {"type": "object", "additionalProperties": True},
        },
        ["type", "x", "y"],
    ),
    _fn(
        "set_property",
        "Set one property of a placed component (e.g. an LED colour, resistor value or sensor setting).",
        {"component_id": _STR, "key": _STR, "value": {}},
        ["component_id", "key", "value"],
    ),
    _fn(
        "move_component",
        "Move a placed part to a new canvas position. Wires that touch it follow.",
        {"component_id": _STR, "x": _NUM, "y": _NUM},
        ["component_id", "x", "y"],
    ),
    _fn(
        "remove_component",
        "Remove a placed part and the wires attached to it.",
        {"component_id": _STR},
        ["component_id"],
    ),
    _fn(
        "add_wire",
        "Connect two part pins. Pin names are the part's pin names (e.g. 'anode', "
        "'cathode', 'GND', 'D13', 'A0'). Wires route around other parts automatically.",
        {
            "from_component_id": _STR,
            "from_pin": _STR,
            "to_component_id": _STR,
            "to_pin": _STR,
        },
        ["from_component_id", "from_pin", "to_component_id", "to_pin"],
    ),
    _fn(
        "remove_wire",
        "Delete one wire by id.",
        {"wire_id": _STR},
        ["wire_id"],
    ),
]

_SIM_TOOLS: list[dict[str, Any]] = [
    _fn(
        "control_button",
        "Press or release a pushbutton component on the canvas. The board's simulation should be running to observe the input in firmware.",
        {"component_id": _STR, "action": {"type": "string", "enum": ["press", "release"]}},
        ["component_id", "action"],
    ),
    _fn(
        "compile",
        "Compile the project's sketch for the active board. Returns success and any errors.",
        {},
        [],
    ),
    _fn(
        "start_simulation",
        "Start the simulation of the compiled project. Compile first if the sketch changed.",
        {},
        [],
    ),
    _fn(
        "stop_simulation",
        "Stop the running simulation.",
        {},
        [],
    ),
    _fn(
        "read_serial",
        "Return the latest serial monitor output.",
        {"max_chars": {"type": "integer", "minimum": 1, "maximum": 8000}},
        [],
    ),
    _fn(
        "write_serial",
        "Type into the board's serial input, as if the user typed on the Serial Monitor "
        "keyboard. Use this to answer a sketch that reads from Serial (e.g. a menu prompt). "
        "Set newline=false to send raw bytes without a trailing newline.",
        {"text": _STR, "newline": _BOOL},
        ["text"],
    ),
]

DRAW_TOOLS: list[dict[str, Any]] = _DRAW_TOOLS + _SIM_TOOLS

ACT_TOOLS: list[dict[str, Any]] = _DRAW_TOOLS + _SIM_TOOLS

TOOL_NAMES: frozenset[str] = frozenset(t["function"]["name"] for t in ACT_TOOLS)


def tools_for_mode(mode: str) -> list[dict[str, Any]] | None:
    """Draw gets authoring only, act gets everything, suggest is text only."""
    if mode == "act":
        return ACT_TOOLS
    if mode == "draw":
        return DRAW_TOOLS
    return None
