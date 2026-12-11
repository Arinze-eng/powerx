import asyncio
import copy
import json
from types import SimpleNamespace

import pytest

from app.ai.avr_session import UnoSessions
from app.ai.saved_uno_session import _circuit, execute_saved_uno
from app.ai.worker_role import dedicated_worker


def workspace():
    def end(part, pin):
        return {'componentId': part, 'pinName': pin}
    return {'active_board_id': 'uno', 'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno', 'activeFileGroupId': 'group'}]),
            'components_json': json.dumps([{'id': 'btn', 'metadataId': 'pushbutton', 'properties': {}}]),
            'wires_json': json.dumps([{'start': end('uno', '2'), 'end': end('btn', '1.r')},
                                      {'start': end('btn', '2.l'), 'end': end('uno', 'GND.1')}]),
            'files': [{'name': 'sketch.ino', 'content': 'test'}]}


def set_json(ws, key, value):
    ws[key] = json.dumps(value)


@pytest.mark.parametrize('leg1,leg2,valid', [(a, b, a[0] != b[0])
                         for a in ('1.l', '1.r', '2.l', '2.r')
                         for b in ('1.l', '1.r', '2.l', '2.r')])
def test_button_contact_groups(leg1, leg2, valid):
    ws = workspace()
    wires = json.loads(ws['wires_json'])
    wires[0]['end']['pinName'] = leg1
    wires[1]['start']['pinName'] = leg2
    set_json(ws, 'wires_json', wires)
    if valid:
        assert _circuit(ws)[0] == 'btn'
    else:
        with pytest.raises(ValueError):
            _circuit(ws)


@pytest.mark.parametrize('pin', ['GND', 'GND.1', 'GND.2', 'GND.3'])
def test_uno_ground_aliases_are_accepted(pin):
    ws = workspace()
    wires = json.loads(ws['wires_json'])
    wires[1]['end']['pinName'] = pin
    set_json(ws, 'wires_json', wires)
    assert _circuit(ws)[0] == 'btn'


@pytest.mark.parametrize('mutation', ['wrong_pin', 'high', 'extra_part', 'extra_wire', 'pressed', 'other_board', 'seated', 'length', 'dangling'])
def test_unsupported_topologies_fail(mutation):
    ws = workspace()
    boards, parts, wires = (json.loads(ws[k]) for k in ('boards_json', 'components_json', 'wires_json'))
    if mutation == 'wrong_pin': wires[0]['start']['pinName'] = '3'
    if mutation == 'high': wires[1]['end']['pinName'] = '5V'
    if mutation == 'extra_part': parts.append({'id': 'led', 'metadataId': 'led'})
    if mutation == 'extra_wire': wires.append(copy.deepcopy(wires[0]))
    if mutation == 'pressed': parts[0]['properties']['pressed'] = True
    if mutation == 'other_board': boards[0]['boardKind'] = 'esp32'
    if mutation == 'seated': parts[0]['seatedOn'] = 'breadboard'
    if mutation == 'length': wires[0]['length_cm'] = 1
    if mutation == 'dangling': wires[0]['end']['componentId'] = 'ghost'
    for key, value in zip(('boards_json', 'components_json', 'wires_json'), (boards, parts, wires)):
        set_json(ws, key, value)
    with pytest.raises(ValueError): _circuit(ws)


class FakeUno(UnoSessions):
    def __init__(self):
        super().__init__()
        self.calls = []
    async def execute(self, task, workspace, abort):
        args = json.loads(task['arguments'])
        self.calls.append(args)
        ident = self.identity(task)
        if self.session and self.session.identity != ident:
            return {'ok': False, 'error': 'busy'}
        if args['action'] == 'start':
            if self.session: return {'ok': False, 'error': 'busy'}
            self.session = SimpleNamespace(identity=ident)
        elif not self.session:
            return {'ok': False, 'error': 'no fixture'}
        stopped = args['action'] == 'stop'
        if stopped: self.session = None
        return {'ok': True, 'data': {'running': not stopped, 'guest_ms': 20 * len(self.calls),
                'serial_output': {'start': 'READY\n', 'button': 'DOWN\n', 'write_serial': 'RX\n',
                                  'read_serial': '', 'stop': ''}[args['action']], 'serial_dropped_bytes': 0}}


