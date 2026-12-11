import asyncio
import json
import os
from pathlib import Path

import pytest

from app.ai.avr_session import UnoSessions
from app.ai.saved_uno_circuit import project
from app.ai.saved_uno_session import execute_saved_uno
from app.ai.worker_role import dedicated_worker


def traffic_workspace():
    sketch = (Path(__file__).parent / 'fixtures/uno-traffic/uno-traffic.ino').read_text()
    files = [{'name': 'sketch.ino', 'content': sketch}]
    def end(part, pin):
        return {'componentId': part, 'pinName': pin}
    def wire(a, ap, b, bp):
        return {'start': end(a, ap), 'end': end(b, bp)}
    parts = [{'id': 'button', 'metadataId': 'pushbutton-6mm', 'properties': {'pressed': False}}]
    wires = [wire('uno', '4', 'button', '1.r'), wire('button', '2.l', 'uno', 'GND.2')]
    for color, pin in zip(('red', 'yellow', 'green'), ('8', '9', '10')):
        r, led = f'r-{color}', f'led-{color}'
        # Persist contradictory UI values: readings must use the real solved diode branch.
        parts.extend([{'id': led, 'metadataId': 'led', 'properties': {'color': color, 'value': True, 'brightness': 1}},
                      {'id': r, 'metadataId': 'resistor', 'properties': {'value': '330 Ω'}}])
        wires.extend([wire('uno', pin, r, '1'), wire(r, '2', led, 'A'), wire(led, 'C', 'uno', 'GND.1')])
    return {'active_board_id': 'uno',
            'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno', 'activeFileGroupId': 'group'}]),
            'components_json': json.dumps(parts), 'wires_json': json.dumps(wires), 'files': files,
            'file_groups': [{'groupId': 'group', 'files': files}]}


def test_projects_ordinary_distinct_led_branches_and_pushbutton():
    circuit = project(traffic_workspace())
    assert circuit['gpio'] == ['10', '4', '8', '9']
    assert circuit['buttonPin'] == '4'
    assert circuit['components'][1]['properties'] == {'color': 'red'}


@pytest.mark.parametrize('case', ['bad_pin', 'omitted_wire', 'same_contact', 'duplicate_gpio', 'extra_wire',
                                 'no_series_resistor', 'length', 'unknown_part', 'identifier', 'breadboard', 'multi_board'])
def test_unsupported_saved_wiring_is_refused(case):
    ws = traffic_workspace()
    b, c, w = (json.loads(ws[k]) for k in ('boards_json', 'components_json', 'wires_json'))
    if case == 'bad_pin': w[0]['start']['pinName'] = '14'
    if case == 'omitted_wire': w.pop()
    if case == 'same_contact': w[1]['start']['pinName'] = '1.l'
    if case == 'duplicate_gpio': w[2]['start']['pinName'] = '4'
    if case == 'extra_wire': w.append(w[0])
    if case == 'no_series_resistor': w[2]['end'] = w[3]['end']; w.pop(3)
    if case == 'length': w[0]['length_cm'] = 4
    if case == 'unknown_part': c[1]['metadataId'] = 'neopixel'
    if case == 'identifier': c[1]['id'] = 'bad;card'
    if case == 'breadboard': c[1]['seatedOn'] = 'bb'
    if case == 'multi_board': b.append({'id': 'other', 'boardKind': 'arduino-uno'})
    for k, v in zip(('boards_json', 'components_json', 'wires_json'), (b, c, w)):
        ws[k] = json.dumps(v)
    with pytest.raises((ValueError, KeyError)):
        project(ws)


def test_cosim_tool_schema_is_opt_in(monkeypatch):
    from app.ai.server_tools import server_tools_for_mode
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_AVR_SESSION', '1')
    monkeypatch.delenv('POWERX_AI_SAVED_UNO_COSIM', raising=False)
    def read():
        return next(t['function'] for t in server_tools_for_mode('act', True) if t['function']['name'] == 'read_serial')
    assert 'advance_ms' not in read()['parameters']['properties']
    monkeypatch.setenv('POWERX_AI_SAVED_UNO_COSIM', '1')
    assert read()['parameters']['properties']['advance_ms']['maximum'] == 1000
    assert 'not live editor' in read()['description']


