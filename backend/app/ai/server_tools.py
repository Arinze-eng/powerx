"""Tools available to an offline server assistant job.

The live editor exposes simulation, serial, electrical measurements, and other tools
that require a browser. Do not offer them to a model that cannot execute them.
"""
from __future__ import annotations

import copy
from typing import Any

from .tools import SKILL_TOOL_NAME, tools_for_mode
from .worker_role import esp32_uart_enabled, external_tools_enabled

SERVER_TOOL_NAMES = frozenset({
    SKILL_TOOL_NAME, 'read_file', 'write_file', 'list_parts', 'list_boards',
    'describe_part', 'add_board', 'move_board', 'remove_board',
    'set_active_board', 'add_component', 'set_property', 'move_component', 'list_libraries',
    'remove_component', 'add_wire', 'remove_wire', 'audit_wiring', 'compile',
})


def server_tools_for_mode(mode: str, skill_read: bool) -> list[dict[str, Any]] | None:
    tools = tools_for_mode(mode, skill_read)
    if tools is None:
        return None
    external = external_tools_enabled()
    available = [copy.deepcopy(tool) for tool in tools if tool['function']['name'] in SERVER_TOOL_NAMES
                 or (external and tool['function']['name'] == 'search_libraries')]
    for tool in available:
        if tool['function']['name'] == 'compile':
            tool['function']['description'] = (
                'Compile the active saved board sketch with the editor’s server Arduino compiler: '
                'Uno/Nano/Mega, ATtiny85 and Pico/Pico W (requires installed cores). '
                'Custom-chip programs are excluded, not compiled. Linux Raspberry Pi .py files receive host CPython '
                'syntax compilation only. No execution, simulation, import/runtime check or '
                'downloadable firmware. MicroPython is unsupported.' + (
                    ' The external board worker also compiles classic ESP32 DevKit, ESP32-S3 and ESP32-C3 using the selected ESP32 compiler.'
                    if external else ' ESP32 requires a separately configured external worker.'))
        elif tool['function']['name'] == 'search_libraries':
            tool['function']['description'] = (
                'Search the prebuilt Arduino library catalogue on the dedicated worker. This does not install libraries '
                'or guarantee board compatibility. No live network search or MicroPython index is used.'
            )
        elif tool['function']['name'] == 'list_libraries':
            tool['function']['description'] = (
                'List the library declarations for the active saved board. The shared compiler resolves that manifest; this tool does not install libraries.'
            )
        elif tool['function']['name'] == 'audit_wiring':
            tool['function']['parameters'] = {'type': 'object', 'properties': {}, 'required': [], 'additionalProperties': False}
            tool['function']['description'] = (
                'Inspect saved wire endpoints for missing or ambiguous parts, duplicates, '
                'and unwired LED and resistor pins. This is a structural snapshot check only. '
                'It does not validate all pins, electrical connectivity, voltage, or safety.'
            )
    if esp32_uart_enabled() and mode == 'act' and skill_read:
        available.append({'type': 'function', 'function': {
            'name': 'simulate_firmware',
            'description': ('Compile the current classic ESP32 DevKit snapshot and observe its UART in a bounded headless emulator run. '
                            'No browser is needed. This does not simulate the connected circuit, GPIO wiring, or network.'),
            'parameters': {'type': 'object', 'properties': {
                'seconds': {'type': 'integer', 'minimum': 1, 'maximum': 10},
            }, 'required': [], 'additionalProperties': False},
        }})
    return available


def server_allowed_tool_names(mode: str, skill_read: bool) -> frozenset[str]:
    return frozenset(tool['function']['name'] for tool in (server_tools_for_mode(mode, skill_read) or []))
