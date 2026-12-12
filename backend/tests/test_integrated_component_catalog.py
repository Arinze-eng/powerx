"""Cross-branch catalogue and offline geometry integration regressions."""
import json
from pathlib import Path

from app.ai.snapshot_tools import _CATALOGUE, _PARTS, _execute, _routing_box, execute_tool

IDS = {'dc-motor-5v',
       'water-pump-5v', 'mfrc522', 'bme280', 'sx1276', 'ble-uart-virtual',
       'sim800l'}


def test_integrated_catalogues_match():
    root = Path(__file__).resolve().parents[2]
    public = json.loads((root / 'frontend/public/components-metadata.json').read_text())['components']
    overrides = json.loads((root / 'scripts/component-overrides.json').read_text())['_customComponents']
    for kind in IDS:
        entries = [[p for p in group if p['id'] == kind] for group in (public, overrides, _CATALOGUE)]
        assert all(len(group) == 1 for group in entries), kind
        assert entries[0][0] == entries[1][0] == entries[2][0] == _PARTS[kind], kind


def test_combined_geometry_and_simulation_limits():
    for kind in ('dc-motor-5v', 'water-pump-5v',
                 'mfrc522', 'bme280', 'sx1276', 'ble-uart-virtual', 'sim800l'):
        assert _routing_box(kind, {}) is not None
        assert _routing_box(kind, {'rotation': 90}) is None
        assert _routing_box(kind, {'unknown_override': 1}) is None
    for kind, text in [('mfrc522', 'No Crypto1'), ('sx1276', 'no real RF'),
                       ('ble-uart-virtual', 'no real BLE'), ('sim800l', 'unique phoneNumber')]:
        assert text in _execute('describe_part', {'type': kind}, {})['simulation_limits']


def test_sms_phone_number_and_ble_geometry_remain_independent():
    ws = {'name': 'test', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
          'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno', 'x': 0, 'y': 0}]),
          'components_json': '[]', 'wires_json': '[]'}
    def call(name, **args):
        return execute_tool(name, json.dumps(args), ws)
    for index, kind in enumerate(('sim800l', 'ble-uart-virtual')):
        x = 400 + index * 500
        part = call('add_component', type=kind, x=x, y=250)
        assert part['ok'], part
        ident = part['data']['id']
        if kind == 'sim800l':
            components = json.loads(ws['components_json'])
            components[-1]['properties']['phoneNumber'] = '+15550000002'
            ws['components_json'] = json.dumps(components)
        result = call('add_wire', from_component_id=ident, from_pin='TX',
                      to_component_id='uno', to_pin='5V')
        assert result['ok'], result
        start = json.loads(ws['wires_json'])[-1]['start']
        assert (start['x'], start['y']) == (x + 16, 318)
