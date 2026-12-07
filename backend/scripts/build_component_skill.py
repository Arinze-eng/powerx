#!/usr/bin/env python3
"""Build the assistant's component skill (backend/app/ai/skills/component_skill.txt).

The skill is the reference the model reads once per chat (GET /api/assistant/skill)
before it calls any act tool. It must cover every part in the catalogue and every
board kind, with the pin names the editor really uses, so add_wire can succeed on
the first try.

Inputs come from two places:

  * frontend/public/components-metadata.json: ids, names, categories,
    descriptions and property schemas.
  * A pin dump written by the opt-in vitest in
    frontend/src/__tests__/component-pin-dump.test.ts:

        POWERX_DUMP_DIR=/tmp/pins npx vitest run src/__tests__/component-pin-dump.test.ts
        python3 backend/scripts/build_component_skill.py --pins-dir /tmp/pins

The output is committed, so the server does not need the dump or the frontend
at runtime. Re-run this after the catalogue or a board's pins change.

Exit status is 1 if any catalogue part or defined board is missing from the
output, so a stale skill cannot ship silently.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections import OrderedDict
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
BACKEND = HERE.parent
REPO = BACKEND.parent
DEFAULT_METADATA = REPO / "frontend" / "public" / "components-metadata.json"
DEFAULT_OUT = BACKEND / "app" / "ai" / "skills" / "component_skill.txt"

# Pin lists longer than this are grouped by naming pattern (breadboards have ~830).
PIN_LIST_LIMIT = 100
PART_DESC_CAP = 180
PROP_DESC_CAP = 110

CATEGORY_ORDER = [
    "boards", "input", "output", "displays", "sensors", "sensor", "motors",
    "electromech", "logic", "analog", "passive", "other",
]

RULES = """POWERX COMPONENT SKILL

Read this once per chat, before any other assistant tool. It is the reference for
add_board, add_component, set_property, add_wire, compile, the simulator and serial.
Pin names are exact and case-sensitive. Use the names listed here.

HOW A BUILD GOES
1. list_boards: see the supported board kinds (the ids below) and what is already placed.
2. add_board {type, x, y}: place a board. It becomes the active board. The returned id
   is the board's component id for every wire and board tool.
3. list_parts {query}: find a part's id when unsure. add_component {type, x, y,
   properties?} places it. The returned id is the part's component id.
4. set_property {component_id, key, value}: change one property after placing.
   Boolean values are true/false, numbers are numbers, select values must be one of
   the listed options.
5. add_wire {from_component_id, from_pin, to_component_id, to_pin}: connect two pins.
   For a board, component id is the board id from add_board. Wires route around parts.
6. write_file {path, content}: write the sketch for the ACTIVE board. The file name
   depends on the board's language (see SKETCH FILES).
7. compile: returns success and errors. Fix every error before starting.
8. start_simulation, then read_serial to check the output. Use stop_simulation to end it.

COORDINATES
- Canvas pixels, origin top-left, y grows downward. Boards are large (see sizes in the
  board list), so place the board first, then parts around it. Keep parts apart by about
  100 px. Use move_component or move_board to rearrange.
- rotation is a property in degrees, and is rounded to the nearest 90 (0, 90, 180, 270).

WIRING RULES
- Use pin names exactly as listed for the part or board. Arduino digital pins are "2"
  to "13", analog "A0" to "A5", power "5V", "3.3V", "VIN", ground "GND.1" and so on.
- An LED needs a current-limiting resistor in series. Typical wiring: MCU pin to resistor,
  resistor to LED anode, LED cathode to GND.
- A pushbutton is a two-terminal switch: one side to the pin, the other to GND, with
  INPUT_PULLUP in the sketch (or a pull-down resistor).
- Board ground pins are shared. Connect every part's ground to a GND pin of the same board.
- Pins that are not on the list do not exist. A pin that fails add_wire lists the real
  pins in its error. Use that list.

BREADBOARDS
- breadboard: 830 holes. Rails tp.1 to tp.50, tn.1 to tn.50, bp.1 to bp.50 and
  bn.1 to bn.50. Columns 1 to 63 in rows a to e (suffix t) and rows f to j (suffix b).
- breadboard-mini: 170 holes. Columns 1 to 17, rows a to e (t) and f to j (b). No rails.
- On a standard breadboard the five holes in one column half (1t.a to 1t.e) are one strip.

SKETCH FILES (write_file path, for the active board)
- Arduino, ESP32, STM32 in C++ (the default): sketch.ino.
- MicroPython boards: main.py.
- ESP-IDF boards: main.c.
- Raspberry Pi (Linux, Python): script.py.
- list_boards returns each board's language field. Match it.

SIMULATOR AND SERIAL
- control_button {component_id, action: press|release} works on a mounted pushbutton
  while the simulation runs.
- read_serial returns the latest output of the board's serial monitor.
- write_serial types into the serial input. It needs a running simulation.
- A compile error is a fact to report, not a success. Do not claim the circuit works
  until compile succeeded and read_serial shows the expected output.