def test_adapter_routing_serial_lease_and_snapshot(monkeypatch):
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_AVR_SESSION', '1')
    async def run():
        uno, ws, abort = FakeUno(), workspace(), asyncio.Event()
        task = {'job_id': 'a', 'owner_id': 'owner', 'parent_lease': 'lease'}
        async def call(name, args=None, **overrides):
            return await execute_saved_uno(uno, {**task, **overrides, 'operation': name,
                                           'arguments': json.dumps(args or {})}, ws, abort)
        assert (await call('start_simulation'))['ok']
        for overrides in ({'job_id': 'b'}, {'owner_id': 'other'}, {'parent_lease': 'new'}):
            assert not (await call('read_serial', **overrides))['ok']
        assert not (await call('control_button', {'component_id': 'wrong', 'action': 'press'}))['ok']
        assert (await call('control_button', {'component_id': 'btn', 'action': 'press'}))['data']['pressed']
        assert (await call('write_serial', {'text': 'x'}))['data']['wrote'] == 2
        assert uno.calls[-1] == {'action': 'write_serial', 'text': 'x\n'}
        assert (await call('write_serial', {'text': 'z', 'newline': False}))['ok']
        assert uno.calls[-1]['text'] == 'z'
        read = (await call('read_serial'))['data']
        assert read['serial'] == 'READY\nDOWN\nRX\nRX\n'
        assert (await call('read_serial', {'max_chars': 3}))['data']['truncated']
        assert not (await call('read_serial', {'max_chars': True}))['ok']
        ws['files'][0]['content'] = 'changed'
        assert not (await call('read_serial'))['ok']
        assert (await call('stop_simulation'))['ok']
        assert not (await call('read_serial'))['ok']
    token = dedicated_worker.set(True)
    try: asyncio.run(run())
    finally: dedicated_worker.reset(token)


def test_separate_fixture_namespace_and_feature_gate(monkeypatch):
    from app.ai.server_tools import server_allowed_tool_names
    names = {'start_simulation', 'stop_simulation', 'read_serial', 'write_serial', 'control_button'}
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.delenv('POWERX_AI_AVR_SESSION', raising=False)
    assert not names & server_allowed_tool_names('act', True)
    monkeypatch.setenv('POWERX_AI_AVR_SESSION', '1')
    assert names <= server_allowed_tool_names('act', True)
    assert not names & server_allowed_tool_names('act', False)
    t = {'job_id': 'a', 'owner_id': 'b', 'parent_lease': 'c', 'operation': 'avr_session'}
    assert UnoSessions.identity(t) != UnoSessions.identity({**t, 'operation': 'read_serial'})


