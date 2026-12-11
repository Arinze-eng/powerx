"""Routing against the real @wokwi/elements 1.9.2 editor footprints.

Chromium measurements with DynamicComponent's border, padding and label, and
frontend's global 1.5 line height: HC-SR04 182.078125 x 133.984375;
servo 182.078125 x 159.03125; pushbutton 79.28125 x 84.84375;
LED 52 x 89.5 (earlier fixture). Pushbutton 6mm, including the actual canvas
label CSS and bundled Inter: 116.453125 x 67.171875.
"""
import copy
import json

import pytest

from app.ai.snapshot_tools import execute_tool


def workspace():
    return {'name': 'routing', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
            'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno', 'x': 0, 'y': 0,
                                        'activeFileGroupId': 'g', 'languageMode': 'arduino'}]),
            'components_json': '[]', 'wires_json': '[]',
            'file_groups': [{'groupId': 'g', 'files': []}], 'files': [], 'code': '', 'libraries_json': '[]'}


def call(ws, name, **args):
    return execute_tool(name, json.dumps(args), ws)


def good(ws, name, **args):
    result = call(ws, name, **args)
    assert result['ok'], result
    return result['data']


def wire(ws, a, ap, b, bp):
    return call(ws, 'add_wire', from_component_id=a, from_pin=ap,
                to_component_id=b, to_pin=bp)


def add(ws, kind, x, y, **properties):
    return good(ws, 'add_component', type=kind, x=x, y=y, properties=properties)['id']


def assert_clear(w, components):
    # Check the real measured unrotated wrapper, not the router's enlarged box.
    sizes = {'hc-sr04': (182.078125, 133.984375), 'servo': (182.078125, 159.03125),
             'pushbutton': (79.28125, 84.84375), 'led': (52, 89.5),
             'pushbutton-6mm': (116.453125, 67.171875),
             'resistor': (71, 23), 'resistor-220': (71, 23)}
    points = [(w['start']['x'], w['start']['y'])]
    points.extend((p['x'], p['y']) for p in w['waypoints'])
    points.append((w['end']['x'], w['end']['y']))
    # The frontend inserts a horizontal-then-vertical elbow between each pair.
    expanded = [points[0]]
    for x, y in points[1:]:
        expanded.extend([(x, expanded[-1][1]), (x, y)])
    excluded = {w['start']['componentId'], w['end']['componentId']}
    for c in components:
        if c['id'] in excluded:
            continue
        width, height = sizes[c['metadataId']]
        l, t, r, b = c['x'], c['y'], c['x'] + width, c['y'] + height
        for (x1, y1), (x2, y2) in zip(expanded, expanded[1:]):
            assert not (y1 == y2 and t < y1 < b and max(min(x1, x2), l) < min(max(x1, x2), r))
            assert not (x1 == x2 and l < x1 < r and max(min(y1, y2), t) < min(max(y1, y2), b))


def test_genuine_15_wire_build_with_obstacle_checks():
    ws = workspace()
    s1 = add(ws, 'hc-sr04', 400, 40)
    s2 = add(ws, 'hc-sr04', 700, 40)
    m1 = add(ws, 'servo', 400, 350)
    m2 = add(ws, 'servo', 700, 350)
    r = add(ws, 'resistor', 1000, 350, rotation=0)
    connections = [
        ('uno', '5V', s1, 'VCC'), ('uno', 'GND.1', s1, 'GND'),
        ('uno', '2', s1, 'TRIG'), ('uno', '3', s1, 'ECHO'),
        ('uno', '5V', s2, 'VCC'), ('uno', 'GND.1', s2, 'GND'),
        ('uno', '4', s2, 'TRIG'), ('uno', '5', s2, 'ECHO'),
        ('uno', '5V', m1, 'V+'), ('uno', 'GND.1', m1, 'GND'), ('uno', '9', m1, 'PWM'),
        ('uno', '5V', m2, 'V+'), ('uno', 'GND.1', m2, 'GND'), ('uno', '10', m2, 'PWM'),
        ('uno', '13', r, '1'),
    ]
    for args in connections:
        result = wire(ws, *args)
        assert result['ok'], (args, result)
    wires, components = json.loads(ws['wires_json']), json.loads(ws['components_json'])
    assert len(wires) == 15
    for w in wires:
        assert_clear(w, components)
    assert any(w['waypoints'] for w in wires)
    assert (wires[0]['end']['x'], wires[0]['end']['y']) == pytest.approx((477.3, 140.5))
    assert (wires[8]['end']['x'], wires[8]['end']['y']) == pytest.approx((406, 415.5))


