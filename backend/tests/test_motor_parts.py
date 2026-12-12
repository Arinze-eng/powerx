import json
from pathlib import Path
import pytest
from app.ai.snapshot_tools import _PARTS, _LOCAL_PART_GEOMETRY, execute_tool

ROOT = Path(__file__).resolve().parents[2]
@pytest.mark.parametrize('kind', ['dc-motor-5v', 'water-pump-5v'])
def test_catalog_and_wiring(kind):
    catalog = {p['id']: p for p in json.loads((ROOT / 'frontend/public/components-metadata.json').read_text())['components']}
    assert _PARTS[kind] == catalog[kind]
    assert _LOCAL_PART_GEOMETRY[kind][:2] == (100, 90)
    ws = {'name':'test', 'board_type':'arduino-uno', 'active_board_id':'uno', 'boards_json':json.dumps([{'id':'uno','boardKind':'arduino-uno','x':0,'y':0}]), 'components_json':'[]', 'wires_json':'[]'}
    def call(name, **args): return execute_tool(name, json.dumps(args), ws)
    item = call('add_component', type=kind, x=400, y=250)
    assert item['ok'], item
    part = item['data']['id']
    for pin, xy in [('+',(406,301)), ('-',(506,301))]:
        result = call('add_wire', from_component_id=part, from_pin=pin, to_component_id='uno', to_pin='5V')
        assert result['ok'], result
        start = json.loads(ws['wires_json'])[-1]['start']
        assert (start['x'], start['y']) == xy
    assert not call('add_wire', from_component_id=part, from_pin='bad', to_component_id='uno', to_pin='5V')['ok']
