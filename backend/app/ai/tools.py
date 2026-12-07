"""Tool surface offered to the model, by assistant mode.

The backend only advertises the tools. The browser executes them against the
live editor (see frontend/src/components/assistant/assistantTools.ts) and sends
the results back as `tool` messages. Keep this list and the frontend executor
in sync: a tool name the executor does not know is reported back as an error.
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

ACT_TOOLS: list[dict[str, Any]] = [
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
        "add_component",
        "Place a part on the canvas. `type` is the part's metadata id (e.g. 'wokwi-led', 'wokwi-resistor'). Returns the new component id.",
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
        "Set one property of a placed part (e.g. an LED colour, a resistor value).",
        {"component_id": _STR, "key": _STR, "value": {}},
        ["component_id", "key", "value"],
    ),
    _fn(
        "remove_component",
        "Remove a placed part and the wires attached to it.",
        {"component_id": _STR},
        ["component_id"],
    ),
    _fn(
        "add_wire",
        "Connect two part pins. Pin names are the part's pin names (e.g. 'anode', 'cathode', 'GND', 'D13').",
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
]

TOOL_NAMES: frozenset[str] = frozenset(t["function"]["name"] for t in ACT_TOOLS)


def tools_for_mode(mode: str) -> list[dict[str, Any]] | None:
    """Act gets the tool surface. Suggest is text only."""
    if mode == "act":
        return ACT_TOOLS
    return None