@pytest.mark.parametrize('kind,count,pin,pos', [
    ('hc-sr04', 4, 'TRIG', (81.3, 94.5)),
    ('servo', 3, 'PWM', (0, 69)),
])
@pytest.mark.parametrize('angle', [0, 90, 180, 270])
def test_registry_and_pin_positions(kind, count, pin, pos, angle):
    ws = workspace()
    assert good(ws, 'describe_part', type=kind)['pins'] == count
    listed = good(ws, 'list_parts', query=kind)['parts']
    assert next(p for p in listed if p['id'] == kind)['pins'] == count
    part = add(ws, kind, 500, 400, rotation=angle)
    if angle:
        before = copy.deepcopy(ws)
        result = wire(ws, 'uno', '13', part, pin)
        assert not result['ok'] and 'Rotated pin geometry' in str(result)
        assert ws == before
        return
    assert wire(ws, 'uno', '13', part, pin)['ok']
    endpoint = json.loads(ws['wires_json'])[0]['end']
    assert (endpoint['x'], endpoint['y']) == pytest.approx((506 + pos[0], 406 + pos[1]))
    before = copy.deepcopy(ws)
    assert not wire(ws, 'uno', '12', part, 'WRONG')['ok']
    assert ws == before


def test_unknown_obstacles_and_overridden_geometry_fail_atomically():
    ws = workspace()
    a = add(ws, 'hc-sr04', 400, 200)
    b = add(ws, 'servo', 700, 200)
    unknown = add(ws, 'breadboard-mini', 1100, 100)
    before = copy.deepcopy(ws)
    result = wire(ws, 'uno', '13', a, 'TRIG')
    assert not result['ok'] and 'Obstacle geometry' in str(result)
    assert ws == before
    good(ws, 'remove_component', component_id=unknown)
    components = json.loads(ws['components_json'])
    next(c for c in components if c['id'] == b)['properties']['pinInfo'] = []
    ws['components_json'] = json.dumps(components)
    before = copy.deepcopy(ws)
    assert not wire(ws, 'uno', '13', a, 'TRIG')['ok']
    assert ws == before
    assert not wire(ws, 'uno', '13', b, 'PWM')['ok']
    assert ws == before


def test_endpoint_inside_other_component_is_not_silently_routed():
    ws = workspace()
    sensor = add(ws, 'hc-sr04', 400, 200)
    # A board endpoint is inside the servo's body, so no escape corridor is known.
    add(ws, 'servo', 80, -20)
    before = copy.deepcopy(ws)
    result = wire(ws, 'uno', '13', sensor, 'TRIG')
    assert not result['ok'] and 'inside another component obstacle' in str(result)
    assert ws == before


def test_routes_around_rotated_servo_footprint():
    ws = workspace()
    s = add(ws, 'hc-sr04', 800, 200)
    add(ws, 'servo', 400, -70, rotation=90)
    assert wire(ws, 'uno', '13', s, 'TRIG')['ok']
    w = json.loads(ws['wires_json'])[0]
    assert w['waypoints']
    # Servo's real 90-degree CSS AABB: center (491.039, 9.516).
    rect = (411.523, -81.524, 570.555, 100.555)
    points = [(w['start']['x'], w['start']['y'])] + [(p['x'], p['y']) for p in w['waypoints']] + [(w['end']['x'], w['end']['y'])]
    for (x1, y1), (x2, y2) in zip(points, points[1:]):
        l, t, r, b = rect
        assert not (t < y1 < b and max(min(x1, x2), l) < min(max(x1, x2), r))
        assert not (l < x2 < r and max(min(y1, y2), t) < min(max(y1, y2), b))


