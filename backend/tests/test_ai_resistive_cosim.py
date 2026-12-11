"""Real AVR + ngspice child exercised through the worker bridge; compiler mocked."""
import asyncio
import copy
import json
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.ai import server_resistive_cosim, server_compile
from app.ai.worker_role import dedicated_worker

ROOT = Path(__file__).resolve().parents[2]
# Real ATmega328P machine code: DDRB5 output; repeatedly copy digital D2 to D13.
HEX = ':0C000000259A4A992D9A4A9B2D98FBCF17\n:00000001FF\n'


def wire(i, a, ap, b, bp):
    return {'id': i, 'start': {'componentId': a, 'pinName': ap}, 'end': {'componentId': b, 'pinName': bp}}


def fixture(high=True):
    return {'active_board_id': 'uno',
            'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno'}]),
            'components_json': json.dumps([{'id': 'drive', 'metadataId': 'resistor', 'properties': {'value': '1k'}},
                                           {'id': 'load', 'metadataId': 'resistor', 'properties': {'value': '1k'}}]),
            'wires_json': json.dumps([wire('w1', 'uno', '5V' if high else 'GND.1', 'drive', '1'),
                                      wire('w2', 'drive', '2', 'uno', '2'),
                                      wire('w3', 'uno', '13', 'load', '1'),
                                      wire('w4', 'load', '2', 'uno', 'GND.1')])}


ARGS = {'milliseconds': 4, 'probe': {'positive': {'componentId': 'load', 'pinName': '1'},
                                     'negative': {'componentId': 'load', 'pinName': '2'}}}


@pytest.fixture(scope='module')
def bundle(tmp_path_factory):
    if not shutil.which('node') or not (ROOT / 'frontend/node_modules/esbuild').exists():
        pytest.skip('Node 24 and frontend build dependencies required')
    path = tmp_path_factory.mktemp('resistive-cosim')
    subprocess.run(['node', 'frontend/scripts/build-analog-worker.mjs', str(path)], cwd=ROOT, check=True)
    return path


@pytest.fixture
def enable(monkeypatch, bundle):
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_ANALOG_SNAPSHOT', '1')
    monkeypatch.setenv('POWERX_AI_UNO_RESISTIVE_COSIM', '1')
    monkeypatch.setenv('POWERX_AI_ANALOG_BUNDLE_DIR', str(bundle))
    request = SimpleNamespace(board_fqbn=server_compile._FQBN['arduino-uno'])
    monkeypatch.setattr(server_compile, '_request', lambda *_: (request, 'arduino-uno', []))
    async def build(*_):
        return SimpleNamespace(success=True, hex_content=HEX), None
    monkeypatch.setattr(server_compile, '_build', build)


def execute(workspace, args=ARGS, worker=True, cancelled=False):
    token = dedicated_worker.set(worker)
    try:
        async def call():
            abort = asyncio.Event()
            if cancelled:
                abort.set()
            return await server_resistive_cosim.run_resistive_cosim(workspace, json.dumps(args), 'owner', abort)
        return asyncio.run(call())
    finally:
        dedicated_worker.reset(token)


def test_real_firmware_real_spice_and_feedback(enable):
    high = execute(fixture(True))
    low = execute(fixture(False))
    assert high['ok'], high
    assert low['ok'], low
    # 25-ohm modeled MCU output impedance and 1k load, not an idealized 5V.
    assert high['data']['reading_v'] == pytest.approx(5*1000/1025)
    assert low['data']['reading_v'] == pytest.approx(0, abs=1e-7)
    assert high['data']['mode'] == 'sampled_resistive_dc_uno'
    assert high['data']['guest_ms'] >= 4
    assert high['data']['snapshot_revision'] != low['data']['snapshot_revision']


def test_refuses_unsupported_and_never_returns_a_reading(enable):
    unmodelled = fixture()
    parts = json.loads(unmodelled['components_json'])
    parts[0]['metadataId'] = 'capacitor'
    unmodelled['components_json'] = json.dumps(parts)
    assert not execute(unmodelled)['ok']
    missing = copy.deepcopy(ARGS)
    missing['probe']['positive']['pinName'] = 'bogus'
    assert not execute(fixture(), missing)['ok']
    topology = fixture()
    wires = json.loads(topology['wires_json'])
    wires[0]['length_cm'] = 10
    topology['wires_json'] = json.dumps(wires)
    assert not execute(topology)['ok']
    assert not execute(fixture(), worker=False)['ok']
    assert not execute(fixture(), cancelled=True)['ok']


def test_timeout_and_firmware_validation(enable, monkeypatch, tmp_path):
    async def bad_build(*_):
        return SimpleNamespace(success=True, hex_content='not hex'), None
    monkeypatch.setattr(server_compile, '_build', bad_build)
    assert not execute(fixture())['ok']

    async def build(*_):
        return SimpleNamespace(success=True, hex_content=HEX), None
    monkeypatch.setattr(server_compile, '_build', build)
    (tmp_path / 'unoResistiveCosim.mjs').write_text('while(true){}', encoding='utf8')
    monkeypatch.setenv('POWERX_AI_ANALOG_BUNDLE_DIR', str(tmp_path))
    monkeypatch.setattr(server_resistive_cosim, '_TIMEOUT_SECONDS', .15)
    assert 'timed out' in execute(fixture())['error']


