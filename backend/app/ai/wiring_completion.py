"""Conservative completion checks for newly-added simple two-pin components.

This is not an electrical audit. It reports missing saved wire endpoints for
LEDs and resistors, including deliberately unused parts, without claiming the
remaining connections are correct or that any simulation has run.
"""
from __future__ import annotations

import json
from typing import Any


def incomplete_new_parts(context: dict[str, Any], workspace: dict[str, Any]) -> list[dict[str, Any]]:
    project = context.get('project') if isinstance(context, dict) else None
    initial = project.get('components') if isinstance(project, dict) else None
    # If a legacy or malformed client did not send its starting component IDs,
    # do not misrepresent all existing parts as newly added.
    if not isinstance(initial, list):
        return []
    old_ids = {c['id'] for c in initial if isinstance(c, dict) and isinstance(c.get('id'), str)}
    try:
        components = json.loads(workspace.get('components_json', '[]'))
        wires = json.loads(workspace.get('wires_json', '[]'))
        if not isinstance(components, list) or not isinstance(wires, list):
            return []
    except (TypeError, ValueError):
        return []
    connected: set[tuple[str, str]] = set()
    for wire in wires:
        if not isinstance(wire, dict):
            continue
        for end in ('start', 'end'):
            endpoint = wire.get(end)
            if isinstance(endpoint, dict) and isinstance(endpoint.get('componentId'), str) and isinstance(endpoint.get('pinName'), str):
                connected.add((endpoint['componentId'], endpoint['pinName']))
    from .snapshot_tools import _is_resistor
    incomplete = []
    for component in components:
        if not isinstance(component, dict):
            continue
        part_id, kind = component.get('id'), component.get('metadataId')
        if not isinstance(part_id, str) or part_id in old_ids:
            continue
        expected = ('A', 'C') if kind == 'led' else ('1', '2') if _is_resistor(kind) else ()
        missing = [pin for pin in expected if (part_id, pin) not in connected]
        if missing:
            incomplete.append({'id': part_id, 'type': kind, 'missing_pins': missing})
    return incomplete