def test_representative_button_led_sensor_servo_circuit():
    ws = workspace()
    sensor = add(ws, 'hc-sr04', 400, 40)
    servo = add(ws, 'servo', 700, 40, angle=0, horn='single', hornColor='#ccc')
    button = add(ws, 'pushbutton', 400, 350, color='red', pressed=False, label='', xray=False)
    led1 = add(ws, 'led', 700, 350, color='red')
    led2 = add(ws, 'led', 900, 350, color='green')
    r1 = add(ws, 'resistor-220', 700, 550)
    r2 = add(ws, 'resistor-220', 900, 550)
    # The six LED wires are exactly the user's requested connections.
    led_connections = [
        ('uno', '7', r2, '1'), (r2, '2', led2, 'A'), (led2, 'C', 'uno', 'GND.2'),
        ('uno', '8', r1, '1'), (r1, '2', led1, 'A'), (led1, 'C', 'uno', 'GND.3'),
    ]
    # The user's other nine wires were unspecified. Illustrative INPUT_PULLUP
    # button, sensor, and servo connections (not an electrical validation).
    illustrative_other_connections = [
        ('uno', '5V', sensor, 'VCC'), ('uno', 'GND.1', sensor, 'GND'),
        ('uno', '2', sensor, 'TRIG'), ('uno', '3', sensor, 'ECHO'),
        ('uno', '5V', servo, 'V+'), ('uno', 'GND.1', servo, 'GND'),
        ('uno', '9', servo, 'PWM'), ('uno', '4', button, '1.l'),
        ('uno', 'GND.1', button, '2.l'),
    ]
    for connection in led_connections + illustrative_other_connections:
        result = wire(ws, *connection)
        assert result['ok'], (connection, result)
    wires = json.loads(ws['wires_json'])
    components = json.loads(ws['components_json'])
    assert len(wires) == 15
    for w in wires:
        assert_clear(w, components)


@pytest.mark.parametrize('pin,position', [
    ('1.l', (6, 19)), ('2.l', (6, 38)), ('1.r', (73, 19)), ('2.r', (73, 38)),
])
def test_pushbutton_pin_positions(pin, position):
    ws = workspace()
    assert good(ws, 'describe_part', type='pushbutton')['pins'] == 4
    button = add(ws, 'pushbutton', 400, 300, color='blue', pressed=True, xray=True, label='')
    assert wire(ws, 'uno', '13', button, pin)['ok']
    ep = json.loads(ws['wires_json'])[0]['end']
    assert (ep['x'], ep['y']) == pytest.approx((400 + position[0], 300 + position[1]))
    before = copy.deepcopy(ws)
    assert not wire(ws, 'uno', '12', button, '1')['ok']
    assert ws == before


@pytest.mark.parametrize('properties', [
    {'pinInfo': []}, {'style': 'unknown'}, {'rotation': 90},
])
def test_pushbutton_unsupported_endpoint_fails_atomically(properties):
    ws = workspace()
    button = add(ws, 'pushbutton', 400, 300)
    components = json.loads(ws['components_json'])
    components[0]['properties'].update(properties)  # imported/saved snapshots can contain arbitrary keys
    ws['components_json'] = json.dumps(components)
    before = copy.deepcopy(ws)
    assert not wire(ws, 'uno', '13', button, '1.l')['ok']
    assert ws == before