def check_lamps(data, on):
    leds = {led['component_id']: led for led in data['reading']['leds']}
    assert set(leds) == {'led-red', 'led-yellow', 'led-green'}
    for name, led in leds.items():
        if name == f'led-{on}':
            assert 0.004 < led['current_a'] < 0.011, led
            assert 1.7 < led['anode_to_cathode_v'] < 2.4, led
        else:
            assert abs(led['current_a']) < 1e-6, led


async def exercise_traffic(send):
    async def call(operation, args=None):
        result = await send(operation, args)
        assert result['ok'], result
        return result['data']
    started = await call('start_simulation')
    check_lamps(started, 'green')
    assert started['reading']['button']['logic'] == 'HIGH'
    assert started['reading']['button']['input_v'] == pytest.approx(5, abs=.002)
    still = await call('read_serial', {'advance_ms': 0})
    assert still['guest_ms'] == started['guest_ms'] and still['transitions'] == []
    down = await call('control_button', {'component_id': 'button', 'action': 'press'})
    assert down['reading']['button']['logic'] == 'LOW'
    assert 0 <= down['reading']['button']['input_v'] < .001
    up = await call('control_button', {'component_id': 'button', 'action': 'release'})
    assert up['reading']['button']['logic'] == 'HIGH'
    yellow = await call('read_serial', {'advance_ms': 1000})
    check_lamps(yellow, 'yellow')
    assert 'REQUEST\r\nRELEASE\r\nYELLOW\r\n' in yellow['serial']
    assert yellow['transitions'][0]['guest_ms'] == pytest.approx(1000, abs=3)
    for _ in range(2):
        red = await call('read_serial', {'advance_ms': 1000})
    check_lamps(red, 'red')
    for _ in range(4):
        green = await call('read_serial', {'advance_ms': 1000})
    check_lamps(green, 'green')
    assert green['serial'] == 'GREEN\r\nREQUEST\r\nRELEASE\r\nYELLOW\r\nRED\r\nGREEN\r\n'
    # No second press: next cycle runs on normal timer through every light.
    colors = []
    for _ in range(12):
        next_phase = await call('read_serial', {'advance_ms': 1000})
        for event in next_phase['transitions']:
            idx = max(range(3), key=event['led_current_a'].__getitem__)
            colors.append(['red', 'yellow', 'green'][idx])
    assert colors == ['yellow', 'red', 'green']
    assert (await call('stop_simulation'))['running'] is False
    assert not (await send('read_serial', None))['ok']


def test_real_avr_and_spice_with_actual_compile(monkeypatch):
    from app.ai import server_compile
    node, bundle, arduino = (os.environ.get(k) for k in ('POWERX_TEST_NODE', 'POWERX_TEST_ANALOG_BUNDLE', 'TEST_AI_LIBRARY_ARDUINO_ROOT'))
    if not all((node, bundle, arduino)):
        pytest.skip('Requires Node, built analog worker bundle and provisioned Arduino AVR core')
    for key, val in {'POWERX_AI_BOARD_TOOLS': 'external', 'POWERX_AI_AVR_SESSION': '1',
                     'POWERX_AI_AVR_NODE': node, 'POWERX_AI_SAVED_UNO_COSIM': '1',
                     'POWERX_AI_ANALOG_BUNDLE_DIR': bundle,
                     **{f'ARDUINO_DIRECTORIES_{d.upper()}': f'{arduino}/{d}' for d in ('data', 'downloads', 'user')}}.items():
        monkeypatch.setenv(key, val)
    monkeypatch.setattr(server_compile.arduino_cli, 'cli_path', f'{arduino}/bin/arduino-cli')

    async def run():
        uno, abort, ws = UnoSessions(), asyncio.Event(), traffic_workspace()
        async def send(operation, args):
            return await execute_saved_uno(uno, {'job_id': 'job', 'owner_id': 'owner', 'parent_lease': 'lease',
                                          'operation': operation, 'arguments': json.dumps(args or {})}, ws, abort)
        try:
            await exercise_traffic(send)
            parts = json.loads(ws['components_json'])
            next(p for p in parts if p['id'] == 'r-green')['properties']['value'] = '1kΩ'
            ws['components_json'] = json.dumps(parts)
            started = await send('start_simulation', None)
            assert started['ok'], started
            green = started['data']['reading']['leds'][2]
            assert green['component_id'] == 'led-green' and .002 < green['current_a'] < .003
            child = uno.session.child
            assert not (await send('control_button', {'component_id': 'led-green', 'action': 'press'}))['ok']
            ws['files'][0]['content'] += '\n// Change frozen snapshot'
            assert not (await send('read_serial', None))['ok']
            assert (await send('stop_simulation', None))['ok']
            assert child.returncode is not None and uno.session is None
        finally:
            await uno.close()
    token = dedicated_worker.set(True)
    try:
        asyncio.run(run())
    finally:
        dedicated_worker.reset(token)


