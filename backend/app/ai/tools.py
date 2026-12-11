"""Tool surface offered to the model, by assistant mode.

The backend only advertises the tools. The browser executes them against the
live editor (see frontend/src/components/assistant/assistantTools.ts) and sends
the results back as `tool` messages. Keep this list and the frontend executor
in sync: a tool name the executor does not know is reported back as an error.

Only ``act`` gets a tool surface. Suggest is text only.

Act is gated: until the chat has a successful ``read_component_skill`` result,
the model is offered that one tool and nothing else, and any other tool call it
emits anyway is dropped by the server (see ``skill_read`` and routes.py). The
gate lives on the server so a prompt cannot talk the model around it.
"""

from __future__ import annotations

import json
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

def _object(properties: dict[str, Any], required: list[str]) -> dict[str, Any]:
    return {"type": "object", "properties": properties, "required": required, "additionalProperties": False}


_PROBE_LABEL = {"type": "string", "minLength": 1, "maxLength": 128}
_PROBE_ENDPOINT = {"anyOf": [
    _object({"component_id": _PROBE_LABEL, "pin": _PROBE_LABEL}, ["component_id", "pin"]),
    _object({"ground": {"type": "boolean", "enum": [True]}}, ["ground"]),
]}
_PROBE_PAIR = {"positive": _PROBE_ENDPOINT, "negative": _PROBE_ENDPOINT}
_PROBE_WINDOW = _object({
    "start_s": {"type": "number", "minimum": 0, "description": "Seconds from the analog simulation start."},
    "end_s": {"type": "number", "exclusiveMinimum": 0, "maximum": 2, "description": "Must exceed start_s."},
}, ["start_s", "end_s"])
_MAX_PROBE_STEP = {"type": "number", "exclusiveMinimum": 0, "description": "Optional transient maximum step in seconds. Finer steps may exceed the browser budget."}

