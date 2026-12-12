import copy
import json
from pathlib import Path
from app.ai.snapshot_tools import _PARTS, _execute, execute_tool


def test_sx1276_discovery_and_geometry():
    public = json.loads((Path(__file__).resolve().parents[2] / 'frontend/public/components-metadata.json').read_text())['components']
    assert _PARTS['sx1276'] == next(p for p in public if p['id'] == 'sx1276')
    assert any(p['id'] == 'sx1276' for p in _execute('list_parts', {'query': 'sx1278'}, {})['parts'])
    assert 'no real RF or outbound network' in _execute('describe_part', {'type': 'sx1276'}, {})['simulation_limits']
    ws = {'name': 'test', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
          'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno', 'x': 0, 'y': 0}]),
          'components_json': '[]', 'wires_json': '[]'}
    def call(name, **args): return execute_tool(name, json.dumps(args), ws)
    res = call('add_component', type='sx1276', x=400, y=250)
    assert res['ok'], res
    ident = res['data']['id']
    for i, pin in enumerate(('VCC', 'GND', 'SCK', 'MOSI', 'MISO', 'NSS', 'RESET', 'DIO0')):
        result = call('add_wire', from_component_id=ident, from_pin=pin, to_component_id='uno', to_pin='5V')
        assert result['ok'], result
        start = json.loads(ws['wires_json'])[-1]['start']
        assert (start['x'], start['y']) == (416, 270 + i * 18)
    before = copy.deepcopy(ws)
    assert not call('add_wire', from_component_id=ident, from_pin='INVALID', to_component_id='uno', to_pin='5V')['ok']
    assert ws == before
