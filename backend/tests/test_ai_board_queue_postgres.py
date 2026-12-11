"""Handoff/recovery tests against a disposable PostgreSQL schema."""
import asyncio
import os
import uuid

import pytest

from app.ai import board_queue, jobs, run_worker
from app.ai.worker_role import dedicated_worker

URL = os.environ.get('TEST_AI_JOBS_DATABASE_URL')


def test_board_queue_fences_requests_and_never_replays_a_running_build(monkeypatch):
    if not URL:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')

    async def scenario():
        schema = 'test_board_queue_' + uuid.uuid4().hex
        admin = await asyncpg.connect(URL)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = None
        pending = []
        token = dedicated_worker.set(True)
        try:
            pool = await asyncpg.create_pool(URL, min_size=1, max_size=5, server_settings={'search_path': schema})

            async def get_pool():
                return pool

            monkeypatch.setattr(jobs, '_pool', get_pool)
            for module in (jobs, board_queue):
                monkeypatch.setattr(module, '_schema_ready', False)
                monkeypatch.setattr(module, '_schema_lock', asyncio.Lock())
            monkeypatch.setattr(board_queue, 'POLL_SECONDS', .01)
            await pool.execute('CREATE TABLE users (id uuid PRIMARY KEY, blocked boolean DEFAULT false)')
            await jobs.ensure_schema()
            await board_queue.ensure_schema(pool)
            owner = uuid.uuid4()
            await pool.execute('INSERT INTO users VALUES($1,false)', owner)
            await pool.execute('''INSERT INTO powerx_ai_jobs
                (id,owner_id,status,phase,mode,context,workspace,messages,lease_token,lease_until)
                VALUES ('job',$1,'running','tool_running','act','{}','{"marker":7}','[]','first',now()+interval '1 minute')''', owner)

            async def submit(lease='first', index=0, operation='compile'):
                t = asyncio.create_task(board_queue.submit_and_wait(
                    pool, {'id': 'job', 'lease_token': lease, 'tool_index': index}, operation, '{}'))
                pending.append(t)
                return t

            async def claim_one():
                for _ in range(100):
                    task = await board_queue.claim(pool)
                    if task:
                        return task
                    await asyncio.sleep(.01)
                raise AssertionError('never claimed board job')

            async with pool.acquire() as first, pool.acquire() as second:
                assert await first.fetchval(run_worker._LOCK_SQL)
                assert not await second.fetchval(run_worker._LOCK_SQL)

            with pytest.raises(jobs.LostLease):
                await asyncio.wait_for(await submit('wrong'), 2)
            initial = await submit()
            task = await claim_one()
            assert task['owner_id'] == owner and jobs._decode(task['workspace']) == {'marker': 7}
            assert await board_queue.claim(pool) is None
            await board_queue.recover_interrupted(pool)
            assert 'not retried automatically' in (await asyncio.wait_for(initial, 2))['error']
            assert not await board_queue.finish(pool, task, {'ok': True, 'data': 'stale'})
            assert await board_queue.claim(pool) is None

            await pool.execute("UPDATE powerx_ai_jobs SET tool_index=1 WHERE id='job'")
            next_request = await submit(index=1, operation='simulate_firmware')
            next_task = await claim_one()
            assert next_task['request_id'] != task['request_id']
            assert not await board_queue.finish(pool, task, {'ok': True, 'data': 'old'})
            await pool.execute("UPDATE powerx_ai_jobs SET cancel_requested=true WHERE id='job'")
            assert not await board_queue.parent_is_active(pool, next_task)
            assert not await board_queue.finish(pool, next_task, {'ok': True, 'data': 'cancelled'})
            assert await asyncio.wait_for(next_request, 2) is None

            await board_queue.recover_interrupted(pool)
            await pool.execute("UPDATE powerx_ai_jobs SET cancel_requested=false,tool_index=2,lease_token='second' WHERE id='job'")
            monkeypatch.setattr(board_queue, 'QUEUE_TIMEOUT_SECONDS', 0)
            timed_out = await asyncio.wait_for(await submit(lease='second', index=2), 2)
            assert 'did not return a result' in timed_out['error']
            assert await board_queue.claim(pool) is None
            await pool.execute('DELETE FROM users WHERE id=$1', owner)
            assert await pool.fetchval('SELECT count(*) FROM powerx_ai_board_tools') == 0
        finally:
            dedicated_worker.reset(token)
            for task in pending:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            if pool:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()

    asyncio.run(scenario())