def test_real_uno_engine_adapter(monkeypatch):
    """Opt-in: exercises the actual bounded child with an externally compiled HEX."""
    import os
    from pathlib import Path
    node, bundle, hex_path = (os.environ.get(k) for k in ('POWERX_TEST_NODE', 'POWERX_TEST_UNO_BUNDLE', 'POWERX_TEST_UNO_HEX'))
    if not all((node, bundle, hex_path)):
        pytest.skip('Requires a local Node, Uno bundle, and compiled interactive fixture HEX')
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_AVR_SESSION', '1')
    monkeypatch.setenv('POWERX_AI_AVR_NODE', node)
    monkeypatch.setenv('POWERX_AI_AVR_BUNDLE', bundle)
    token = dedicated_worker.set(True)
    try:
        from app.ai import server_compile
        async def build(*_):
            return SimpleNamespace(success=True, hex_content=Path(hex_path).read_text()), None
        monkeypatch.setattr(server_compile, '_build', build)
        async def run():
            uno, ws, abort = UnoSessions(), workspace(), asyncio.Event()
            ws['files'][0]['content'] = (Path(__file__).parent / 'fixtures/uno-interactive/uno-interactive.ino').read_text()
            task = {'job_id': 'job', 'owner_id': 'owner', 'parent_lease': 'lease'}
            async def call(name, args=None, **kw):
                return await execute_saved_uno(uno, {**task, **kw, 'operation': name,
                                               'arguments': json.dumps(args or {})}, ws, abort)
            try:
                assert (await call('start_simulation'))['ok']
                assert (await call('read_serial'))['data']['serial'] == 'READY\r\n'
                assert not (await call('control_button', {'component_id': 'btn', 'action': 'press'}, parent_lease='other'))['ok']
                assert (await call('control_button', {'component_id': 'btn', 'action': 'press'}))['ok']
                assert (await call('write_serial', {'text': 'q', 'newline': False}))['ok']
                assert (await call('control_button', {'component_id': 'btn', 'action': 'release'}))['ok']
                text = (await call('read_serial'))['data']['serial']
                assert text == 'READY\r\nDOWN:1\r\nRX:113:1\r\nUP:2\r\n'
                child = uno.session.child
                abort.set()
                assert not (await call('read_serial'))['ok']
                assert uno.session is None and child.returncode is not None
                assert getattr(uno, '_saved_state', None) is None
            finally:
                await uno.close()
        asyncio.run(run())
    finally:
        dedicated_worker.reset(token)


def test_worker_cancellation_reaps_saved_session(monkeypatch):
    from app.ai import board_queue, jobs, run_worker
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_AVR_SESSION', '1')
    monkeypatch.setattr(board_queue, 'POLL_SECONDS', .001)
    async def scenario():
        entered, active = asyncio.Event(), {'value': True}
        closed = []
        class BlockingUno(UnoSessions):
            async def execute(self, task, workspace, abort):
                self.session = SimpleNamespace(identity=self.identity(task))
                entered.set()
                await abort.wait()
                return {'ok': False, 'error': 'cancelled'}
            async def close(self, identity=None):
                closed.append(identity)
                self.session = None
        async def access(*_): pass
        async def parent(*_): return active['value']
        async def finish(*_): raise AssertionError('cancelled operation must not publish')
        monkeypatch.setattr(jobs, '_check_job_access', access)
        monkeypatch.setattr(jobs, '_decode', lambda x: x)
        monkeypatch.setattr(board_queue, 'parent_is_active', parent)
        monkeypatch.setattr(board_queue, 'finish', finish)
        uno = BlockingUno()
        task = {'job_id': 'job', 'owner_id': 'owner', 'parent_lease': 'lease',
                'operation': 'start_simulation', 'arguments': '{}', 'workspace': workspace(), 'design_locked': False}
        running = asyncio.create_task(run_worker._process(None, task, asyncio.Event(), uno))
        await asyncio.wait_for(entered.wait(), 2)
        active['value'] = False
        await asyncio.wait_for(running, 2)
        assert closed == [uno.identity(task)] and uno.session is None
    token = dedicated_worker.set(True)
    try: asyncio.run(scenario())
    finally: dedicated_worker.reset(token)