BOARD KINDS
Use the id in the brackets as add_board.type. Pins are in the order the editor reports them.
"""


def _load(path: Path) -> Any:
    with path.open(encoding="utf-8") as f:
        return json.load(f)


def _shape(name: str) -> str:
    """Collapse digits so 1t.a and 2t.a share a pattern."""
    return re.sub(r"\d+", "N", name)


def _pin_text(pins: list[str]) -> str:
    if not pins:
        return "none listed"
    if len(pins) <= PIN_LIST_LIMIT:
        return ", ".join(pins)
    groups: "OrderedDict[str, list[str]]" = OrderedDict()
    for name in pins:
        groups.setdefault(_shape(name), []).append(name)
    parts = []
    for members in groups.values():
        first, last = members[0], members[-1]
        span = first if len(members) == 1 else f"{first} to {last}"
        parts.append(f"{span} ({len(members)})")
    return f"{len(pins)} pins in groups: " + "; ".join(parts)


def _clip(text: str, cap: int) -> str:
    text = " ".join((text or "").split())
    if len(text) <= cap:
        return text
    cut = text[: cap - 1].rsplit(" ", 1)[0]
    return cut.rstrip(",;:") + "…"


def _default_text(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, dict):
        return f"map of {len(value)} keys"
    if isinstance(value, list):
        return f"list of {len(value)}"
    return "" if value is None else str(value)


def _prop_line(prop: dict[str, Any]) -> str:
    bits = [str(prop.get("type", "string"))]
    if "defaultValue" in prop:
        bits.append(f"default {_default_text(prop['defaultValue'])}")
    if prop.get("options"):
        bits.append("one of " + "|".join(str(o) for o in prop["options"]))
    if "min" in prop or "max" in prop:
        lo = prop.get("min", "")
        hi = prop.get("max", "")
        bits.append(f"range {lo}..{hi}")
    head = f"{prop['name']} ({', '.join(bits)})"
    desc = _clip(prop.get("description") or "", PROP_DESC_CAP)
    return f"{head}: {desc}" if desc else head


def _part_block(meta: dict[str, Any], pins: list[str] | None) -> str:
    lines = [f"- {meta['id']} | {meta.get('name', meta['id'])} | {meta.get('category', 'other')}"]
    desc = _clip(meta.get("description") or "", PART_DESC_CAP)
    if desc:
        lines.append(f"  {desc}")
    lines.append(f"  pins: {_pin_text(pins or [])}")
    props = meta.get("properties") or []
    if props:
        lines.append("  properties:")
        for prop in props:
            lines.append(f"    - {_prop_line(prop)}")
    else:
        lines.append("  properties: none")
    return "\n".join(lines)


def _board_block(kind: str, info: dict[str, Any]) -> str:
    label = info.get("label") or kind
    size = info.get("size") or {}
    dims = f", {size['w']}x{size['h']} px" if size.get("w") and size.get("h") else ""
    head = f"- {kind} | {label}{dims}"
    if not info.get("defined") or not info.get("pins"):
        note = (
            "Linux board with no GPIO pins in the editor: nothing to wire. Place it only when "
            "the user asks for this board."
        )
        return f"{head}\n  {note}"
    return f"{head}\n  pins: {_pin_text(info['pins'])}"


def build(pins: dict[str, Any], boards: dict[str, Any], metadata: list[dict[str, Any]]) -> tuple[str, list[str]]:
    """Return the skill text and a list of coverage problems (empty when complete)."""
    problems: list[str] = []
    ids = [m["id"] for m in metadata]
    if len(ids) != len(set(ids)):
        problems.append("duplicate part ids in the catalogue")

    for meta in metadata:
        if meta["id"] not in pins:
            problems.append(f"no pin dump for part {meta['id']}")
        elif "error" in pins[meta["id"]]:
            problems.append(f"pin dump failed for part {meta['id']}: {pins[meta['id']]['error']}")

    for kind, info in boards.items():
        if info.get("error"):
            problems.append(f"pin dump failed for board {kind}: {info['error']}")

    order = {c: i for i, c in enumerate(CATEGORY_ORDER)}
    by_cat = sorted(metadata, key=lambda m: (order.get(m.get("category", "other"), len(order)), m["id"]))

    out: list[str] = [RULES.rstrip(), ""]
    for kind, info in boards.items():
        out.append(_board_block(kind, info))
    out.append("")
    out.append(
        f"PARTS ({len(metadata)})\n"
        "Format: id | name | category, then the description, pins and properties. "
        "Use the id as add_component.type. Pins are the names to pass to add_wire.\n"
    )
    for meta in by_cat:
        entry = pins.get(meta["id"], {})
        out.append(_part_block(meta, entry.get("pins")))
    return "\n".join(out).rstrip() + "\n", problems


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pins-dir", required=True, help="directory with pins.json and board-pins.json")
    ap.add_argument("--metadata", default=str(DEFAULT_METADATA), help="components-metadata.json")
    ap.add_argument("--out", default=str(DEFAULT_OUT), help="output skill file")
    args = ap.parse_args(argv)

    pins_dir = Path(args.pins_dir)
    pins = _load(pins_dir / "pins.json")
    boards = _load(pins_dir / "board-pins.json")
    metadata = _load(Path(args.metadata))["components"]

    text, problems = build(pins, boards, metadata)
    if problems:
        for p in problems:
            print(f"[component-skill] {p}", file=sys.stderr)
        print(f"[component-skill] refusing to write {args.out}: {len(problems)} problem(s)", file=sys.stderr)
        return 1

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(out.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, out)
    print(f"[component-skill] wrote {out} ({len(text)} chars, {len(metadata)} parts, {len(boards)} boards)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