# Tools that only touch the project (files, parts, wires).
_AUTHOR_TOOLS: list[dict[str, Any]] = [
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
        "Returns metadata ids, names, categories, pin counts and — where published — the "
        "electrical ratings (vMax volts, iMax amps, pMax watts). Use this before placing a "
        "part when you are unsure of its exact id (e.g. query 'led', 'temperature sensor'). "
        "An empty query lists the first page of everything. "
        "For power design, put the required numbers directly in the query (e.g. "
        "'n channel mosfet 100v 30a'): they are applied as minimum-rating filters, so an "
        "under-rated part is dropped rather than merely ranked lower. If no candidates meet all "
        "constraints, the tool returns unverified fallback candidates and says so; do not treat "
        "them as compliant. Ratings are catalogue hints, not proof: verify datasheets, operating "
        "conditions and margins. Narrow further with `category`.",
        {
            "query": _STR,
            "category": {
                "type": "string",
                "enum": [
                    "boards",
                    "sensors",
                    "displays",
                    "input",
                    "output",
                    "motors",
                    "communication",
                    "connectivity",
                    "passive",
                    "logic",
                    "analog",
                    "electromech",
                    "other",
                ],
                "description": "Optional category filter.",
            },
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
        "describe_part",
        "Read a part's registry entry before placing it: its pin count, category, every "
        "property with its type, default, allowed options and range, and electrical ratings "
        "(vMax/iMax/pMax) where published. Types describe accepted JSON values; scalar "
        "means a string, finite number, boolean or null (subject to options). "
        "Registry defaults are not simulation results. Use this to pick the right property keys "
        "and values (e.g. a resistor's 'value' and 'power' rating) before add_component. "
        "For power parts, confirm vMax exceeds the worst-case voltage you intend to apply.",
        {"type": _STR},
        ["type"],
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
        "Returns the stored properties as well. Leave room around existing parts: "
        "coordinates are canvas pixels, origin top-left.",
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
        "Connect two part pins. Pin names are exact and case-sensitive, as listed in the "
        "component skill (e.g. 'A' and 'C' on an LED, '13' and 'GND.1' on an Arduino Uno). "
        "Wires route around other parts automatically.",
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
        "read_live_measurements",
        "Read available simulated voltage, current and power for one placed component from the "
        "last published live electrical snapshot, without running another solve or changing the "
        "circuit. Use an actual component instance id from the current project context (not a "
        "catalogue type id). The snapshot may be unsolved, incomplete, failed, paused or stale; "
        "report unavailable values as unavailable, never as zero. Interpret AC/transient values "
        "only according to the returned measurement's labels and availability; do not assume an "
        "instantaneous value is RMS, peak, or average power. The periodic-rms mode means AC+DC "
        "RMS and mean power over the sampled capture window, not necessarily a common period "
        "for multiple frequencies. This is not electrical_check's "
        "preflight scenario and does not establish real-world electrical safety.",
        {"component_id": {"type": "string", "minLength": 1}},
        ["component_id"],
    ),
    _fn(
        "electrical_check",
        "Check a preflight snapshot of the live circuit and report available errors, warnings, "
        "wired pin voltages, resistor current/power, and spec misses. The snapshot forces some "
        "GPIOs high; it is not an exhaustive worst-case analysis, and the settled AC capture may "
        "omit startup spikes. Transient pin readings use RMS relative to ground, differential "
        "voltage specs use RMS of the pin difference, and resistor power is mean power when "
        "usable waveforms exist. If an AC transient is incomplete, targets are unmeasured rather "
        "than substituted with DC values; DC-only circuits use the operating point. Review "
        "simplified model warnings, missing direct SPICE mappings and "
        "unmeasured targets; a clean result does not prove real electrical safety. Run after "
        "wiring/values are set and each change. Review warnings rather than assuming a fault "
        "is absent merely because the simulator did not detect one.",
        {},
        [],
    ),
    _fn(
        "probe_voltage",
        "Read voltage between any two exact wired pins, or explicitly use {ground:true} for the ground reference. "
        "This is a read-only browser analog snapshot, not a capture of running firmware GPIO. "
        "Use dc for signed positive-minus-negative operating-point volts (no window or step). "
        "Other measurements require a transient window. RMS includes DC offset. "
        "An unresolved, stale or incomplete result is not zero and cannot verify a spec or physical safety.",
        {**_PROBE_PAIR, "measurement": {"type": "string", "enum": ["dc", "rms", "min", "max", "peak_abs", "peak_to_peak"]},
         "window": _PROBE_WINDOW, "max_step_s": _MAX_PROBE_STEP},
        ["positive", "negative", "measurement"],
    ),
    _fn(
        "inspect_waveform",
        "Inspect up to four voltage or branch-current time traces in a browser analog snapshot (no firmware GPIO). "
        "Use to examine startup, RMS, peak and ripple over a specified time window. Use a voltage-source or "
        "sense branch ID previously reported by electrical_check, or an ammeter's sense ID v_<component-id>_sense; "
        "do not guess currents on arbitrary wires. Current is signed from from_net to to_net. "
        "Frequency is estimated only if enough stable cycles are captured. Optional preview is display-only; "
        "statistics use the full capture. This does not verify real-world safety.",
        {"signals": {"type": "array", "minItems": 1, "maxItems": 4, "items": {"anyOf": [
            _object({"kind": {"type": "string", "enum": ["voltage"]}, **_PROBE_PAIR}, ["kind", "positive", "negative"]),
            _object({"kind": {"type": "string", "enum": ["branch_current"]}, "branch_id": _PROBE_LABEL}, ["kind", "branch_id"]),
        ]}}, "window": _PROBE_WINDOW, "max_step_s": _MAX_PROBE_STEP,
         "max_points_per_signal": {"type": "integer", "minimum": 0, "maximum": 256, "default": 0}},
        ["signals", "window"],
    ),
    _fn(
        "set_spec",
        "Set what the circuit must do, as measurable targets. Replaces the previous spec; pass an "
        "empty array to clear it. Each target needs a component_id and a quantity: 'voltage' "
        "(needs 'pin'; optional 'reference_pin' is another pin of the same component) or "
        "'current' / 'power' (resistors and the incandescent lamp). Give min, max or both. "
        "Voltage is pin minus reference_pin, or pin-to-ground when reference_pin is omitted. "
        "In transient mode voltage is the RMS of the simultaneous voltage difference, current "
        "is RMS and resistor power is mean power; DC voltage is the signed operating-point "
        "difference. electrical_check reports missed or unmeasured targets.",
        {
            "targets": {
                "type": "array",
                "maxItems": 20,
                "items": {
                    "type": "object",
                    "properties": {
                        "component_id": _STR,
                        "pin": _STR,
                        "reference_pin": {"type": "string", "description": "Optional reference pin on the same component for voltage; omitted means ground.", "minLength": 1},
                        "quantity": {"type": "string", "enum": ["voltage", "current", "power"]},
                        "min": _NUM,
                        "max": _NUM,
                        "label": _STR,
                    },
                    "required": ["component_id", "quantity"],
                    "additionalProperties": False,
                },
            },
        },
        ["targets"],
    ),
    _fn(
        "audit_wiring",
        "Inspect the live circuit after placing or wiring parts. The result includes every part's wired/unwired pins, required versus optional/NC pins, invalid or dangling endpoints, duplicate wires, multiple wires on a pin, blockers, warnings, and power/ground return-path gaps. Call this before claiming a circuit is finished. Resolve every blocker and rerun the audit after each hardware change. Connect all required power, ground/return, and signal pins needed by the design, but do not wire unused GPIOs, NC pins, or deliberately spare/optional pins merely to silence the audit. A clean wiring audit does not validate component ratings, thermal design, isolation, protection, or safety. Arrays are paginated; use section and next_offset to retrieve every blocker. Summary and complete cover the full circuit.",
        {"section": {"type": "string", "enum": ["all", "blockers", "warnings", "power_path_gaps", "invalid_endpoints", "duplicate_wires", "multi_wired_pins", "unconnected_parts", "parts", "boards"]},
         "offset": {"type": "integer", "minimum": 0}, "limit": {"type": "integer", "minimum": 1, "maximum": 100}},
        [],
    ),
]

