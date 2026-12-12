import copy
import json
from pathlib import Path

from app.ai.snapshot_tools import _CATALOGUE, _execute, execute_tool


def test_mfrc522_catalog_and_limits_match_frontend():
    root = Path(__file__).resolve().parents[2]
    entries = json.loads((root / 'frontend/public/components-metadata.json').read_text())['components']
    assert [p for p in _CATALOGUE if p['id'] == 'mfrc522'] == [next(p for p in entries if p['id'] == 'mfrc522')]
    assert any(p['id'] == 'mfrc522' for p in _execute('list_parts', {'query': 'mfrc522'}, {})['parts'])
    description = _execute('describe_part', {'type': 'mfrc522'}, {})
    assert description['pins'] == 8
    assert 'remote/QEMU responder unavailable' in description['simulation_limits']
    assert 'No Crypto1' in description['simulation_limits']


def test_mfrc522_exact_wire_pads_and_rotation_fails_closed():
    ws = {'name': 'test', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
          'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno', 'x': 100, 'y': 200}]),
          'components_json': '[]', 'wires_json': '[]'}
    def call(name, **args):
        return execute_tool(name, json.dumps(args), ws)
    part = call('add_component', type='mfrc522', x=400, y=250)
    assert part['ok'], part
    part_id = part['data']['id']
    for i, name in enumerate(('SDA', 'SCK', 'MOSI', 'MISO', 'IRQ', 'GND', 'RST', '3.3V')):
        result = call('add_wire', from_component_id=part_id, from_pin=name,
                      to_component_id='uno', to_pin='5V')
        assert result['ok'], result
        start = json.loads(ws['wires_json'])[-1]['start']
        assert (start['x'], start['y']) == (400 + 6 + 12 + i * 12, 250 + 6 + 116)
    components = json.loads(ws['components_json'])
    components[0]['properties']['rotation'] = 90
    ws['components_json'] = json.dumps(components)
    before = copy.deepcopy(ws)
    assert not call('add_wire', from_component_id=part_id, from_pin='SDA', to_component_id='uno', to_pin='5V')['ok']
    assert ws == before


def test_wired_mfrc522_card_properties_are_safe_and_invalid_changes_atomic():
    ws = {'name': 'test', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
          'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno', 'x': 100, 'y': 200}]),
          'components_json': '[]', 'wires_json': '[]'}

    def call(name, **args):
        return execute_tool(name, json.dumps(args), ws)

    part = call('add_component', type='mfrc522', x=400, y=250)
    assert part['ok'], part
    part_id = part['data']['id']
    # Route actual snapshot connections in both endpoint directions.
    for reader_pin, board_pin in [('SDA', '10'), ('SCK', '13'), ('MOSI', '11'),
                                  ('MISO', '12'), ('RST', '9'), ('GND', 'GND.1'),
                                  ('3.3V', '3.3V')]:
        args = (dict(from_component_id=part_id, from_pin=reader_pin,
                     to_component_id='uno', to_pin=board_pin) if reader_pin != 'MISO' else
                dict(from_component_id='uno', from_pin=board_pin,
                     to_component_id=part_id, to_pin=reader_pin))
        result = call('add_wire', **args)
        assert result['ok'], result
    original_wires = ws['wires_json']
    original_component = json.loads(ws['components_json'])[0]
    for key, value in [('present', False), ('uid', '01:23:45:ab'),
                       ('present', True), ('uid', '12-34-56-78'),
                       ('uid', 'deadbeef'), ('uid', 'de ad be ef')]:
        result = call('set_property', component_id=part_id, key=key, value=value)
        assert result['ok'] and result['data']['value'] == value, result
        component = json.loads(ws['components_json'])[0]
        assert component['properties'][key] == value
        assert {k: v for k, v in component.items() if k != 'properties'} == {
            k: v for k, v in original_component.items() if k != 'properties'}
        assert ws['wires_json'] == original_wires
    assert json.loads(ws['components_json'])[0]['properties'] == {'uid': 'de ad be ef', 'present': True}

    for key, value in [('uid', '88 01 02 03'), ('uid', '88:00:00:00'),
                       ('uid', '1234567'), ('uid', '123456789'), ('uid', 'GG AD BE EF'),
                       ('uid', ''), ('uid', None), ('uid', 12345678), ('uid', True),
                       ('present', 'false'), ('rotation', 90), ('rotation', 0),
                       ('pinInfo', []), ('width', 1)]:
        before = copy.deepcopy(ws)
        result = call('set_property', component_id=part_id, key=key, value=value)
        assert not result['ok'], (key, value, result)
        assert ws == before

    # Imported snapshots with unsupported geometry remain fenced, even for a
    # normally safe card control; neither the wires nor state may be changed.
    for unsafe in ({'rotation': 90}, {'pinInfo': []}):
        components = json.loads(ws['components_json'])
        components[0]['properties'].update(unsafe)
        ws['components_json'] = json.dumps(components)
        for key, value in [('uid', '01 02 03 04'), ('present', False), ('rotation', 0)]:
            before = copy.deepcopy(ws)
            assert not call('set_property', component_id=part_id, key=key, value=value)['ok']
            assert ws == before
        components[0]['properties'].pop(next(iter(unsafe)))
        ws['components_json'] = json.dumps(components)


def test_mfrc522_uid_validation_applies_when_adding_too():
    ws = {'components_json': '[]', 'wires_json': '[]', 'boards_json': '[]'}
    for uid in ('88 01 02 03', 'not a uid', None, 12345678):
        before = copy.deepcopy(ws)
        result = execute_tool('add_component', json.dumps(
            {'type': 'mfrc522', 'x': 0, 'y': 0, 'properties': {'uid': uid}}), ws)
        assert not result['ok'], result
        assert ws == before
    result = execute_tool('add_component', json.dumps(
        {'type': 'mfrc522', 'x': 0, 'y': 0, 'properties': {'uid': '01:23:45:ab'}}), ws)
    assert result['ok'] and result['data']['properties']['uid'] == '01:23:45:ab'
