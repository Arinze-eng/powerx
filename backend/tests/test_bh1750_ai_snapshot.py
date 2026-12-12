import copy
import json
import re
from pathlib import Path

from app.ai.snapshot_tools import _execute, execute_tool


def test_bh1750_offline_catalog_discovery_and_properties():
    result = _execute('list_parts', {'query': 'bh1750'}, {})
    assert any(part['id'] == 'bh1750' and part['pins'] == 4 for part in result['parts'])
    result = _execute('describe_part', {'type': 'bh1750'}, {})
    props = {p['name']: p for p in result['properties']}
    assert props['i2cAddress']['options'] == ['0x23', '0x5c']
    assert 'restart' in props['i2cAddress']['description'].lower()
    assert 'illumination' not in props  # a sensor panel control, not a catalog property


def test_bh1750_catalogue_entry_matches_frontend():
    from app.ai.snapshot_tools import _CATALOGUE
    root = Path(__file__).resolve().parents[2]
    public = json.loads((root / 'frontend/public/components-metadata.json').read_text())['components']
    embedded = [x for x in _CATALOGUE if x['id'] == 'bh1750']
    assert embedded == [next(x for x in public if x['id'] == 'bh1750')]


def test_bh1750_offline_wiring_geometry_and_fail_closed():
    root = Path(__file__).resolve().parents[2]
    source = (root / 'frontend/src/components/velxio-components/Bh1750Element.ts').read_text()
    pins = {name: (int(x), int(y)) for name, x, y in re.findall(
        r"name: '(VCC|GND|SCL|SDA)', x: (\d+), y: (\d+)", source)}
    assert set(pins) == {'VCC', 'GND', 'SCL', 'SDA'}
    ws = {'name': 'test', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
          'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno', 'x': 100, 'y': 200}]),
          'components_json': '[]', 'wires_json': '[]'}
    def call(name, **args):
        return execute_tool(name, json.dumps(args), ws)
    part = call('add_component', type='bh1750', x=400, y=250)
    assert part['ok'], part
    part_id = part['data']['id']
    for name, (px, py) in pins.items():
        result = call('add_wire', from_component_id=part_id, from_pin=name,
                      to_component_id='uno', to_pin='5V')
        assert result['ok'], result
        start = json.loads(ws['wires_json'])[-1]['start']
        assert (start['x'], start['y']) == (400 + 6 + px, 250 + 6 + py)
    before = copy.deepcopy(ws)
    assert not call('add_wire', from_component_id=part_id, from_pin='ADDR',
                    to_component_id='uno', to_pin='5V')['ok']
    assert ws == before
    components = json.loads(ws['components_json'])
    for unsafe in ({'rotation': 90}, {'pinInfo': []}):
        components[0]['properties'].update(unsafe)
        ws['components_json'] = json.dumps(components)
        before = copy.deepcopy(ws)
        assert not call('add_wire', from_component_id=part_id, from_pin='SDA',
                        to_component_id='uno', to_pin='5V')['ok']
        assert ws == before
        components[0]['properties'].pop(next(iter(unsafe)))