def test_real_queue_with_actual_compile_and_serial(monkeypatch):
    """Opt-in real PostgreSQL + Arduino CLI + Node; no model or compiler stubs."""
    import os
    import uuid
    from pathlib import Path
    url = os.environ.get('TEST_AI_JOBS_DATABASE_URL')
    node, bundle, arduino = (os.environ.get(k) for k in ('POWERX_TEST_NODE', 'POWERX_TEST_UNO_BUNDLE', 'TEST_AI_LIBRARY_ARDUINO_ROOT'))
    if not all((url, node, bundle, arduino)):
        pytest.skip('Requires disposable PostgreSQL, local Uno core, Node and Uno bundle')
    asyncpg = pytest.importorskip('asyncpg')
    from app.ai import board_queue, run_worker, server_compile
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_AVR_SESSION', '1')
    monkeypatch.setenv('POWERX_AI_AVR_NODE', node)
    monkeypatch.setenv('POWERX_AI_AVR_BUNDLE', bundle)
    monkeypatch.setenv('ARDUINO_DIRECTORIES_DATA', str(Path(arduino) / 'data'))
    monkeypatch.setenv('ARDUINO_DIRECTORIES_DOWNLOADS', str(Path(arduino) / 'downloads'))
    monkeypatch.setenv('ARDUINO_DIRECTORIES_USER', str(Path(arduino) / 'user'))
    monkeypatch.setattr(server_compile.arduino_cli, 'cli_path', str(Path(arduino) / 'bin/arduino-cli'))
    monkeypatch.setattr(board_queue, '_schema_ready', False)
    monkeypatch.setattr(board_queue, 'POLL_SECONDS', .01)

    async def run():
        monkeypatch.setattr(board_queue, '_schema_lock', asyncio.Lock())
        admin = await asyncpg.connect(url)
        schema = 'test_saved_uno_' + uuid.uuid4().hex
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = worker = None
        stop = asyncio.Event()
        try:
            pool = await asyncpg.create_pool(url, min_size=1, max_size=6, server_settings={'search_path': schema})
            await pool.execute('''CREATE TABLE users (id uuid PRIMARY KEY, blocked boolean DEFAULT false);
                CREATE TABLE powerx_ai_jobs (id text PRIMARY KEY, owner_id uuid REFERENCES users(id),
                lease_token text, lease_until timestamptz, tool_index integer, phase text, status text,
                mode text, cancel_requested boolean, workspace jsonb, design_locked boolean NOT NULL DEFAULT false);
                CREATE TABLE powerx_ai_board_tools (
                    job_id text PRIMARY KEY REFERENCES powerx_ai_jobs(id) ON DELETE CASCADE,
                    request_id uuid NOT NULL, parent_lease text NOT NULL, tool_index integer NOT NULL,
                    operation text NOT NULL, arguments text NOT NULL, status text NOT NULL,
                    result jsonb, queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                    CHECK (operation IN ('compile','simulate_firmware','search_libraries')));''')
            owner = uuid.uuid4()
            await pool.execute('INSERT INTO users (id) VALUES ($1)', owner)
            ws = workspace()
            sketch = (Path(__file__).parent / 'fixtures/uno-interactive/uno-interactive.ino').read_text()
            ws['files'] = [{'name':'sketch.ino','content':sketch}]
            ws['file_groups'] = [{'groupId':'group','files':ws['files']}]
            await pool.execute('''INSERT INTO powerx_ai_jobs VALUES
                ('job',$1,'lease',now()+interval '2 minute',0,'tool_running','running','act',false,$2,false)''', owner, json.dumps(ws))
            await board_queue.ensure_schema(pool)
            async def consume():
                marker = dedicated_worker.set(True)
                try:
                    async with pool.acquire() as conn:
                        assert await conn.fetchval(run_worker._LOCK_SQL)
                        await run_worker._consume(pool, stop, conn)
                finally:
                    dedicated_worker.reset(marker)
            worker = asyncio.create_task(consume())
            async def send(operation, args=None):
                idx = await pool.fetchval("UPDATE powerx_ai_jobs SET tool_index=tool_index+1 WHERE id='job' RETURNING tool_index")
                return await asyncio.wait_for(board_queue.submit_and_wait(pool,
                    {'id':'job','lease_token':'lease','tool_index':idx}, operation, json.dumps(args or {})), 60)
            started = await send('start_simulation')
            assert started['ok'], started
            assert 'READY' in (await send('read_serial'))['data']['serial']
            assert (await send('control_button', {'component_id':'btn','action':'press'}))['ok']
            assert (await send('write_serial', {'text':'q','newline':False}))['ok']
            assert (await send('control_button', {'component_id':'btn','action':'release'}))['ok']
            text = (await send('read_serial'))['data']['serial']
            assert 'DOWN:1' in text and 'RX:113:1' in text and 'UP:2' in text, text
            assert (await send('stop_simulation'))['ok']
            assert not (await send('read_serial'))['ok']
        finally:
            if worker:
                stop.set()
                await asyncio.wait_for(worker, 10)
            if pool:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()
    asyncio.run(run())
