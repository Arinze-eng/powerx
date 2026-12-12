"""Regression coverage for the six local parts in the offline assistant."""
import copy
import json
import re
from pathlib import Path

import pytest
from app.ai.snapshot_tools import _LOCAL_PART_GEOMETRY, _PARTS, _routing_rect, execute_tool

ROOT = Path(__file__).resolve().parents[2]
PARTS = {
    'solenoid-valve-5v': ('frontend/src/velxio-elements/actuator-elements.ts', 'SolenoidValveElement', {'+': (0, 42), '-': (112, 42)}),
    'mosfet-driver-2n7000': ('frontend/src/velxio-elements/actuator-elements.ts', 'MosfetDriverElement', {'SIG': (0, 20), 'GND': (0, 50), 'OUT': (100, 35)}),
    'neopixel-strip': ('frontend/src/components/velxio-components/NeoPixelStripElement.ts', None, {'VCC': (10, 13), 'DIN': (10, 30), 'GND': (10, 47)}),
    'reed-switch': ('frontend/src/velxio-elements/reed-switch-element.ts', None, {'1': (0, 40), '2': (140, 40)}),
    'bh1750': ('frontend/src/components/velxio-components/Bh1750Element.ts', None, {'VCC': (12, 11), 'GND': (30, 11), 'SCL': (48, 11), 'SDA': (66, 11)}),
    'sim800l': ('frontend/src/components/velxio-components/Sim800lElement.ts', None, {'VCC': (10, 22), 'GND': (10, 42), 'TX': (10, 62), 'RX': (10, 82)}),
}


def workspace():
    return {'name': 'test', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
            'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno', 'x': 0, 'y': 0}]),
            'components_json': '[]', 'wires_json': '[]'}


def call(ws, name, **args):
    return execute_tool(name, json.dumps(args), ws)


def good(ws, name, **args):
    result = call(ws, name, **args)
    assert result['ok'], result
    return result['data']


def test_full_catalogue_parity_and_bh1750_category_discovery():
    public = {p['id']: p for p in json.loads((ROOT / 'frontend/public/components-metadata.json').read_text())['components']}
    for kind in PARTS:
        assert _PARTS[kind] == public[kind], kind
    parts = good({}, 'list_parts', category='sensors', query='bh1750')['parts']
    assert [p['id'] for p in parts] == ['bh1750']


@pytest.mark.parametrize('kind', PARTS)
def test_local_svg_dimensions_are_source_verified(kind):
    source_file, class_name, _ = PARTS[kind]
    source = (ROOT / source_file).read_text()
    if class_name:
        source = source.split('class ' + class_name, 1)[1].split('\n}', 1)[0]
    width, height, _ = _LOCAL_PART_GEOMETRY[kind]
    assert f'<svg width="{width}" height="{height}"' in source or (
        f'width="{width}" height="{height}" viewBox=' in source)
    box = _routing_rect(kind, _PARTS[kind]['defaultValues'], 0, 0)
    assert box[2] >= width + 12 and box[3] >= height + 12


@pytest.mark.parametrize('kind', PARTS)
def test_source_pins_and_snapshot_endpoints(kind):
    source_file, class_name, expected = PARTS[kind]
    source = (ROOT / source_file).read_text()
    if class_name:
        source = source.split('class ' + class_name, 1)[1].split('constructor()', 1)[0]
    if kind == 'sim800l':
        assert "['VCC', 'GND', 'TX', 'RX']" in source
        assert 'x: 10' in source and 'y: 22 + i * 20' in source
    else:
        pins = {name: (int(x), int(y)) for name, x, y in re.findall(
            r"name: '([^']+)', x: (\d+), y: (\d+)", source)}
        assert pins == expected
    ws = workspace()
    part = good(ws, 'add_component', type=kind, x=400, y=250)['id']
    for pin, (px, py) in expected.items():
        good(ws, 'add_wire', from_component_id=part, from_pin=pin, to_component_id='uno', to_pin='5V')
        start = json.loads(ws['wires_json'])[-1]['start']
        assert (start['x'], start['y']) == (406 + px, 256 + py)
    before = copy.deepcopy(ws)
    assert not call(ws, 'add_wire', from_component_id=part, from_pin='NOT_A_PIN', to_component_id='uno', to_pin='5V')['ok']
    assert ws == before