# The library manager. Arduino-style boards install into the shared library
# cache and are declared on the active board (its compile scope). MicroPython
# boards copy the package's .py files into the board's file group instead.
_LIBRARY_TOOLS: list[dict[str, Any]] = [
    _fn(
        "search_libraries",
        "Search the library manager for a library the sketch needs, such as a sensor, display, "
        "or protocol driver. Use it whenever the project needs a library that is not already "
        "declared (see list_libraries). Arduino-style boards search the Arduino library index; "
        "MicroPython boards search the micropython-lib index. Pass the exact returned name to "
        "install_library. Search results are not verified for your board; check the summary and "
        "the compile result.",
        {"query": {"type": "string", "minLength": 1, "maxLength": 80}},
        ["query"],
    ),
    _fn(
        "list_libraries",
        "List the libraries already declared for the active board. On Arduino-style boards these "
        "scope the compile, so a library missing here will not be included in the build. "
        "Check this before install_library to avoid duplicates.",
        {},
        [],
    ),
    _fn(
        "install_library",
        "Install a library from the library index and declare it on the active board, so the next "
        "compile includes it. Pass the exact name from search_libraries, and a version only when the "
        "sketch needs that specific release. Installing a library that is already declared is safe. "
        "MicroPython boards: writes the package's .py files into the board's files; version is not "
        "supported there. ESP-IDF and Raspberry Pi boards do not use this manager. Blocked while the "
        "design is locked.",
        {"name": {"type": "string", "minLength": 1, "maxLength": 120}, "version": {"type": "string", "minLength": 1, "maxLength": 40}},
        ["name"],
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

SKILL_TOOL_NAME = "read_component_skill"

SKILL_TOOL: dict[str, Any] = _fn(
    SKILL_TOOL_NAME,
    "Read the component skill: how every part in the catalogue is wired, its pins, "
    "its properties, and how boards, wires, compile and the simulator work together. "
    "Call this once at the start of a chat, before any other tool. Its result is "
    "the reference for every other tool call.",
    {},
    [],
)

ACT_TOOLS: list[dict[str, Any]] = [SKILL_TOOL, *_AUTHOR_TOOLS, *_LIBRARY_TOOLS, *_SIM_TOOLS]

TOOL_NAMES: frozenset[str] = frozenset(t["function"]["name"] for t in ACT_TOOLS)


def tools_for_mode(mode: str, skill_read: bool) -> list[dict[str, Any]] | None:
    """Suggest is text only. Act is the skill tool alone until the skill is read."""
    if mode != "act":
        return None
    if skill_read:
        return ACT_TOOLS
    return [SKILL_TOOL]


def _is_success(content: Any) -> bool:
    """A tool result counts as a read only if it is not an error payload."""
    if not isinstance(content, str) or not content.strip():
        return False
    try:
        data = json.loads(content)
    except ValueError:
        return True
    if isinstance(data, dict) and (data.get("ok") is False or "error" in data):
        return False
    return True


def skill_read(messages: list[dict[str, Any]]) -> bool:
    """True when this chat holds a successful read_component_skill call and result."""
    pending: set[str] = set()
    for m in messages:
        if m.get("role") == "assistant":
            for call in m.get("tool_calls") or []:
                fn = call.get("function") or {}
                if fn.get("name") == SKILL_TOOL_NAME and call.get("id"):
                    pending.add(str(call["id"]))
        elif m.get("role") == "tool" and m.get("tool_call_id") in pending and _is_success(m.get("content")):
            return True
    return False
