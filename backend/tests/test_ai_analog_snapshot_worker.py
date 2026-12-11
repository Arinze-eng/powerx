"""Process-level parity with the checked-in frontend ngspice models (no browser/DB)."""
import asyncio
import json
from pathlib import Path
import shutil
import subprocess

import pytest

from app.ai import server_analog
from app.ai.server_tools import server_allowed_tool_names
from app.ai.worker_role import ANALOG_SNAPSHOT_OPERATIONS, dedicated_worker


@pytest.fixture(scope='module')
def analog_bundle(tmp_path_factory):
    root = Path(__file__).resolve().parents[2]
    if not shutil.which('node') or not (root / 'frontend/node_modules/esbuild').exists():
        pytest.skip('Real analog parity test needs Node 24 and frontend build dependencies')
    out = tmp_path_factory.mktemp('analog-bundle')
    subprocess.run(['node', 'frontend/scripts/build-analog-worker.mjs', str(out)], cwd=root, check=True)
    return out


def run(operation, workspace, args, *, as_worker=True, abort_before_start=False):
    token = dedicated_worker.set(as_worker)
    try:
        async def invoke():
            abort = asyncio.Event()
            if abort_before_start:
                abort.set()
            return await server_analog.execute_analog_snapshot(
                operation, workspace, json.dumps(args), design_locked=True, abort=abort,
            )
        return asyncio.run(invoke())
    finally:
        dedicated_worker.reset(token)


def enable(monkeypatch, bundle=None):
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_ANALOG_SNAPSHOT', '1')
    if bundle:
        monkeypatch.setenv('POWERX_AI_ANALOG_BUNDLE_DIR', str(bundle))


def wire(id_, c1, p1, c2, p2):
    return {'id': id_, 'start': {'componentId': c1, 'pinName': p1}, 'end': {'componentId': c2, 'pinName': p2}}


def canvas(waveform='dc', frequency=1000):
    return {
        'boards_json': '[]',
        'components_json': json.dumps([
            {'id': 'src', 'metadataId': 'signal-generator', 'properties': {
                'waveform': waveform, 'offset': 5 if waveform == 'dc' else 0, 'amplitude': 5, 'frequency': frequency,
            }},
            {'id': 'load', 'metadataId': 'resistor', 'properties': {'value': '1k'}},
        ]),
        'wires_json': json.dumps([wire('w1', 'src', 'SIG', 'load', '1'), wire('w2', 'load', '2', 'src', 'GND')]),
    }


def lead(pin):
    return {'component_id': 'load', 'pin': pin}


def test_analog_surface_opt_in_and_no_embedded_execution(monkeypatch):
    monkeypatch.setenv('POWERX_AI_ANALOG_SNAPSHOT', '1')
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'embedded')
    assert not (ANALOG_SNAPSHOT_OPERATIONS & server_allowed_tool_names('act', True))
    enable(monkeypatch)
    assert ANALOG_SNAPSHOT_OPERATIONS <= server_allowed_tool_names('act', True)
    assert not (ANALOG_SNAPSHOT_OPERATIONS & server_allowed_tool_names('act', False))
    assert not (ANALOG_SNAPSHOT_OPERATIONS & server_allowed_tool_names('ask', True))
    assert run('electrical_check', {}, {}, as_worker=False)['data']['status'] == 'worker_unavailable'