def test_gpio_released_after_driving_is_not_latched_high(enable, monkeypatch):
    # sbi DDRB5; sbi PORTB5; cbi DDRB5; spin. The 1k load grounds
    # the now high-Z pad with pull-up still enabled; a sticky output would return ~4.88V.
    words = [0x9A25, 0x9A2D, 0x9825, 0xCFFF]
    data = [v for w in words for v in (w & 255, w >> 8)]
    record = [len(data), 0, 0, 0, *data]
    release_hex = ':' + bytes(record + [(-sum(record)) & 255]).hex().upper() + '\n:00000001FF\n'
    async def build(*_):
        return SimpleNamespace(success=True, hex_content=release_hex), None
    monkeypatch.setattr(server_compile, '_build', build)
    result = execute(fixture())
    assert result['ok'], result
    # The existing netlist builder models the enabled pull-up as 45k.
    assert result['data']['reading_v'] == pytest.approx(5 * 1000 / 46000)


def test_tool_is_strictly_opt_in_and_worker_only(monkeypatch):
    from app.ai.server_tools import server_allowed_tool_names
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_ANALOG_SNAPSHOT', '1')
    monkeypatch.delenv('POWERX_AI_UNO_RESISTIVE_COSIM', raising=False)
    assert 'simulate_uno_resistive' not in server_allowed_tool_names('act', True)
    monkeypatch.setenv('POWERX_AI_UNO_RESISTIVE_COSIM', '1')
    assert 'simulate_uno_resistive' in server_allowed_tool_names('act', True)
    assert 'simulate_uno_resistive' not in server_allowed_tool_names('act', False)
    assert 'simulate_uno_resistive' not in server_allowed_tool_names('suggest', True)
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'embedded')
    assert 'simulate_uno_resistive' not in server_allowed_tool_names('act', True)


def test_real_queued_compile_to_solved_circuit(monkeypatch, bundle):
    import os
    import uuid
    import pytest
    from app.ai import board_queue, jobs, run_worker

    url = os.environ.get('TEST_AI_JOBS_DATABASE_URL')
    root = os.environ.get('TEST_AI_LIBRARY_ARDUINO_ROOT')
    if not url or not root:
        pytest.skip('requires disposable PostgreSQL and provisioned Arduino Uno core')
    asyncpg = pytest.importorskip('asyncpg')
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_ANALOG_SNAPSHOT', '1')
    monkeypatch.setenv('POWERX_AI_UNO_RESISTIVE_COSIM', '1')
    monkeypatch.setenv('POWERX_AI_ANALOG_BUNDLE_DIR', str(bundle))
    monkeypatch.setenv('ARDUINO_DIRECTORIES_DATA', str(Path(root) / 'data'))
    monkeypatch.setenv('ARDUINO_DIRECTORIES_DOWNLOADS', str(Path(root) / 'downloads'))
    monkeypatch.setenv('ARDUINO_DIRECTORIES_USER', str(Path(root) / 'user'))
    monkeypatch.setattr(server_compile.arduino_cli, 'cli_path', str(Path(root) / 'bin/arduino-cli'))
    monkeypatch.setattr(board_queue, '_schema_ready', False)
    monkeypatch.setattr(board_queue, 'POLL_SECONDS', .01)

    async def scenario():
        monkeypatch.setattr(board_queue, '_schema_lock', asyncio.Lock())
        admin = await asyncpg.connect(url)
        schema = 'test_cosim_' + uuid.uuid4().hex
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
            sketch = 'void setup(){pinMode(2,INPUT);pinMode(13,OUTPUT);} void loop(){digitalWrite(13,digitalRead(2));}'
            ws = fixture(True)
            board = json.loads(ws['boards_json'])[0]
            board.update({'languageMode': 'arduino', 'activeFileGroupId': 'g'})
            ws['boards_json'] = json.dumps([board])
            ws['file_groups'] = [{'groupId':'g', 'files':[{'name':'sketch.ino', 'content':sketch}]}]
            ws['files'] = [{'name':'sketch.ino','content':sketch}]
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
            req = {'id':'job', 'lease_token':'lease', 'tool_index':0}
            reply = await asyncio.wait_for(board_queue.submit_and_wait(pool, req, 'simulate_uno_resistive',
                json.dumps({**ARGS, 'milliseconds':20})), 70)
            assert reply['ok'], reply
            assert reply['data']['mode'] == 'sampled_resistive_dc_uno'
            assert reply['data']['reading_v'] == pytest.approx(5*1000/1025)
            assert 'hex' not in json.dumps(reply).lower()
            await pool.execute("UPDATE powerx_ai_jobs SET tool_index=1,cancel_requested=true WHERE id='job'")
            assert await board_queue.submit_and_wait(pool, {**req,'tool_index':1}, 'simulate_uno_resistive', json.dumps(ARGS)) is None
        finally:
            if worker:
                stop.set()
                await asyncio.wait_for(worker, 10)
            if pool:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()
    asyncio.run(scenario())
