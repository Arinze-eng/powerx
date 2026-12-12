from app.ai.browser_tools import SESSION_TOOL_NAMES
from app.ai.tools import tools_for_mode
from app.ai.server_tools import server_allowed_tool_names, server_tools_for_mode


def test_server_only_advertises_offline_tools_and_respects_skill_gate():
    assert server_tools_for_mode('suggest', True) is None
    assert server_allowed_tool_names('act', False) == {'read_component_skill'}
    names = server_allowed_tool_names('act', True)
    assert {'read_component_skill', 'add_component', 'add_wire', 'compile', 'write_file', 'audit_wiring'} <= names
    assert not names.intersection({'electrical_check', 'start_simulation',
                                   'stop_simulation', 'read_serial', 'write_serial',
                                   'control_button', 'set_spec', 'probe_voltage', 'inspect_waveform'})


def test_intermediary_only_offers_bounded_browser_simulation_after_skill(monkeypatch):
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_ARDUINO_LIBRARY_CATALOGUE', '/test/catalogue')
    for flag in ('ESP32_UART', 'AVR_SESSION', 'SAVED_UNO_COSIM', 'ANALOG_SNAPSHOT', 'UNO_RESISTIVE_COSIM'):
        monkeypatch.setenv(f'POWERX_AI_{flag}', '1')

    assert server_tools_for_mode('suggest', True, intermediary=True) is None
    assert server_allowed_tool_names('suggest', True, intermediary=True) == set()
    assert server_allowed_tool_names('act', False, intermediary=True) == {'read_component_skill'}
    server_names = server_allowed_tool_names('act', True)
    server_only = {
        'simulate_firmware', 'avr_session', 'simulate_uno_resistive',
        'start_simulation', 'stop_simulation', 'read_serial', 'write_serial', 'control_button',
        'electrical_check', 'probe_voltage', 'inspect_waveform', 'set_spec',
    }
    assert server_only <= server_names
    assert not server_allowed_tool_names('act', True, intermediary=True).intersection(SESSION_TOOL_NAMES)
    assert {'compile', 'install_library', 'search_libraries', 'audit_wiring'} <= server_names
    assert 'run_browser_simulation' not in server_names
    tools = {t['function']['name']: t['function'] for t in server_tools_for_mode(
        'act', True, intermediary=True, browser_session_tools=True)}
    assert tools.keys() == server_allowed_tool_names(
        'act', True, intermediary=True, browser_session_tools=True)
    assert tools.keys() == (server_names - server_only) | {'run_browser_simulation', 'read_live_measurements', 'probe_voltage', 'inspect_waveform'} | SESSION_TOOL_NAMES
    assert all(tools[name]['parameters']['additionalProperties'] is False for name in SESSION_TOOL_NAMES)
    live = tools['read_live_measurements']['parameters']
    assert live['required'] == ['component_id'] and live['additionalProperties'] is False
    assert live['properties']['component_id']['maxLength'] == 128
    browser_sim = tools['run_browser_simulation']
    assert browser_sim['parameters'] == {
        'type': 'object', 'properties': {'seconds': {'type': 'integer', 'minimum': 1, 'maximum': 10}},
        'required': [], 'additionalProperties': False,
    }
    assert 'live browser' in browser_sim['description']
    assert 'waits for a linked browser' in browser_sim['description']
    assert 'serial observations only' in browser_sim['description']
    assert 'proof' in browser_sim['description']


def test_snapshot_audit_reports_dangling_duplicates_and_unwired_pins_without_editing():
    import copy
    import json

    from app.ai.snapshot_tools import execute_tool

    def end(item, pin):
        return {'componentId': item, 'pinName': pin}

    ws = {
        'boards_json': json.dumps([{'id': 'uno'}]),
        'components_json': json.dumps([{'id': 'light', 'metadataId': 'led'}]),
        'wires_json': json.dumps([
            {'start': end('uno', '13'), 'end': end('light', 'A')},
            {'start': end('light', 'A'), 'end': end('uno', '13')},
            {'start': end('deleted', 'GND'), 'end': end('light', 'C')},
        ]),
    }
    before = copy.deepcopy(ws)
    result = execute_tool('audit_wiring', '{}', ws)
    assert result['ok']
    assert result['data']['issues'] == [
        {'code': 'duplicate_wire', 'wire_index': 1},
        {'code': 'missing_or_ambiguous_part', 'wire_index': 2, 'side': 'start', 'item_id': 'deleted'},
        {'code': 'unwired_pins', 'item_id': 'light', 'pins': ['C']},
    ]
    assert 'no electrical' in result['data']['scope']
    assert ws == before


def test_probe_tools_are_only_advertised_to_live_act_after_skill():
    assert tools_for_mode('suggest', True) is None
    assert [t['function']['name'] for t in tools_for_mode('act', False)] == ['read_component_skill']
    live = {t['function']['name']: t['function']['parameters'] for t in tools_for_mode('act', True)}
    assert set(live['probe_voltage']['required']) == {'positive', 'negative', 'measurement'}
    assert live['inspect_waveform']['properties']['signals']['maxItems'] == 4
    assert not live['inspect_waveform']['additionalProperties']