def test_real_dc_and_job_spec(monkeypatch, analog_bundle):
    enable(monkeypatch, analog_bundle)
    workspace = canvas()
    p = run('probe_voltage', workspace, {'positive': lead('2'), 'negative': lead('1'), 'measurement': 'dc'})
    assert p['ok'] and p['data']['reading_v'] == pytest.approx(-5)
    s = run('set_spec', workspace, {'targets': [
        {'component_id': 'load', 'pin': '1', 'reference_pin': '2', 'quantity': 'voltage', 'min': 6},
        {'component_id': 'load', 'pin': 'missing', 'quantity': 'voltage', 'min': 0},
    ]})
    assert s['ok'] and s['data']['scope'] == 'background_job_only'
    assert server_analog.SPEC_KEY not in workspace  # Only the parent job checkpoint publishes a validated spec.
    workspace[server_analog.SPEC_KEY] = s['data']['spec']
    c = run('electrical_check', workspace, {})
    assert c['ok'] and c['data']['solved'] and c['data']['design_locked']
    assert c['data']['snapshot_revision'] == p['data']['snapshot_revision']
    assert c['data']['parts'][1]['power_w'] == pytest.approx(.025)
    assert [m['value'] for m in c['data']['spec_misses']] == [5, None]
    rejected = run('set_spec', workspace, {'targets': [
        {'component_id': 'load', 'quantity': 'power', 'reference_pin': '2', 'min': 1},
    ]})
    assert rejected['data']['status'] == 'invalid_input'
    assert run('set_spec', workspace, {'targets': []})['data']['spec'] == []


def test_real_waveform_vectors_and_rejected_limits(monkeypatch, analog_bundle):
    enable(monkeypatch, analog_bundle)
    args = {'signals': [
        {'kind': 'voltage', 'positive': lead('1'), 'negative': lead('2')},
        {'kind': 'branch_current', 'branch_id': 'v_src'},
    ], 'window': {'start_s': 0, 'end_s': 0.01}, 'max_points_per_signal': 16}
    p = run('inspect_waveform', canvas('sine'), args)
    assert p['ok'], p
    voltage, current = p['data']['signals']
    assert voltage['frequency_hz'] == pytest.approx(1000, rel=.01)
    assert voltage['rms'] == pytest.approx(5 / 2**.5, rel=.01)
    assert current['peak_to_peak'] == pytest.approx(.01, rel=.01)
    assert current['unit'] == 'A' and len(voltage['samples']) <= 16
    check = run('electrical_check', canvas('sine'), {})
    assert check['data']['measurement_mode'] == 'transient-rms'
    assert check['data']['parts'][1]['power_mean_w'] == pytest.approx(.0125, rel=.01)
    assert run('inspect_waveform', canvas('sine'), {**args, 'max_step_s': 1e-12})['data']['status'] == 'budget_exceeded'
    args['signals'][1]['branch_id'] = 'unknown'
    missing = run('inspect_waveform', canvas('sine'), args)
    assert missing['data']['status'] == 'unmeasurable' and 'signals' not in missing['data']


def test_gpio_preflight_is_a_model_assumption_not_a_probe_drive(monkeypatch, analog_bundle):
    enable(monkeypatch, analog_bundle)
    workspace = {
        'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno'}]),
        'components_json': json.dumps([{'id': 'load', 'metadataId': 'resistor', 'properties': {'value': '1k'}}]),
        'wires_json': json.dumps([wire('w1', 'uno', '9', 'load', '1'), wire('w2', 'load', '2', 'uno', 'GND.1')]),
    }
    check = run('electrical_check', workspace, {})
    assert check['data']['mode'] == 'offline_forced_gpio_preflight_no_firmware'
    assert check['data']['parts'][1]['pins']['1']['volts'] == pytest.approx(5 * 1000 / (1000 + 25))
    instrument = run('probe_voltage', workspace, {'positive': lead('1'), 'negative': lead('2'), 'measurement': 'dc'})
    assert instrument['data']['mode'] == 'analog_snapshot_no_firmware_gpio'
    # In the probe's circuit there is no GPIO driver: the resistor simply ties
    # the point to ground. Do not transfer the preflight's 5 V to this reading.
    assert instrument['data']['reading_v'] == pytest.approx(0)
    scope = run('inspect_waveform', workspace, {
        'signals': [{'kind': 'branch_current', 'branch_id': 'v_uno_9'}],
        'window': {'start_s': 0, 'end_s': .01},
    })
    assert scope['data']['status'] == 'unmeasurable'


