"""Durability and isolation contract against a disposable PostgreSQL schema."""
import asyncio
import json
import os
import uuid

import pytest

from app.ai import history_outbox, jobs
from app.auth import db
from app.simulation_history import service as history

URL = os.environ.get('TEST_AI_JOBS_DATABASE_URL')
pytestmark = pytest.mark.skipif(not URL, reason='isolated PostgreSQL URL not configured')


def test_completed_job_outbox_recovery_and_races(monkeypatch):
    asyncpg = pytest.importorskip('asyncpg')

    async def run():
        schema = 'test_history_' + uuid.uuid4().hex
        admin = await asyncpg.connect(URL)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = await asyncpg.create_pool(URL, min_size=1, max_size=8, server_settings={'search_path': schema})
        try:
            await pool.execute('CREATE TABLE users(id uuid PRIMARY KEY, blocked boolean NOT NULL DEFAULT false)')
            owner, other = str(uuid.uuid4()), str(uuid.uuid4())
            await pool.execute('INSERT INTO users(id) VALUES($1::uuid),($2::uuid)', owner, other)
            async def get_pool():
                return pool
            monkeypatch.setattr(jobs, '_pool', get_pool)
            monkeypatch.setattr(db, 'get_pool', get_pool)
            monkeypatch.setattr(jobs, '_schema_ready', False)
            monkeypatch.setattr(jobs, '_schema_lock', asyncio.Lock())
            monkeypatch.setattr(history, '_schema_ready', False)
            monkeypatch.setattr(history, '_schema_lock', asyncio.Lock())
            await jobs.ensure_schema()
            workspace = {'name': 'Blink', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
                         'boards_json': '[{"id":"uno","boardKind":"arduino-uno"}]',
                         'components_json': '[]', 'wires_json': '[]', 'file_groups': [],
                         'files': [{'name': 'main.ino', 'content': 'committed'}]}
            messages = [{'role': 'user', 'content': [{'type': 'text', 'text': 'look'},
                        {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,SECRET'}}]},
                        {'role': 'assistant', 'content': 'Finished without running simulation.'}]

            async def new_job(user=owner):
                ident, token = uuid.uuid4().hex, uuid.uuid4().hex
                await pool.execute('''INSERT INTO powerx_ai_jobs
                    (id,owner_id,status,phase,mode,context,workspace,messages,lease_token,lease_until)
                    VALUES($1,$2::uuid,'running','model','act','{}'::jsonb,$3::jsonb,$4::jsonb,$5,now()+interval '1 minute')''',
                    ident, user, json.dumps(workspace), '[]', token)
                return {'id': ident, 'owner_id': user, 'lease_token': token}

            # The history table is absent: terminal checkpoint and obligation still commit.
            j = await new_job()
            await jobs._save(pool, j, status='completed', phase='done', messages=messages)
            assert j['status'] == 'completed'
            out = await pool.fetchrow('SELECT * FROM powerx_ai_history_outbox WHERE job_id=$1', j['id'])
            assert out and out['processed_at'] is None
            assert await pool.fetchval("SELECT to_regclass('simulation_history') IS NULL")
            # Simulate export outage and later restart; no external work is rerun.
            actual_schema = history.ensure_schema
            async def unavailable():
                raise RuntimeError('history unavailable')
            monkeypatch.setattr(history, 'ensure_schema', unavailable)
            with pytest.raises(RuntimeError):
                await history_outbox.export_one(pool)
            assert await pool.fetchval('SELECT status FROM powerx_ai_jobs WHERE id=$1', j['id']) == 'completed'
            monkeypatch.setattr(history, 'ensure_schema', actual_schema)
            await history.ensure_schema()
            # A failure after INSERT must roll back both the history row and marker.
            await pool.execute("""CREATE FUNCTION fail_marker() RETURNS trigger AS $$
                BEGIN RAISE EXCEPTION 'injected marker failure'; END; $$ LANGUAGE plpgsql""")
            await pool.execute("""CREATE TRIGGER fail_marker BEFORE UPDATE ON powerx_ai_history_outbox
                FOR EACH ROW EXECUTE FUNCTION fail_marker()""")
            with pytest.raises(asyncpg.RaiseError):
                await history_outbox.export_one(pool)
            assert not await pool.fetchval('SELECT count(*) FROM simulation_history')
            assert await pool.fetchval('SELECT processed_at IS NULL FROM powerx_ai_history_outbox WHERE job_id=$1', j['id'])
            await pool.execute('DROP TRIGGER fail_marker ON powerx_ai_history_outbox')
            # Competing exporters serialize and cannot create duplicate entries.
            results = await asyncio.gather(history_outbox.export_one(pool), history_outbox.export_one(pool))
            assert sorted(results) == [False, True]
            assert not await history_outbox.export_one(pool)  # lost ACK / replay
            items, _ = await history.list_for_user(owner, 30, 0)
            assert len(items) == 1 and items[0]['name'].startswith('Server task result (not a simulation)')
            eid = out['history_id']
            item = await history.get_for_user(owner, eid)
            assert item['snapshot']['active_board_id'] == 'uno'
            assert item['snapshot']['files'][0]['content'] == 'committed'
            assert item['snapshot']['ai_history'][-1]['content'] == messages[-1]['content']
            assert 'SECRET' not in json.dumps(item['snapshot'])
            assert '[image attached]' in json.dumps(item['snapshot'])
            assert await history.get_for_user(other, eid) is None
            assert not await history.delete_for_user(other, eid)
            assert await history.delete_for_user(owner, eid)
            assert not await history_outbox.export_one(pool)
            assert await history.get_for_user(owner, eid) is None
            assert await pool.fetchval('SELECT processed_at IS NOT NULL FROM powerx_ai_history_outbox WHERE job_id=$1', j['id'])

            # Cancellation holds the row lock first; completion waits and sees it.
            cancelled = await new_job()
            async with pool.acquire() as conn:
                async with conn.transaction():
                    await conn.execute("UPDATE powerx_ai_jobs SET cancel_requested=true WHERE id=$1", cancelled['id'])
                    saving = asyncio.create_task(jobs._save(pool, cancelled, status='completed', phase='done', messages=messages))
                    await asyncio.sleep(.05)
                    assert not saving.done()
                await saving
            assert cancelled['status'] == 'cancelled'
            assert not await pool.fetchval('SELECT count(*) FROM powerx_ai_history_outbox WHERE job_id=$1', cancelled['id'])
            # If completion wins, a later cancellation cannot undo its obligation.
            won = await new_job(other)
            await jobs._save(pool, won, status='completed', phase='done', messages=messages)
            response = await jobs.cancel(won['id'], {'id': other})
            assert response['status'] == 'completed'
            assert await history_outbox.export_one(pool)
            assert len((await history.list_for_user(other, 30, 0))[0]) == 1
            assert len((await history.list_for_user(owner, 30, 0))[0]) == 0

            # Expired workers cannot generate a completed job or an obligation.
            expired = await new_job()
            await pool.execute("UPDATE powerx_ai_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", expired['id'])
            with pytest.raises(jobs.LostLease):
                await jobs._save(pool, expired, status='completed', phase='done', messages=messages)
            assert not await pool.fetchval('SELECT count(*) FROM powerx_ai_history_outbox WHERE job_id=$1', expired['id'])
            # A malformed result backs off rather than starving another user's history.
            malformed = await new_job()
            await pool.execute("UPDATE powerx_ai_jobs SET workspace='[]'::jsonb WHERE id=$1", malformed['id'])
            await jobs._save(pool, malformed, status='completed', phase='done', messages=messages)
            following = await new_job(other)
            await jobs._save(pool, following, status='completed', phase='done', messages=messages)
            assert not await history_outbox.export_one(pool)
            assert await pool.fetchval('SELECT retry_after > now() FROM powerx_ai_history_outbox WHERE job_id=$1', malformed['id'])
            assert await history_outbox.export_one(pool)
            assert await pool.fetchval('SELECT processed_at IS NOT NULL FROM powerx_ai_history_outbox WHERE job_id=$1', following['id'])

            # Restart the worker with a committed obligation; no provider call is needed.
            recovery = await new_job()
            await jobs._save(pool, recovery, status='completed', phase='done', messages=messages)
            async def no_claim(_pool):
                return None
            async def forbidden_model(*args, **kwargs):
                raise AssertionError('history export must not call a model')
            monkeypatch.setattr(jobs, '_claim', no_claim)
            monkeypatch.setattr(jobs, '_complete_once', forbidden_model)
            monkeypatch.setattr(jobs, 'POLL_SECONDS', .01)
            worker = asyncio.create_task(jobs._worker_loop())
            try:
                async def exported():
                    while not await pool.fetchval('SELECT processed_at IS NOT NULL FROM powerx_ai_history_outbox WHERE job_id=$1', recovery['id']):
                        await asyncio.sleep(.01)
                await asyncio.wait_for(exported(), 2)
            finally:
                worker.cancel()
                await asyncio.gather(worker, return_exceptions=True)
            # Account deletion removes job, outbox/tombstone, and history.
            await pool.execute('DELETE FROM users WHERE id=$1::uuid', other)
            assert not await pool.fetchval('SELECT count(*) FROM powerx_ai_history_outbox WHERE owner_id=$1::uuid', other)
            assert not await pool.fetchval('SELECT count(*) FROM simulation_history WHERE user_id=$1::uuid', other)
            assert not await pool.fetchval('SELECT count(*) FROM powerx_ai_jobs WHERE owner_id=$1::uuid', other)
        finally:
            await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()
    asyncio.run(run())


def test_history_bounding_and_redaction():
    message = {'role': 'assistant', 'content': '🙂' * 300000, 'reasoning': 'private' * 100000}
    name, board, encoded = history_outbox.make_entry({'name': 'n', 'board_type': '', 'active_board_id': None,
        'boards_json': '[]', 'components_json': '[]', 'wires_json': '[]', 'file_groups': []}, [message])
    assert 'not a simulation' in name and board == 'boardless'
    data = json.loads(encoded)
    assert data['ai_history'][-1]['content'].endswith('[Message truncated for history]')
    assert len(json.dumps(data['ai_history'], ensure_ascii=False).encode()) < history_outbox.MAX_HISTORY_BYTES
    assert len(encoded.encode()) <= history.MAX_SNAPSHOT_BYTES


def test_truncated_history_drops_orphaned_tool_results_and_preserves_multimodal_text():
    transcript = [{'role': 'assistant', 'content': None, 'tool_calls': [
        {'id': 'c', 'type': 'function', 'function': {'name': 'add_wire', 'arguments': '{}'}}]},
        {'role': 'tool', 'tool_call_id': 'c', 'content': 'ok'}]
    transcript += [{'role': 'user', 'content': str(i)} for i in range(299)]
    restored = history_outbox._history(transcript)
    assert restored and restored[0]['role'] == 'user'
    assert not any(msg.get('tool_call_id') == 'c' for msg in restored)
    final = {'role': 'assistant', 'content': [{'type': 'text', 'text': 'Important answer'},
              {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,SECRET'}}],
             'reasoning': 'x' * 500_000}
    restored = history_outbox._history([final])
    assert 'Important answer' in restored[0]['content']
    assert '[image attached]' in restored[0]['content']
    assert 'SECRET' not in json.dumps(restored)