def test_pushbutton_unsupported_obstacle_fails_atomically():
    ws = workspace()
    sensor = add(ws, 'hc-sr04', 500, 100)
    add(ws, 'pushbutton', 800, 100, label='long text', rotation=90)
    before = copy.deepcopy(ws)
    assert not wire(ws, 'uno', '13', sensor, 'TRIG')['ok']
    assert ws == before


def test_route_around_real_button_body():
    ws = workspace()
    sensor = add(ws, 'hc-sr04', 700, 0)
    button = add(ws, 'pushbutton', 300, -10)
    assert wire(ws, 'uno', '13', sensor, 'TRIG')['ok']
    w = json.loads(ws['wires_json'])[0]
    assert w['waypoints']
    assert_clear(w, json.loads(ws['components_json']))


def test_led_actual_label_line_is_obstacle():
    ws = workspace()
    sensor = add(ws, 'hc-sr04', 700, 0)
    # UNO 13 is at y~30; put the bottom 17.5 pixels of the true LED wrapper
    # across the route, below the old 72px box and its 9px clearance.
    add(ws, 'led', 300, -57)
    assert wire(ws, 'uno', '13', sensor, 'TRIG')['ok']
    assert_clear(json.loads(ws['wires_json'])[0], json.loads(ws['components_json']))


def test_rotated_pushbutton_obstacle_uses_measured_css_center():
    ws = workspace()
    sensor = add(ws, 'hc-sr04', 700, 0)
    add(ws, 'pushbutton', 300, -10, rotation=90)
    assert wire(ws, 'uno', '13', sensor, 'TRIG')['ok']
    w = json.loads(ws['wires_json'])[0]
    assert w['waypoints']
    # Independently rotate the measured fractional CSS wrapper around its center.
    x, y, width, height = 300, -10, 79.28125, 84.84375
    l, t = x + (width-height)/2, y + (height-width)/2
    r, b = l + height, t + width
    pts = [(w['start']['x'], w['start']['y'])] + [(p['x'], p['y']) for p in w['waypoints']] + [(w['end']['x'], w['end']['y'])]
    for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
        assert not (t < y1 < b and max(min(x1, x2), l) < min(max(x1, x2), r))
        assert not (l < x2 < r and max(min(y1, y2), t) < min(max(y1, y2), b))


def test_common_sensor_and_servo_properties_retain_pins_and_bounds():
    ws = workspace()
    sensor = add(ws, 'hc-sr04', 400, 40)
    servo = add(ws, 'servo', 700, 40, angle=180, horn='double', hornColor='blue')
    components = json.loads(ws['components_json'])
    next(c for c in components if c['id'] == sensor)['properties']['distance'] = 100
    ws['components_json'] = json.dumps(components)
    for connection in [('uno', '2', sensor, 'TRIG'), ('uno', '9', servo, 'PWM')]:
        assert wire(ws, *connection)['ok']
    wires = json.loads(ws['wires_json'])
    assert (wires[0]['end']['x'], wires[0]['end']['y']) == pytest.approx((487.3, 140.5))
    assert (wires[1]['end']['x'], wires[1]['end']['y']) == pytest.approx((706, 115))
    for w in wires:
        assert_clear(w, components)


@pytest.mark.parametrize('pin,offset', [
    ('1.l', (6, 8.2)), ('2.l', (6, 27)), ('1.r', (34, 8.2)), ('2.r', (34, 27)),
])
def test_6mm_button_four_exact_pads_with_label_and_flags(pin, offset):
    ws = workspace()
    assert good(ws, 'describe_part', type='pushbutton-6mm')['pins'] == 4
    assert good(ws, 'list_parts', query='pushbutton-6mm')['parts'][0]['pins'] == 4
    button = add(ws, 'pushbutton-6mm', 400, 300, color='blue', pressed=True, xray=True, label='START NOW')
    assert wire(ws, 'uno', 'GND', button, pin)['ok']
    w = json.loads(ws['wires_json'])[0]
    assert w['start']['pinName'] == 'GND.1'
    assert w['end']['pinName'] == pin
    assert (w['end']['x'], w['end']['y']) == pytest.approx((400 + offset[0], 300 + offset[1]))
    before = copy.deepcopy(ws)
    assert not wire(ws, 'uno', '12', button, '1')['ok']
    assert ws == before