def test_floating_and_malformed_inputs_do_not_return_fake_voltage(monkeypatch, analog_bundle):
    enable(monkeypatch, analog_bundle)
    workspace = canvas()
    workspace['components_json'] = json.dumps([
        {'id': 'src', 'metadataId': 'battery-9v'}, {'id': 'load', 'metadataId': 'resistor'},
    ])
    workspace['wires_json'] = json.dumps([wire('w1', 'src', '+', 'load', '1'), wire('w2', 'load', '2', 'src', '−')])
    args = {'positive': lead('1'), 'negative': lead('2'), 'measurement': 'dc'}
    result = run('probe_voltage', workspace, args)
    assert result['ok'] and result['data']['reading_v'] == pytest.approx(9, rel=.002)
    missing = run('probe_voltage', workspace, {**args, 'negative': {'ground': True}})
    assert missing['data']['status'] == 'unmeasurable' and 'reading_v' not in missing['data']
    workspace[server_analog.SPEC_KEY] = [{'component_id': 'load', 'pin': '1', 'quantity': 'voltage', 'min': 0}]
    check = run('electrical_check', workspace, {})
    assert check['data']['spec_misses'][0]['value'] is None
    workspace['wires_json'] = json.dumps([wire('w1', 'src', '+', 'nonexistent', '1')])
    assert run('probe_voltage', workspace, args)['data']['status'] == 'invalid_snapshot'


def test_timeout_kills_blocked_worker_and_cancel_stops_before_spawn(tmp_path, monkeypatch):
    if not shutil.which('node'):
        pytest.skip('Test requires Node')
    enable(monkeypatch, tmp_path)
    (tmp_path / 'analogSnapshot.mjs').write_text('while (true) {}', encoding='utf-8')
    monkeypatch.setattr(server_analog, 'TIMEOUT_SECONDS', 0.2)
    assert run('electrical_check', canvas(), {})['data']['status'] == 'timeout'
    assert run('electrical_check', canvas(), {}, abort_before_start=True)['data']['status'] == 'cancelled'


def test_migrates_existing_postgres_board_queue_and_keeps_build_arg_limit(monkeypatch):
    import os
    import uuid
    from app.ai import board_queue

    url = os.environ.get('TEST_AI_JOBS_DATABASE_URL')
    if not url:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')

    enable(monkeypatch)

    async def scenario():
        schema = 'test_analog_' + uuid.uuid4().hex
        admin = await asyncpg.connect(url)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        try:
            async with asyncpg.create_pool(url, min_size=1, max_size=2, server_settings={'search_path': schema}) as pool:
                await pool.execute('''CREATE TABLE powerx_ai_jobs (id text PRIMARY KEY);
                    CREATE TABLE powerx_ai_board_tools (
                    job_id text PRIMARY KEY REFERENCES powerx_ai_jobs(id), operation text NOT NULL,
                    arguments text NOT NULL,
                    CHECK (operation IN ('compile','simulate_firmware','search_libraries')),
                    CHECK (octet_length(arguments) <= 1024));
                    INSERT INTO powerx_ai_jobs VALUES ('old'),('new'),('another');
                    INSERT INTO powerx_ai_board_tools VALUES ('old','compile','{}');''')
                monkeypatch.setattr(board_queue, '_schema_lock', asyncio.Lock())
                for _ in range(2):
                    monkeypatch.setattr(board_queue, '_schema_ready', False)
                    await board_queue.ensure_schema(pool)
                assert await pool.fetchval("SELECT operation FROM powerx_ai_board_tools WHERE job_id='old'") == 'compile'
                await pool.execute("INSERT INTO powerx_ai_board_tools VALUES ('new','set_spec',$1)", 'x' * 5000)
                with pytest.raises(asyncpg.CheckViolationError):
                    await pool.execute("INSERT INTO powerx_ai_board_tools VALUES ('another','compile',$1)", 'x' * 1025)
                with pytest.raises(asyncpg.CheckViolationError):
                    await pool.execute("INSERT INTO powerx_ai_board_tools VALUES ('another','inspect_waveform',$1)", 'x' * 16385)
        finally:
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()

    asyncio.run(scenario())
