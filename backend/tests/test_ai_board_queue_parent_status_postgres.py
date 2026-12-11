"""Exercise parent status and lease fences with real PostgreSQL."""
import asyncio
import os
import uuid

import pytest

from app.ai import board_queue, jobs
from app.ai.worker_role import dedicated_worker

URL = os.environ.get('TEST_AI_JOBS_DATABASE_URL')


@pytest.mark.parametrize('status', ['running', 'intermediary_running'])
def test_active_parent_board_queue_fences(monkeypatch, status):
    if not URL:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')

    async def scenario():
        schema = 'test_board_parent_' + uuid.uuid4().hex
        admin = await asyncpg.connect(URL)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = None
        pending = []
        token = dedicated_worker.set(True)
        try:
            pool = await asyncpg.create_pool(URL, min_size=1, max_size=5,
                                             server_settings={'search_path': schema})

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
            await pool.execute('INSERT INTO users VALUES ($1, false)', owner)
            await pool.execute('''INSERT INTO powerx_ai_jobs
                (id,owner_id,status,phase,mode,context,workspace,messages,lease_token,lease_until)
                VALUES ('job',$1,$2,'tool_running','act','{}','{"marker":42}','[]',
                        'lease',clock_timestamp()+interval '1 minute')''', owner, status)
            job = {'id': 'job', 'lease_token': 'lease', 'tool_index': 0}

            async def submit():
                task = asyncio.create_task(board_queue.submit_and_wait(pool, job, 'compile', '{}'))
                pending.append(task)
                return task

            async def queued():
                for _ in range(200):
                    if await pool.fetchval("SELECT status='queued' FROM powerx_ai_board_tools WHERE job_id='job'"):
                        return
                    await asyncio.sleep(.01)
                raise AssertionError('board operation did not queue')

            with pytest.raises(jobs.LostLease):
                await board_queue.submit_and_wait(pool, {**job, 'lease_token': 'wrong'}, 'compile', '{}')
            with pytest.raises(jobs.LostLease):
                await board_queue.submit_and_wait(pool, {**job, 'tool_index': 1}, 'compile', '{}')

            # The queue accepts an operation as before, but cannot claim it in read-only mode.
            await pool.execute("UPDATE powerx_ai_jobs SET mode='read' WHERE id='job'")
            result = await submit()
            await queued()
            assert await board_queue.claim(pool) is None
            await pool.execute("UPDATE powerx_ai_jobs SET mode='act' WHERE id='job'")
            task = await board_queue.claim(pool)
            assert task and task['owner_id'] == owner
            assert jobs._decode(task['workspace']) == {'marker': 42}
            assert await board_queue.parent_is_active(pool, task)
            assert await board_queue.claim(pool) is None
            assert await board_queue.finish(pool, task, {'ok': True, 'data': 'compiled'})
            assert (await asyncio.wait_for(result, 2))['data'] == 'compiled'
            assert not await board_queue.finish(pool, task, {'ok': True})

            # A worker restart marks a claimed build failed; it is never replayed.
            result = await submit()
            await queued()
            task = await board_queue.claim(pool)
            assert task
            await board_queue.recover_interrupted(pool)
            assert 'not retried automatically' in (await asyncio.wait_for(result, 2))['error']
            assert await board_queue.claim(pool) is None
            assert not await board_queue.finish(pool, task, {'ok': True})

            # Construct a queued row without a polling submitter to exercise each
            # fence independently without racing its LostLease/cancellation checks.
            await pool.execute("UPDATE powerx_ai_board_tools SET status='queued', request_id=$1 WHERE job_id='job'", uuid.uuid4())
            changes = [
                ("status='queued'", "status=$1"),
                ("phase='tools'", "phase='tool_running'"),
                ("lease_token='other'", "lease_token='lease'"),
                ("tool_index=1", "tool_index=0"),
                ("lease_until=clock_timestamp()-interval '1 second'", "lease_until=clock_timestamp()+interval '1 minute'"),
                ("cancel_requested=true", "cancel_requested=false"),
            ]
            for change, restore in changes:
                await pool.execute(f"UPDATE powerx_ai_jobs SET {change} WHERE id='job'")
                assert await board_queue.claim(pool) is None, change
                if '$1' in restore:
                    await pool.execute(f"UPDATE powerx_ai_jobs SET {restore} WHERE id='job'", status)
                else:
                    await pool.execute(f"UPDATE powerx_ai_jobs SET {restore} WHERE id='job'")
            task = await board_queue.claim(pool)
            assert task
            for change, restore in changes:
                await pool.execute(f"UPDATE powerx_ai_jobs SET {change} WHERE id='job'")
                assert not await board_queue.parent_is_active(pool, task), change
                assert not await board_queue.finish(pool, task, {'ok': True}), change
                if '$1' in restore:
                    await pool.execute(f"UPDATE powerx_ai_jobs SET {restore} WHERE id='job'", status)
                else:
                    await pool.execute(f"UPDATE powerx_ai_jobs SET {restore} WHERE id='job'")
            assert await board_queue.finish(pool, task, {'ok': True})

            # Polling must stop if the parent loses its status, phase or lease.
            for change, restore in changes[:3] + changes[4:5]:
                result = await submit()
                await queued()
                await pool.execute(f"UPDATE powerx_ai_jobs SET {change} WHERE id='job'")
                with pytest.raises(jobs.LostLease):
                    await asyncio.wait_for(result, 2)
                if '$1' in restore:
                    await pool.execute(f"UPDATE powerx_ai_jobs SET {restore} WHERE id='job'", status)
                else:
                    await pool.execute(f"UPDATE powerx_ai_jobs SET {restore} WHERE id='job'")
                await pool.execute("UPDATE powerx_ai_board_tools SET status='done' WHERE job_id='job'")

            # Cancellation during waiting returns None and prevents publication.
            result = await submit()
            await queued()
            task = await board_queue.claim(pool)
            assert task
            await pool.execute("UPDATE powerx_ai_jobs SET cancel_requested=true WHERE id='job'")
            assert not await board_queue.finish(pool, task, {'ok': True})
            assert await asyncio.wait_for(result, 2) is None
            assert await board_queue.submit_and_wait(pool, job, 'compile', '{}') is None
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
