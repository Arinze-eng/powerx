"""Tools available to an offline server assistant job.

The live editor exposes simulation, serial, electrical measurements, and other tools
that require a browser. Do not offer them to a model that cannot execute them.
"""
from __future__ import annotations

import copy
from typing import Any

from .tools import SKILL_TOOL_NAME, tools_for_mode
from .worker_role import (ANALOG_SNAPSHOT_OPERATIONS, SAVED_UNO_OPERATIONS, analog_snapshot_enabled, avr_session_enabled,
                          esp32_uart_enabled, external_tools_enabled, offline_library_install_enabled, resistive_cosim_enabled, saved_uno_cosim_enabled)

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
    library_activation = offline_library_install_enabled()
    available = [copy.deepcopy(tool) for tool in tools if tool['function']['name'] in SERVER_TOOL_NAMES
                 or (external and tool['function']['name'] == 'search_libraries')
                 or (library_activation and tool['function']['name'] == 'install_library')
                 or (analog_snapshot_enabled() and tool['function']['name'] in ANALOG_SNAPSHOT_OPERATIONS)
                 or (avr_session_enabled() and tool['function']['name'] in SAVED_UNO_OPERATIONS)]
    for tool in available:
        name = tool['function']['name']
        if name in SAVED_UNO_OPERATIONS:
            fn = tool['function']
            if saved_uno_cosim_enabled():
                overview = ('Saved Uno co-simulation on the dedicated worker. Supports direct D2–D13 LED/series-resistor '
                            'branches and an optional INPUT_PULLUP button wired to GND. Returns modeled ngspice DC '
                            'LED current, diode voltage and button input; not live editor, brightness or safety validation. ')
                action = {
                    'start_simulation': 'Compile the saved sketch, freeze the circuit, start the session and advance 20 guest ms.',
                    'stop_simulation': 'Stop and destroy the job/lease-scoped session.',
                    'read_serial': ('Advance by advance_ms guest ms (default 20, use 0 to observe without advancing); '
                                    'return UART0 history, latest DC readings and bounded sampled transitions.'),
                    'write_serial': 'Send ASCII to the guest UART0 and advance 20 guest ms.',
                    'control_button': 'Press or release the saved button by ID and advance 20 guest ms.',
                }[name]
                fn['description'] = overview + action
                if name == 'read_serial':
                    fn['parameters']['properties']['advance_ms'] = {'type': 'integer', 'minimum': 0, 'maximum': 1000}
            else:
                fn['description'] = (
                    'Background saved Uno fixture only: one unpressed pushbutton directly between D2 and GND; no other components or wiring. '
                    'D2 is forced HIGH when released and LOW when pressed, not a floating-input or electrical model. '
                    'Time advances 20ms per command, not continuously; session is job/lease-scoped and expires. '
                    'The firmware and circuit are frozen at start. Unsupported circuits fail. ' + fn['description'])
            fn['parameters']['additionalProperties'] = False
        elif name in ANALOG_SNAPSHOT_OPERATIONS:
            fn = tool['function']
            fn['description'] = (fn['description'].replace('the live circuit', 'the saved circuit')
                                 .replace('browser analog snapshot', 'offline analog snapshot'))
            if name == 'set_spec':
                fn['description'] += ' Targets are scoped to this background job and do not update the live editor.'
            if name == 'inspect_waveform':
                fn['description'] = fn['description'].replace('previously reported by electrical_check',
                    'previously reported by electrical_check (forced-GPIO branches are not available here)')
        elif name == 'compile':
            tool['function']['description'] = (
                'Compile the active saved board sketch with the editor’s server Arduino compiler: '
                'Uno/Nano/Mega, ATtiny85 and Pico/Pico W (requires installed cores). '
                'Custom-chip programs are excluded, not compiled. Linux Raspberry Pi .py files receive host CPython '
                'syntax compilation only. No execution, simulation, import/runtime check or '
                'downloadable firmware. MicroPython is unsupported.' + (
                    ' The external board worker also compiles classic ESP32 DevKit, ESP32-S3 and ESP32-C3 using the selected ESP32 compiler.'
                    if external else ' ESP32 requires a separately configured external worker.'))
        elif tool['function']['name'] == 'install_library':
            tool['function']['description'] = (
                'Activate vetted offline libraries for the active board. Arduino supports AVR/Pico and ESP32 via verified local compiler and entitlement; Arduino GitHub Actions and ESP-IDF activation are unsupported. MicroPython source installation supports Pico/Pico W and classic ESP32 (esp32) with a separately provisioned cache and board-vetted packages. No downloads or MicroPython runtime checks; compile or test for compatibility.')
            tool['function']['parameters']['additionalProperties'] = False
        elif tool['function']['name'] == 'search_libraries':
            tool['function']['description'] = (
                'Search the active board language catalogue on the dedicated worker. MicroPython needs a separate vetted cache. This does not install libraries or guarantee compatibility. No live network search is used.' + (
                    ' Only vetted catalogue entries are returned when offline activation is configured; cache availability is checked separately.' if library_activation else '')
            )
        elif tool['function']['name'] == 'list_libraries':
            tool['function']['description'] = (
                'List Arduino declarations or Python files on the active board; this does not verify compatibility.'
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
    if avr_session_enabled() and mode == 'act' and skill_read:
        available.append({'type': 'function', 'function': {
            'name': 'avr_session',
            'description': ('Dedicated Arduino Uno fixture only: start builds the saved active Uno sketch; stop destroys it. '
                            'Use button for an ideal active-low button on D2, write_serial for ASCII UART0 RX, '
                            'and read_serial to advance and observe UART0 TX. Every action returns newly observed output. '
                            'Guest time advances only on commands; the build is frozen until stopped. '
                            'No canvas wiring, peripherals, measurements, or other boards are simulated.'),
            'parameters': {'type': 'object', 'properties': {
                'action': {'type': 'string', 'enum': ['start', 'stop', 'button', 'read_serial', 'write_serial']},
                'pressed': {'type': 'boolean', 'description': 'Required only for button.'},
                'text': {'type': 'string', 'minLength': 1, 'maxLength': 128,
                         'description': 'Required only for write_serial. ASCII; include an explicit newline if wanted.'},
                'advance_ms': {'type': 'integer', 'minimum': 0, 'maximum': 250,
                               'description': 'Only for button/read_serial/write_serial; defaults to 20 guest ms.'},
            }, 'required': ['action'], 'additionalProperties': False},
        }})
    if resistive_cosim_enabled() and mode == 'act' and skill_read:
        pin = {'type': 'object', 'properties': {'componentId': {'type': 'string'},
               'pinName': {'type': 'string'}}, 'required': ['componentId', 'pinName'], 'additionalProperties': False}
        available.append({'type': 'function', 'function': {
            'name': 'simulate_uno_resistive',
            'description': ('Experimental, finite Uno/resistor sampled DC co-simulation of the saved sketch and wiring. '
                            'Compiles afresh and returns one modeled differential voltage after 1-20 ms. '
                            'Not live measurements, interactive simulation, PWM/waveform, other components or safety verification.'),
            'parameters': {'type': 'object', 'properties': {
                'milliseconds': {'type': 'integer', 'minimum': 1, 'maximum': 20},
                'probe': {'type': 'object', 'properties': {'positive': pin, 'negative': pin},
                          'required': ['positive', 'negative'], 'additionalProperties': False},
            }, 'required': ['milliseconds', 'probe'], 'additionalProperties': False},
        }})
    return available


def server_allowed_tool_names(mode: str, skill_read: bool) -> frozenset[str]:
    return frozenset(tool['function']['name'] for tool in (server_tools_for_mode(mode, skill_read) or []))
