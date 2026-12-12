"""Tools available to server-run assistant jobs.

Only Intermediary jobs can request a live browser simulation. Their simulation
and serial observations come from the browser, not dedicated worker simulators.
"""
from __future__ import annotations

import copy
from typing import Any

from .browser_tools import session_tool_definitions
from .tools import SKILL_TOOL_NAME, tools_for_mode
from .worker_role import (ANALOG_SNAPSHOT_OPERATIONS, SAVED_UNO_OPERATIONS, analog_snapshot_enabled, avr_session_enabled,
                          esp32_uart_enabled, external_tools_enabled, offline_library_install_enabled, resistive_cosim_enabled, saved_uno_cosim_enabled)

SERVER_TOOL_NAMES = frozenset({
    SKILL_TOOL_NAME, 'read_file', 'write_file', 'list_parts', 'list_boards',
    'describe_part', 'add_board', 'move_board', 'remove_board',
    'set_active_board', 'add_component', 'set_property', 'move_component', 'list_libraries',
    'remove_component', 'add_wire', 'remove_wire', 'audit_wiring', 'compile',
})


BROWSER_SIMULATION_TOOL_NAME = 'run_browser_simulation'


def server_tools_for_mode(mode: str, skill_read: bool, intermediary: bool = False,
                          browser_session_tools: bool = False) -> list[dict[str, Any]] | None:
    tools = tools_for_mode(mode, skill_read)
    if tools is None:
        return None
    external = external_tools_enabled()
    library_activation = offline_library_install_enabled()
    available = [copy.deepcopy(tool) for tool in tools if tool['function']['name'] in SERVER_TOOL_NAMES
                 or (intermediary and tool['function']['name'] in {'read_live_measurements', 'probe_voltage', 'inspect_waveform'})
                 or (external and tool['function']['name'] == 'search_libraries')
                 or (library_activation and tool['function']['name'] == 'install_library')
                 or (not intermediary and analog_snapshot_enabled() and tool['function']['name'] in ANALOG_SNAPSHOT_OPERATIONS)
                 or (not intermediary and avr_session_enabled() and tool['function']['name'] in SAVED_UNO_OPERATIONS)]
    for tool in available:
        name = tool['function']['name']
        if intermediary and name in {'probe_voltage', 'inspect_waveform'}:
            tool['function']['description'] += (' Runs a dedicated browser ngspice worker on the current saved snapshot; '
                'the report is unverified and excludes firmware GPIO. It is not a safety check.')
        elif intermediary and name in {'list_parts', 'list_boards', 'describe_part', 'read_live_measurements'}:
            params = tool['function']['parameters']
            params['additionalProperties'] = False
            if name in {'list_parts', 'list_boards'}:
                params['properties']['query'].update({'maxLength': 160, 'pattern': r'^[A-Za-z0-9 ._+/%-]*$'})
            else:
                key = 'type' if name == 'describe_part' else 'component_id'
                params['properties'][key].update({'minLength': 1, 'maxLength': 128,
                                                   'pattern': r'^[A-Za-z0-9_.:-]+$'})
            if name == 'read_live_measurements':
                tool['function']['description'] += ' This parks the job for an unverified browser report; it does not run a solve.'
        elif name in SAVED_UNO_OPERATIONS:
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
                    if external and not intermediary else '') + (
                    ' In Intermediary mode, ESP32 Arduino boards are compiled only by a linked browser GitHub Actions handoff: '
                    'it runs no simulation and waits for a linked browser to run it.'
                    if intermediary else ('' if external else ' ESP32 requires a separately configured external worker.')))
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
    if intermediary:
        if mode == 'act' and skill_read:
            # Session reads and confirmed writes run in the linked browser. Not the saved-Uno set.
            if browser_session_tools:
                available.extend(session_tool_definitions())
            available.append({'type': 'function', 'function': {
                'name': BROWSER_SIMULATION_TOOL_NAME,
                'description': ('Request a basic, bounded run and serial observation in the live browser for the active Arduino Uno, Nano, or Mega. Other boards, including ESP32, are not supported. '
                                'The job waits for a linked browser to run it, up to 24 hours; the user can cancel. '
                                'Returns serial observations only: no electrical measurements, interactive controls, '
                                'or proof of correctness or safety.'),
                'parameters': {'type': 'object', 'properties': {
                    'seconds': {'type': 'integer', 'minimum': 1, 'maximum': 10},
                }, 'required': [], 'additionalProperties': False},
            }})
        return available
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


def server_allowed_tool_names(mode: str, skill_read: bool, intermediary: bool = False,
                              browser_session_tools: bool = False) -> frozenset[str]:
    return frozenset(tool['function']['name'] for tool in (
        server_tools_for_mode(mode, skill_read, intermediary, browser_session_tools) or []))
