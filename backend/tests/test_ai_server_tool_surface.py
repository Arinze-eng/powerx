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
