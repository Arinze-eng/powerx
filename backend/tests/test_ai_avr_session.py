"""Opt-in E2E: local PostgreSQL + real Arduino compiler + bundled AVR engine."""
import asyncio
import json
import os
from pathlib import Path
import uuid

import pytest

from app.ai.worker_role import dedicated_worker


@pytest.mark.parametrize('value,expected', [('embedded', False), ('external', True)])
def test_uno_fixture_tool_gate(monkeypatch, value, expected):
    from app.ai.server_tools import server_allowed_tool_names

    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', value)
    monkeypatch.setenv('POWERX_AI_AVR_SESSION', '1')
    assert ('avr_session' in server_allowed_tool_names('act', True)) is expected
    assert 'avr_session' not in server_allowed_tool_names('act', False)
    assert 'avr_session' not in server_allowed_tool_names('ask', True)
    assert 'read_live_measurements' not in server_allowed_tool_names('act', True)


def test_real_uno_session_on_board_queue(monkeypatch):
    url = os.environ.get('TEST_AI_JOBS_DATABASE_URL')
    if not (url and os.environ.get('POWERX_AI_AVR_NODE') and os.environ.get('POWERX_AI_AVR_BUNDLE')):
        pytest.skip('Requires disposable PostgreSQL, local Arduino core and bundled Node runner')
    asyncpg = pytest.importorskip('asyncpg')
    from app.ai import board_queue, run_worker
    from app.ai.avr_session import UnoSessions

    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_AVR_SESSION', '1')
    monkeypatch.setattr(board_queue, '_schema_ready', False)
    monkeypatch.setattr(board_queue, 'POLL_SECONDS', 0.01)
    sketch = (Path(__file__).parent / 'fixtures/uno-interactive/uno-interactive.ino').read_text()
    workspace = {
        'board_type': 'arduino-uno', 'boards_json': '[]', 'components_json': '[]',
        'files': [{'name': 'sketch.ino', 'content': sketch}],
    }

    async def run():
        monkeypatch.setattr(board_queue, '_schema_lock', asyncio.Lock())
        admin = await asyncpg.connect(url)
        schema = 'test_uno_' + uuid.uuid4().hex
        await admin.execute(f'CREATE SCHEMA {schema}')
        pool = worker = None
        stop = asyncio.Event()
        instances = []
        real_init = UnoSessions.__init__

        def remember(instance):
            real_init(instance)
            instances.append(instance)

        monkeypatch.setattr(UnoSessions, '__init__', remember)
        try:
            pool = await asyncpg.create_pool(url, min_size=1, max_size=6,
                                             server_settings={'search_path': schema})
            await pool.execute('''CREATE TABLE users (id uuid PRIMARY KEY, blocked boolean DEFAULT false);
                CREATE TABLE powerx_ai_jobs (id text PRIMARY KEY, owner_id uuid REFERENCES users(id),
                lease_token text, lease_until timestamptz, tool_index integer, phase text, status text,
                mode text, cancel_requested boolean, workspace jsonb, design_locked boolean NOT NULL DEFAULT false);
                CREATE TABLE powerx_ai_board_tools (
                    job_id text PRIMARY KEY REFERENCES powerx_ai_jobs(id) ON DELETE CASCADE,
                    request_id uuid NOT NULL, parent_lease text NOT NULL, tool_index integer NOT NULL,
                    operation text NOT NULL, arguments text NOT NULL, status text NOT NULL,
                    result jsonb, queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                    CHECK (operation IN ('compile','simulate_firmware','search_libraries')));
            ''')  # Explicitly exercise upgrade from the base schema, not just fresh install.
            for job, lease, owner in [('one', 'lease-one', uuid.uuid4()), ('two', 'lease-two', uuid.uuid4())]:
                await pool.execute('INSERT INTO users (id) VALUES ($1)', owner)
                await pool.execute('''INSERT INTO powerx_ai_jobs (id,owner_id,lease_token,lease_until,tool_index,phase,status,mode,cancel_requested,workspace) VALUES ($1,$2,$3,now()+interval '1 minute',
                    0,'tool_running','running','act',false,$4)''', job, owner, lease, json.dumps(workspace))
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

            async def command(action, job='one', **args):
                step = await pool.fetchval('''UPDATE powerx_ai_jobs SET tool_index=tool_index+1
                    WHERE id=$1 RETURNING tool_index''', job)
                request = {'id': job, 'lease_token': f'lease-{job}', 'tool_index': step}
                return await asyncio.wait_for(board_queue.submit_and_wait(
                    pool, request, 'avr_session', json.dumps(dict(action=action, **args))), 40)

            async def assert_output(action, output, **args):
                reply = await command(action, **args)
                assert reply['ok'], reply
                assert reply['data']['serial_output'] == output, reply
                assert 'hex' not in reply['data']
                return reply['data']

            await assert_output('start', 'READY\r\n')
            assert not (await command('read_serial', job='two'))['ok']
            assert not (await command('start', job='two'))['ok']
            assert not (await command('button', pressed='yes'))['ok']
            await assert_output('button', 'DOWN:1\r\n', pressed=True)
            await assert_output('write_serial', 'RX:113:1\r\n', text='q')
            await assert_output('button', 'UP:2\r\n', pressed=False)
            await assert_output('write_serial', 'RX:107:2\r\n', text='k')
            a = await assert_output('read_serial', '', advance_ms=0)
            b = await assert_output('read_serial', '', advance_ms=0)
            assert a['guest_ms'] == b['guest_ms']
            original = instances[0].session.child
            assert not (await assert_output('stop', ''))['running']
            assert original.returncode is not None
            assert not (await command('read_serial'))['ok']

            await assert_output('start', 'READY\r\n')
            # Each read steps the *same* CPU. Cumulative guest runtime closes it.
            for _ in range(20):
                last = await assert_output('read_serial', '', advance_ms=250)
            assert not last['running'] and 5000 <= last['guest_ms'] < 5001
            assert not (await command('read_serial'))['ok']

            await assert_output('start', 'READY\r\n')
            flood = await command('write_serial', text='!', advance_ms=250)
            assert flood['ok'] and len(flood['data']['serial_output']) == 2048, flood
            assert flood['data']['serial_dropped_bytes'] > 0
            original = instances[0].session.child
            await pool.execute("UPDATE powerx_ai_jobs SET cancel_requested=true WHERE id='one'")
            await asyncio.wait_for(original.wait(), 4)
            assert (await command('start', job='two'))['ok']
            original = instances[0].session.child
            await pool.execute("UPDATE powerx_ai_jobs SET lease_token='new-lease' WHERE id='two'")
            await asyncio.wait_for(original.wait(), 4)
            assert instances[0].session is None
        finally:
            if worker:
                stop.set()
                await asyncio.wait_for(worker, 10)
            if pool:
                await pool.close()
            await admin.execute(f'DROP SCHEMA {schema} CASCADE')
            await admin.close()

    # Avoid import-time Arduino core download/schema bootstrap in this canary.
    token = dedicated_worker.set(True)
    try:
        from app.ai import server_compile  # noqa: F401
    finally:
        dedicated_worker.reset(token)
    asyncio.run(run())