def test_small_button_obstacle_includes_canvas_label_not_only_svg():
    ws = workspace()
    # Both pins are at y=9. Only the wrapper's metadata label, not the 6mm
    # SVG or a 12px-inset SVG box, lies across this horizontal route.
    other = good(ws, 'add_board', type='arduino-uno', x=600, y=0)['id']
    add(ws, 'pushbutton-6mm', 300, -47)
    assert wire(ws, 'uno', '13', other, '13')['ok']
    w = json.loads(ws['wires_json'])[0]
    assert w['waypoints']
    assert_clear(w, json.loads(ws['components_json']))


def test_6mm_label_overflow_blocks_route_through_endpoint_atomically():
    ws = workspace()
    sensor = add(ws, 'hc-sr04', 600, 150)
    # Chromium verified that a long word paints past the 28px inner box.
    # The conservatively expanded rectangle reaches the Uno header.
    button = add(ws, 'pushbutton-6mm', 155, -24, label='START_NOW_LONG_UNBROKEN')
    before = copy.deepcopy(ws)
    result = wire(ws, 'uno', '13', sensor, 'TRIG')
    assert not result['ok'] and 'inside another component obstacle' in str(result)
    assert ws == before
    good(ws, 'set_property', component_id=button, key='label', value='')
    assert wire(ws, 'uno', '13', sensor, 'TRIG')['ok']


@pytest.mark.parametrize('props,endpoint_error', [
    ({'style': 'unknown'}, 'unsupported properties'),
    ({'pinInfo': []}, 'overridden'),
    ({'rotation': 90, 'label': 'START'}, 'Rotated pin geometry'),
])
def test_unverified_small_button_fails_as_obstacle_and_endpoint(props, endpoint_error):
    ws = workspace()
    sensor = add(ws, 'hc-sr04', 600, 150)
    button = add(ws, 'pushbutton-6mm', 400, 40)
    parts = json.loads(ws['components_json'])
    parts[-1]['properties'].update(props)
    ws['components_json'] = json.dumps(parts)
    before = copy.deepcopy(ws)
    result = wire(ws, 'uno', '13', sensor, 'TRIG')
    assert not result['ok'] and 'Obstacle geometry' in str(result)
    assert ws == before
    result = wire(ws, 'uno', '13', button, '1.l')
    assert not result['ok'] and endpoint_error in str(result)
    assert ws == before


def test_6mm_unlabelled_rotated_obstacle_uses_canvas_wrapper_not_svg():
    ws = workspace()
    other = good(ws, 'add_board', type='arduino-uno', x=600, y=0)['id']
    add(ws, 'pushbutton-6mm', 300, -68, rotation=90)
    assert wire(ws, 'uno', '13', other, '13')['ok']
    w = json.loads(ws['wires_json'])[0]
    assert w['waypoints']
    # Independent Chromium DOMRect at x=100, y=360 was
    # (124.640625, 335.359375, 67.171875, 116.453125).
    l, t, r, b = 324.640625, -92.640625, 391.8125, 23.8125
    start, end = w['start'], w['end']
    points = [(start['x'], start['y'])]
    for p in w['waypoints'] + [end]:
        points.extend([(p['x'], points[-1][1]), (p['x'], p['y'])])
    for (x1, y1), (x2, y2) in zip(points, points[1:]):
        assert not (y1 == y2 and t < y1 < b and max(min(x1, x2), l) < min(max(x1, x2), r))
        assert not (x1 == x2 and l < x1 < r and max(min(y1, y2), t) < min(max(y1, y2), b))