def assert_avoids(wire, rect):
    l, t, r, b = rect
    l, t, r, b = l - 9, t - 9, r + 9, b + 9
    points = [wire['start'], *wire['waypoints'], wire['end']]
    # The empty path has an implicit horizontal-then-vertical corner.
    if len(points) == 2:
        points.insert(1, {'x': points[1]['x'], 'y': points[0]['y']})
    for p, q in zip(points, points[1:]):
        assert p['x'] == q['x'] or p['y'] == q['y']
        if p['y'] == q['y']:
            assert not (t < p['y'] < b and max(min(p['x'], q['x']), l) < min(max(p['x'], q['x']), r))
        else:
            assert not (l < p['x'] < r and max(min(p['y'], q['y']), t) < min(max(p['y'], q['y']), b))


@pytest.mark.parametrize('kind', PARTS)
@pytest.mark.parametrize('obstacle_y', [-20, 700])
def test_unrelated_wire_routes_clear_of_obstacle(kind, obstacle_y):
    ws = workspace()
    target = good(ws, 'add_component', type='resistor', x=1300, y=3, properties={'rotation': 0})['id']
    obstacle = good(ws, 'add_component', type=kind, x=400, y=obstacle_y)['id']
    obj = next(c for c in json.loads(ws['components_json']) if c['id'] == obstacle)
    rect = _routing_rect(kind, obj['properties'], obj['x'], obj['y'])
    assert rect is not None
    good(ws, 'add_wire', from_component_id='uno', from_pin='13', to_component_id=target, to_pin='1')
    wire = json.loads(ws['wires_json'])[-1]
    if obstacle_y == -20:
        assert wire['waypoints']  # direct horizontal-first path crosses the part
    else:
        assert not wire['waypoints']
    assert_avoids(wire, rect)


@pytest.mark.parametrize('kind', PARTS)
@pytest.mark.parametrize('unsafe', [{'rotation': 90}, {'pinInfo': []}, {'style': 'width:1000px'}])
def test_unknown_or_rotated_geometry_fails_closed_and_atomic(kind, unsafe):
    ws = workspace()
    target = good(ws, 'add_component', type='resistor', x=1300, y=3, properties={'rotation': 0})['id']
    obstacle = good(ws, 'add_component', type=kind, x=400, y=700)['id']
    objects = json.loads(ws['components_json'])
    obj = next(c for c in objects if c['id'] == obstacle)
    obj['properties'].update(unsafe)
    ws['components_json'] = json.dumps(objects)
    before = copy.deepcopy(ws)
    result = call(ws, 'add_wire', from_component_id='uno', from_pin='13', to_component_id=target, to_pin='1')
    assert not result['ok'] and 'geometry' in str(result).lower()
    assert ws == before
    result = call(ws, 'add_wire', from_component_id=obstacle, from_pin=next(iter(PARTS[kind][2])), to_component_id='uno', to_pin='13')
    assert not result['ok'] and 'geometry' in str(result).lower()
    assert ws == before


def test_all_six_obstacles_in_same_snapshot():
    ws = workspace()
    target = good(ws, 'add_component', type='resistor', x=6000, y=3, properties={'rotation': 0})['id']
    for i, kind in enumerate(PARTS):
        good(ws, 'add_component', type=kind, x=400 + 600 * i, y=-20)
    good(ws, 'add_wire', from_component_id='uno', from_pin='13', to_component_id=target, to_pin='1')
    wire = json.loads(ws['wires_json'])[-1]
    for obj in json.loads(ws['components_json']):
        if obj['metadataId'] in PARTS:
            assert_avoids(wire, _routing_rect(obj['metadataId'], obj['properties'], obj['x'], obj['y']))


def test_bh1750_generator_category_matches_public():
    overrides = json.loads((ROOT / 'scripts/component-overrides.json').read_text())
    # Overrides have sections; find the entry recursively without depending on ordering.
    def entries(value):
        if isinstance(value, dict):
            if value.get('id') == 'bh1750':
                yield value
            for child in value.values():
                yield from entries(child)
        elif isinstance(value, list):
            for child in value:
                yield from entries(child)
    assert [entry['category'] for entry in entries(overrides)] == ['sensors']