def test_real_worker_queue_and_peak_rss(tmp_path):
    """Opt-in Linux canary. Samples the real standalone worker and descendant RSS.

    No web, assistant/model process, PostgreSQL, or test driver RSS is included.
    RSS sums can count shared pages twice. /proc sampling can miss brief peaks;
    the worker and Node high-water marks are independently reported as well.
    """
    import sys
    import uuid
    from urllib.parse import urlencode

    url, node, bundle, arduino = (os.environ.get(k) for k in ('TEST_AI_JOBS_DATABASE_URL', 'POWERX_TEST_NODE',
                'POWERX_TEST_ANALOG_BUNDLE', 'TEST_AI_LIBRARY_ARDUINO_ROOT'))
    if not all((url, node, bundle, arduino)) or sys.platform != 'linux':
        pytest.skip('Requires disposable PostgreSQL, Linux /proc, Node, analog bundle and Uno AVR core')
    asyncpg = pytest.importorskip('asyncpg')
    from app.ai import board_queue

    node_exe = str(Path(node).resolve())

    async def run():
        admin = await asyncpg.connect(url)
        schema = 'test_traffic_' + uuid.uuid4().hex
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        scoped = url + ('&' if '?' in url else '?') + urlencode({'search_path': schema})
        proc = sampler = pool = None
        metrics = dict.fromkeys(('worker_hwm_kib', 'node_hwm_kib', 'runtime_tree_rss_kib',
                                 'compile_tree_rss_kib', 'compiler_children_rss_kib', 'worker_idle_rss_kib'), 0)

        def snapshot(pid):
            try:
                status = dict(line.split(':', 1) for line in Path(f'/proc/{pid}/status').read_text().splitlines())
                exe = os.readlink(f'/proc/{pid}/exe')
                return exe, int(status['VmRSS'].split()[0]), int(status['VmHWM'].split()[0])
            except (OSError, KeyError, ValueError):
                return '', 0, 0

        def descendants(pid):
            # Subprocesses can be forked from any native thread, including Go compiler threads.
            pending, seen = [pid], {pid}
            while pending:
                parent = pending.pop()
                for entry in Path(f'/proc/{parent}/task').glob('*/children'):
                    try:
                        children = set(map(int, entry.read_text().split())) - seen
                    except OSError:
                        continue
                    seen.update(children)
                    pending.extend(children)
            return seen - {pid}

        async def sample():
            while proc.returncode is None:
                _, worker, hwm = snapshot(proc.pid)
                metrics['worker_hwm_kib'] = max(metrics['worker_hwm_kib'], hwm)
                kids = [snapshot(pid) for pid in descendants(proc.pid)]
                nodes = [(rss, peak) for exe, rss, peak in kids if exe == node_exe]
                compiler = sum(rss for exe, rss, _ in kids if exe and exe != node_exe)
                if nodes:
                    metrics['runtime_tree_rss_kib'] = max(metrics['runtime_tree_rss_kib'], worker + sum(rss for rss, _ in nodes))
                    metrics['node_hwm_kib'] = max(metrics['node_hwm_kib'], *(peak for _, peak in nodes))
                if compiler:
                    metrics['compiler_children_rss_kib'] = max(metrics['compiler_children_rss_kib'], compiler)
                    metrics['compile_tree_rss_kib'] = max(metrics['compile_tree_rss_kib'], worker + compiler)
                if not nodes and not compiler:
                    metrics['worker_idle_rss_kib'] = max(metrics['worker_idle_rss_kib'], worker)
                await asyncio.sleep(.007)

        try:
            pool = await asyncpg.create_pool(scoped, min_size=1, max_size=3)
            await pool.execute('''CREATE TABLE users (id uuid PRIMARY KEY, blocked boolean DEFAULT false);
                CREATE TABLE app_settings (key text PRIMARY KEY, value text NOT NULL DEFAULT '',
                    updated_at timestamptz NOT NULL DEFAULT now());''')
            env = {**os.environ, 'AUTH_DATABASE_URL': scoped, 'JWT_SECRET': 'local-canary-' + uuid.uuid4().hex,
                   'POWERX_AI_BOARD_TOOLS': 'external', 'POWERX_AI_AVR_SESSION': '1',
                   'POWERX_AI_AVR_NODE': node, 'POWERX_AI_SAVED_UNO_COSIM': '1',
                   'POWERX_AI_ANALOG_BUNDLE_DIR': bundle, 'PATH': f'{arduino}/bin:' + os.environ['PATH'],
                   'DATA_DIR': str(tmp_path / 'data'),
                   'PYTHONPATH': str(Path(__file__).resolve().parents[1]),
                   **{f'ARDUINO_DIRECTORIES_{d.upper()}': f'{arduino}/{d}' for d in ('data', 'downloads', 'user')}}
            log = tmp_path / 'worker.log'
            with log.open('wb') as out:
                proc = await asyncio.create_subprocess_exec(sys.executable, '-m', 'app.ai.run_worker',
                                                           env=env, stdout=out, stderr=out)
            sampler = asyncio.create_task(sample())
            async with asyncio.timeout(20):
                while 'acquired its database lock' not in log.read_text(errors='replace'):
                    assert proc.returncode is None, log.read_text(errors='replace')
                    await asyncio.sleep(.05)
            owner = uuid.uuid4()
            await pool.execute('INSERT INTO users (id) VALUES ($1)', owner)
            await pool.execute('''INSERT INTO powerx_ai_jobs (id, owner_id, status, phase, mode, context, workspace,
                messages, lease_token, lease_until) VALUES ('traffic', $1, 'running', 'tool_running', 'act', '{}',
                $2::jsonb, '[]', 'lease', now()+interval '2 minutes')''', owner, json.dumps(traffic_workspace()))

            async def send(operation, args):
                idx = await pool.fetchval("UPDATE powerx_ai_jobs SET tool_index=tool_index+1 WHERE id='traffic' RETURNING tool_index")
                return await board_queue.submit_and_wait(pool, {'id': 'traffic', 'lease_token': 'lease',
                        'tool_index': idx}, operation, json.dumps(args or {}))
            await asyncio.wait_for(exercise_traffic(send), 85)
            print('Traffic memory (KiB, no web):', json.dumps(metrics, sort_keys=True))
            assert 0 < metrics['runtime_tree_rss_kib'] < 500_000_000 // 1024
            assert metrics['compile_tree_rss_kib'] > 0 and metrics['node_hwm_kib'] > 0
        finally:
            if sampler:
                sampler.cancel()
                await asyncio.gather(sampler, return_exceptions=True)
            if proc and proc.returncode is None:
                proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), 10)
                except TimeoutError:
                    proc.kill()
                    await proc.wait()
            if pool:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()
    asyncio.run(run())
