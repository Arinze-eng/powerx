"""Validate/project explicitly supported saved wiring; never infer from geometry."""
import json
import re

_ID = re.compile(r'[A-Za-z0-9_-]{1,64}')
_GPIO = {str(x) for x in range(2, 14)}
_GND = {'GND', 'GND.1', 'GND.2', 'GND.3'}
_POWER = {'5V', 'VCC'}
_CONTACTS = {'1.l', '1.r', '2.l', '2.r'}
_COLORS = {'red', 'orange', 'yellow', 'green', 'blue', 'white', 'purple'}


def project(workspace):
    boards, parts, wires = (json.loads(workspace[k]) for k in ('boards_json', 'components_json', 'wires_json'))
    if (not all(isinstance(v, list) for v in (boards, parts, wires))
            or len(boards) != 1 or not 1 <= len(parts) <= 13 or not 2 <= len(wires) <= 20):
        raise ValueError
    board = boards[0]
    bid = board['id']
    if (board['boardKind'] != 'arduino-uno' or board.get('seatedOn')
            or workspace.get('active_board_id') != bid or not _ID.fullmatch(bid)):
        raise ValueError
    used_ids = {bid.lower().replace('-', '_')}
    components, button = [], None
    for part in parts:
        pid, kind = part['id'], part['metadataId']
        props = part.get('properties', {})
        key = pid.lower().replace('-', '_')
        if not _ID.fullmatch(pid) or key in used_ids or part.get('seatedOn') or not isinstance(props, dict):
            raise ValueError
        used_ids.add(key)
        if kind == 'led':
            color = props.get('color', 'red').lower()
            if color not in _COLORS:
                raise ValueError
            model = {'color': color}  # saved UI brightness/value do not drive the diode
        elif kind in ('resistor', 'resistor-us'):
            value = props.get('value', '1000')
            if not (type(value) in (int, float) or (isinstance(value, str) and len(value) <= 30)):
                raise ValueError
            kind, model = 'resistor', {'value': value}
        elif kind in ('pushbutton', 'pushbutton-6mm'):
            pressed = props.get('pressed', False)
            if button is not None or (pressed is not False and pressed != 'false'):
                raise ValueError
            kind, model = 'pushbutton', {'pressed': False}
            button = pid
        else:
            raise ValueError
        components.append({'id': pid, 'metadataId': kind, 'properties': model})
    pins = {p['id']: {'A', 'C'} if p['metadataId'] == 'led' else {'1', '2'} if p['metadataId'] == 'resistor'
            else _CONTACTS for p in components}
    pins[bid] = _GPIO | _GND | _POWER
    neighbors, edges, projected = {}, set(), []
    for index, wire in enumerate(wires):
        if wire.get('length_cm') not in (None, 0):
            raise ValueError
        ends = tuple((wire[k]['componentId'], wire[k]['pinName']) for k in ('start', 'end'))
        for pid, pin in ends:
            if pin not in pins[pid]:
                raise ValueError
        edge = frozenset(ends)
        if len(edge) != 2 or edge in edges or ends[0][0] == ends[1][0]:
            raise ValueError
        edges.add(edge)
        a, b = ends
        neighbors.setdefault(a, []).append(b)
        neighbors.setdefault(b, []).append(a)
        a, b = ({'componentId': p, 'pinName': pin} for p, pin in ends)
        projected.append({'id': f'w{index}', 'start': a, 'end': b})

    def other(part, pin):
        links = neighbors.get((part, pin), [])
        if len(links) != 1:
            raise ValueError
        return links[0]

    # Exactly one series resistor per LED, one independent GPIO per branch.
    # Either order works, and the modeled LED polarity is the saved A/C wiring.
    leds = [p['id'] for p in components if p['metadataId'] == 'led']
    resistors = {p['id'] for p in components if p['metadataId'] == 'resistor'}
    gpio, used_resistors = set(), set()
    for led in leds:
        ends = [other(led, p) for p in ('A', 'C')]
        attached = [end for end in ends if end[0] in resistors]
        if len(attached) != 1 or attached[0][0] in used_resistors:
            raise ValueError
        rid, pin = attached[0]
        if other(rid, pin)[0] != led:
            raise ValueError
        used_resistors.add(rid)
        ends = [other(rid, '1' if pin == '2' else '2') if e == attached[0] else e for e in ends]
        signal = [p for part, p in ends if part == bid and p in _GPIO]
        rail = [p for part, p in ends if part == bid and p in _GND | _POWER]
        if len(signal) != 1 or len(rail) != 1 or signal[0] in gpio:
            raise ValueError
        gpio.add(signal[0])
    button_pin = None
    if button:
        legs = [pin for pin in _CONTACTS if (button, pin) in neighbors]
        if len(legs) != 2 or legs[0][0] == legs[1][0]:
            raise ValueError
        ends = [other(button, leg) for leg in legs]
        signal = [p for part, p in ends if part == bid and p in _GPIO]
        if (len(signal) != 1 or not any(part == bid and p in _GND for part, p in ends)
                or signal[0] in gpio):
            raise ValueError
        button_pin = signal[0]
        gpio.add(button_pin)
    if (used_resistors != resistors or len(wires) != 3 * len(leds) + (2 if button else 0)
            or any(len(neighbors.get((bid, pin), [])) != 1 for pin in gpio)):
        raise ValueError
    circuit = {'board': {'id': bid, 'boardKind': 'arduino-uno'}, 'components': components, 'wires': projected,
               'button': button, 'buttonPin': button_pin, 'gpio': sorted(gpio)}
    if len(json.dumps(circuit, allow_nan=False)) > 10_000:
        raise ValueError
    return circuit
