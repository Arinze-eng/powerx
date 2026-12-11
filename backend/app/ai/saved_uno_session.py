"""Narrow saved-circuit adapter for the dedicated Uno fixture, not circuit simulation."""
from __future__ import annotations

import hashlib
import json

from .worker_role import dedicated_worker, avr_session_enabled


def _circuit(workspace):
    boards = json.loads(workspace['boards_json'])
    parts = json.loads(workspace['components_json'])
    wires = json.loads(workspace['wires_json'])
    if not isinstance(boards, list) or len(boards) != 1 or not isinstance(parts, list) or len(parts) != 1 or not isinstance(wires, list) or len(wires) != 2:
        raise ValueError
    board, part = boards[0], parts[0]
    bid, pid = board['id'], part['id']
    if (not isinstance(bid, str) or not bid or not isinstance(pid, str) or not pid or bid == pid
            or board.get('boardKind') != 'arduino-uno' or board.get('seatedOn')
            or workspace.get('active_board_id') != bid or part.get('metadataId') != 'pushbutton'
            or part.get('seatedOn')):
        raise ValueError
    props = part.get('properties', {})
    if not isinstance(props, dict) or props.get('pressed', False) is not False:
        raise ValueError
    # Only two direct wires: board 2 and GND to opposite internally shorted
    # tactile contact groups (1.l == 1.r, 2.l == 2.r).
    connected = {}
    for wire in wires:
        if wire.get('length_cm') not in (None, 0):
            raise ValueError
        a, b = wire['start'], wire['end']
        if a['componentId'] == pid and b['componentId'] == bid:
            a, b = b, a
        if a['componentId'] != bid or b['componentId'] != pid:
            raise ValueError
        pin, leg = a['pinName'], b['pinName']
        if pin in ('GND.1', 'GND.2', 'GND.3'):
            pin = 'GND'
        if pin not in ('2', 'GND') or leg not in ('1.l', '1.r', '2.l', '2.r') or pin in connected:
            raise ValueError
        connected[pin] = leg
    if set(connected) != {'2', 'GND'} or connected['2'][0] == connected['GND'][0]:
        raise ValueError
    # Freeze the complete submitted snapshot; fail closed on any subsequent edit.
    fingerprint = hashlib.sha256(json.dumps(workspace, sort_keys=True, ensure_ascii=True,
                                            allow_nan=False, separators=(',', ':')).encode()).hexdigest()
    return pid, fingerprint


def _args(name, raw):
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError
    if name in ('start_simulation', 'stop_simulation'):
        if data:
            raise ValueError
        return {'action': 'start' if name == 'start_simulation' else 'stop'}
    if name == 'read_serial':
        if set(data) - {'max_chars'} or ('max_chars' in data and
                (type(data['max_chars']) is not int or not 1 <= data['max_chars'] <= 8000)):
            raise ValueError
        return {'action': 'read_serial'}
    if name == 'control_button':
        if set(data) != {'component_id', 'action'} or not isinstance(data['component_id'], str) or data['action'] not in ('press', 'release'):
            raise ValueError
        return {'action': 'button', 'pressed': data['action'] == 'press'}
    if name == 'write_serial':
        if set(data) - {'text', 'newline'} or not isinstance(data.get('text'), str) or not data['text'] or ('newline' in data and type(data['newline']) is not bool):
            raise ValueError
        payload = data['text']
        if data.get('newline', True) and not payload.endswith('\n'):
            payload += '\n'
        return {'action': 'write_serial', 'text': payload}
    raise ValueError


async def execute_saved_uno(uno, task, workspace, abort):
    if not dedicated_worker.get() or not avr_session_enabled():
        return {'ok': False, 'error': 'The background Uno fixture is not enabled.'}
    name = task['operation']
    try:
        args = _args(name, task['arguments'])
        raw = json.loads(task['arguments'])
        if name != 'stop_simulation':
            pid, fingerprint = _circuit(workspace)
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
        return {'ok': False, 'error': 'Unsupported saved circuit or invalid arguments. Only one unpressed pushbutton directly between Uno pin 2 and GND on opposite contact groups is supported.'}
    ident = uno.identity(task)
    state = getattr(uno, '_saved_state', None)
    if name != 'start_simulation':
        if not uno.session or uno.session.identity != ident or not state or state['identity'] != ident:
            return {'ok': False, 'error': 'No saved-circuit simulation for this job and lease.'}
        if name != 'stop_simulation' and fingerprint != state['fingerprint']:
            return {'ok': False, 'error': 'Saved workspace changed since start. Stop and restart the simulation.'}
        if name == 'control_button' and raw['component_id'] != state['button']:
            return {'ok': False, 'error': 'Button is not the one in this saved simulation.'}
    child_task = dict(task, arguments=json.dumps(args))
    result = await uno.execute(child_task, workspace, abort)
    if not result.get('ok'):
        return result
    if name == 'start_simulation':
        state = {'identity': ident, 'button': pid, 'fingerprint': fingerprint, 'serial': '', 'lost': False}
        uno._saved_state = state
    data = result['data']
    state['serial'] += data.get('serial_output', '')
    state['lost'] |= bool(data.get('serial_dropped_bytes')) or len(state['serial']) > 8000
    state['serial'] = state['serial'][-8000:]
    reply = {'running': data['running'], 'guest_ms': data['guest_ms'],
             'scope': 'Uno fixture: D2 forced HIGH on release and LOW on press; UART0; guest time advances only on commands. Not an electrical model.'}
    if name == 'read_serial':
        limit = raw.get('max_chars', 2000)
        reply.update(serial=state['serial'][-limit:], truncated=state['lost'] or len(state['serial']) > limit)
    elif name == 'write_serial':
        reply['wrote'] = len(args['text'])
    elif name == 'control_button':
        reply['pressed'] = args['pressed']
    if not data['running']:
        uno._saved_state = None
    return {'ok': True, 'data': reply}
