"""Offline wiring should handle a circuit after all its LEDs are placed."""
import copy
import json

import pytest

from app.ai.snapshot_tools import _route, execute_tool


def workspace():
    return {
        'name': '', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
        'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno',
                                    'x': 100, 'y': 200, 'activeFileGroupId': 'group-uno',
                                    'languageMode': 'arduino'}]),
        'components_json': '[]', 'wires_json': '[]',
        'file_groups': [{'groupId': 'group-uno', 'files': []}],
        'files': [], 'code': '', 'libraries_json': '[]',
    }


def tool(ws, name, **args):
    return execute_tool(name, json.dumps(args), ws)


def add(ws, name, **args):
    result = tool(ws, name, **args)
    assert result['ok'], result
    return result['data']


def test_five_led_circuit_wires_after_all_components_placed():
    ws = workspace()
    pairs = []
    for i in range(5):
        led = add(ws, 'add_component', type='led', x=800, y=100 + i*120,
                  properties={'color': ['red', 'yellow', 'green', 'red', 'green'][i]})['id']
        resistor = add(ws, 'add_component', type='resistor', x=600, y=100 + i*120,
                       properties={'value': '220', 'rotation': 90})['id']
        pairs.append((led, resistor))
    for i, (led, resistor) in enumerate(pairs):
        add(ws, 'add_wire', from_component_id='uno', from_pin=str(i+2),
            to_component_id=resistor, to_pin='1')
        add(ws, 'add_wire', from_component_id=resistor, from_pin='2',
            to_component_id=led, to_pin='A')
        add(ws, 'add_wire', from_component_id=led, from_pin='C',
            to_component_id='uno', to_pin='GND.1')
    wires = json.loads(ws['wires_json'])
    assert len(wires) == 15
    assert all(wire['start']['componentId'] != wire['end']['componentId'] for wire in wires)
    assert [(w['start']['pinName'], w['end']['pinName']) for w in wires[:3]] == [
        ('2', '1'), ('2', 'A'), ('C', 'GND.1')]
    # The LED endpoint is the actual pinned component-library geometry, not
    # a guessed point or the obstacle-box center.
    assert (wires[1]['end']['x'], wires[1]['end']['y']) == (831, 148)
    assert (wires[2]['start']['x'], wires[2]['start']['y']) == (821, 148)
    assert json.loads(json.dumps(ws))['wires_json'] == ws['wires_json']


def test_unlabelled_led_obstacle_gets_a_clear_detour():
    start, end = {'x': 0, 'y': 20}, {'x': 200, 'y': 100}
    led = {'id': 'other-led', 'metadataId': 'led', 'x': 80, 'y': 0,
           'properties': {'color': 'yellow'}}
    route = _route(start, end, [led], set())
    assert route == [{'x': 0, 'y': 100}]


@pytest.mark.parametrize('extra', [{'label': 'Ω'}, {'label': 'long custom label', 'rotation': 90}, {'rotation': 90}])
def test_uncertain_led_obstacle_still_fails_closed(extra):
    ws = workspace()
    target = add(ws, 'add_component', type='led', x=500, y=100, properties={})['id']
    obstacle = add(ws, 'add_component', type='led', x=700, y=400, properties={})['id']
    components = json.loads(ws['components_json'])
    next(c for c in components if c['id'] == obstacle)['properties'].update(extra)
    ws['components_json'] = json.dumps(components)
    before = copy.deepcopy(ws)
    result = tool(ws, 'add_wire', from_component_id='uno', from_pin='13',
                  to_component_id=target, to_pin='A')
    assert not result['ok'] and 'Obstacle geometry' in result['data']['error']
    assert ws == before


def test_labelled_traffic_lights_and_walk_button_remain_labelled_when_wired():
    ws, pairs = workspace(), []
    for index, (label, color) in enumerate([('RED', 'red'), ('YELLOW', 'yellow'), ('GREEN', 'green'), ('WALK', 'green')]):
        y = 100 + index * 250
        led = add(ws, 'add_component', type='led', x=1000, y=y, properties={'label': label, 'color': color})['id']
        resistor = add(ws, 'add_component', type='resistor', x=650, y=y, properties={'value': '220', 'rotation': 90})['id']
        pairs.append((led, resistor))
    button = add(ws, 'add_component', type='pushbutton', x=1500, y=1200, properties={'label':'WALK'})['id']
    for index, (led, resistor) in enumerate(pairs):
        for a, ap, b, bp in [('uno',str(index+2),resistor,'1'), (resistor,'2',led,'A'), (led,'C','uno','GND.1')]:
            add(ws, 'add_wire', from_component_id=a, from_pin=ap, to_component_id=b, to_pin=bp)
    add(ws, 'add_wire', from_component_id='uno', from_pin='8', to_component_id=button, to_pin='1.r')
    add(ws, 'add_wire', from_component_id=button, from_pin='2.l', to_component_id='uno', to_pin='GND.1')
    before = ws['wires_json']
    add(ws, 'set_property', component_id=pairs[0][0], key='label', value='STOP')
    add(ws, 'set_property', component_id=button, key='label', value='PRESS')
    assert ws['wires_json'] == before and len(json.loads(before)) == 14
    labels = [c.get('properties', {}).get('label') for c in json.loads(ws['components_json'])]
    assert all(label in labels for label in ['STOP', 'YELLOW', 'GREEN', 'WALK', 'PRESS'])
