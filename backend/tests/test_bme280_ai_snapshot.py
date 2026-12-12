import copy
import json
from pathlib import Path
from app.ai.snapshot_tools import _CATALOGUE, _execute, execute_tool


def test_catalog_and_ai_wiring():
    public = json.loads((Path(__file__).resolve().parents[2] / 'frontend/public/components-metadata.json').read_text())['components']
    assert [p for p in _CATALOGUE if p['id'] == 'bme280'] == [next(p for p in public if p['id'] == 'bme280')]
    assert any(p['id'] == 'bme280' and p['pins'] == 4 for p in _execute('list_parts', {'query': 'bme280'}, {})['parts'])
    ws = {'name':'test', 'board_type':'arduino-uno', 'active_board_id':'uno',
          'boards_json':json.dumps([{'id':'uno','boardKind':'arduino-uno','x':100,'y':200}]), 'components_json':'[]', 'wires_json':'[]'}
    def call(name, **args): return execute_tool(name, json.dumps(args), ws)
    part = call('add_component', type='bme280', x=400, y=250)
    assert part['ok'], part
    for pin, xy in {'SDA':(9.5,13.6), 'SCL':(29.8,13.6), 'GND':(50.2,13.6), 'VCC':(70.5,13.6)}.items():
        result = call('add_wire', from_component_id=part['data']['id'], from_pin=pin, to_component_id='uno', to_pin='5V')
        assert result['ok'], result
        start = json.loads(ws['wires_json'])[-1]['start']
        assert (start['x'],start['y']) == (406+xy[0],256+xy[1])
    before = copy.deepcopy(ws)
    assert not call('add_wire', from_component_id=part['data']['id'], from_pin='SDO', to_component_id='uno', to_pin='5V')['ok']
    assert ws == before
