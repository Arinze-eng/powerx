"""Browser session tools for Intermediary jobs.

Every tool here runs in the user's linked browser, never on the server. Each
entry declares a class:

- ``read`` runs automatically once a browser claims the step.
- ``write`` changes the browser session or drives a device. It is offered only
  after the user confirms that exact step in the browser, bound by ``args_digest``.

Anything not listed is refused before any wait starts. Arguments are validated
strictly: unknown keys, duplicate keys, non-finite numbers and bool-as-int are
all rejected. The schemas match the browser-side tools in ``tools.py``
(``_SIM_TOOLS``), with ``additionalProperties: false`` added for Intermediary.
See docs/assistant-browser-tool-allowlist.md.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re
from typing import Any

READ = "read"
WRITE = "write"
SESSION_KIND = "session_v1"

_COMPONENT_ID = r"^[A-Za-z0-9_.:-]{1,128}$"
_PRINTABLE_ASCII = re.compile(r"[ -~]+")

BROWSER_SESSION_TOOLS: dict[str, dict[str, Any]] = {
    "start_simulation": {
        "class": WRITE,
        "description": "Start the compiled project in the linked browser. Compile first if the sketch changed. "
                       "The browser asks the user to confirm this step before it runs.",
        "properties": {}, "required": [],
        "effect": "Start the compiled project's simulation in your linked browser.",
    },
    "stop_simulation": {
        "class": WRITE,
        "description": "Stop the running simulation in the linked browser. The browser asks the user to confirm this step.",
        "properties": {}, "required": [],
        "effect": "Stop the running simulation in your linked browser.",
    },
    "read_serial": {
        "class": READ,
        "description": "Return the latest serial monitor output from the linked browser. This only reads the buffer.",
        "properties": {"max_chars": {"type": "integer", "minimum": 1, "maximum": 8000}},
        "required": [],
        "effect": "Read the serial output buffer. Nothing is changed.",
    },
    "write_serial": {
        "class": WRITE,
        "description": "Type ASCII text into the serial input of a running simulation in the linked browser. "
                       "The browser asks the user to confirm this step before it runs.",
        "properties": {
            "text": {"type": "string", "minLength": 1, "maxLength": 512, "pattern": r"^[ -~]+$"},
            "newline": {"type": "boolean"},
        },
        "required": ["text"],
        "effect": "Type this text into the serial input of the running simulation.",
    },
    "control_button": {
        "class": WRITE,
        "description": "Press or release a pushbutton component on the canvas of the linked browser. "
                       "The browser asks the user to confirm this step before it runs.",
        "properties": {
            "component_id": {"type": "string", "minLength": 1, "maxLength": 128, "pattern": _COMPONENT_ID},
            "action": {"type": "string", "enum": ["press", "release"]},
        },
        "required": ["component_id", "action"],
        "effect": "Press or release this pushbutton on the canvas.",
    },
}

SESSION_TOOL_NAMES = frozenset(BROWSER_SESSION_TOOLS)


def tool_class(name: str) -> str | None:
    spec = BROWSER_SESSION_TOOLS.get(name)
    return spec["class"] if spec else None


def _unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate field")
    return obj


def _non_finite(_):
    raise ValueError("Non-finite number")


def _is_int(value, low, high) -> bool:
    return type(value) is int and low <= value <= high


def _valid_value(name: str, key: str, value) -> bool:
    if name == "read_serial":
        return key == "max_chars" and _is_int(value, 1, 8000)
    if name == "write_serial":
        if key == "text":
            return isinstance(value, str) and 1 <= len(value) <= 512 and _PRINTABLE_ASCII.fullmatch(value) is not None
        return key == "newline" and type(value) is bool
    if name == "control_button":
        if key == "component_id":
            return isinstance(value, str) and re.fullmatch(_COMPONENT_ID, value) is not None
        return key == "action" and value in {"press", "release"}
    return False


def validate_arguments(name: str, args) -> dict[str, Any] | None:
    """Return the validated arguments for a registry tool, or None when refused."""
    spec = BROWSER_SESSION_TOOLS.get(name)
    if spec is None or not isinstance(args, dict):
        return None
    if args.keys() - spec["properties"].keys() or any(key not in args for key in spec["required"]):
        return None
    if any(not _valid_value(name, key, value) for key, value in args.items()):
        return None
    return args


def parse_arguments(name: str, arguments) -> dict[str, Any] | None:
    """Parse a model tool-call argument string strictly. None means refused."""
    if name not in BROWSER_SESSION_TOOLS or not isinstance(arguments, str) or len(arguments) > 4096:
        return None
    try:
        args = json.loads(arguments, object_pairs_hook=_unique_object, parse_constant=_non_finite)
    except (ValueError, TypeError, RecursionError):
        return None
    return validate_arguments(name, args)


def args_digest(args: dict[str, Any]) -> str:
    """Digest that binds a write confirm to the exact arguments shown to the user."""
    canonical = json.dumps(args, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def session_tool_definitions() -> list[dict[str, Any]]:
    """Model-facing definitions for Intermediary act mode."""
    return [{"type": "function", "function": {
        "name": name,
        "description": spec["description"],
        "parameters": {"type": "object", "properties": copy.deepcopy(spec["properties"]),
                       "required": list(spec["required"]), "additionalProperties": False},
    }} for name, spec in BROWSER_SESSION_TOOLS.items()]


def registry_fixture() -> dict[str, dict[str, str]]:
    """Name, class and kind of every tool. Shared with the frontend drift guard."""
    return {name: {"class": spec["class"], "kind": SESSION_KIND} for name, spec in BROWSER_SESSION_TOOLS.items()}
