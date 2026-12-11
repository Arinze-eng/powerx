"""Run one external AI board-tool worker, with no web server or AI API keys."""
from __future__ import annotations

import asyncio
import logging
import signal

from app.ai import board_queue
from app.ai.worker_role import ANALOG_SNAPSHOT_OPERATIONS, SAVED_UNO_OPERATIONS, dedicated_worker, external_tools_enabled
from app.auth import db

log = logging.getLogger(__name__)
_LOCK_SQL = "SELECT pg_try_advisory_lock(hashtext('powerx_dedicated_ai_board_worker_v1'))"


async def _process(pool, task, stop: asyncio.Event, uno=None) -> None:
    from app.ai import jobs, server_compile

    abort = asyncio.Event()
    owner = str(task['owner_id'])

    async def run_tool():
        await jobs._check_job_access(pool, {'owner_id': owner})
        if abort.is_set() or not await board_queue.parent_is_active(pool, task):
            return {'ok': False, 'error': 'Background board operation was cancelled.'}
        workspace = jobs._decode(task['workspace'])
        if task['operation'] in ANALOG_SNAPSHOT_OPERATIONS:
            from app.ai.server_analog import execute_analog_snapshot
            return await execute_analog_snapshot(task['operation'], workspace, task['arguments'],
                                                 design_locked=task['design_locked'], abort=abort)
        if task['operation'] == 'simulate_uno_resistive':
            from app.ai.server_resistive_cosim import run_resistive_cosim
            return await run_resistive_cosim(workspace, task['arguments'], owner, abort)
        if task['operation'] in SAVED_UNO_OPERATIONS and uno is not None:
            from app.ai.saved_uno_session import execute_saved_uno
            return await execute_saved_uno(uno, task, workspace, abort)
        if task['operation'] == 'avr_session' and uno is not None:
            return await uno.execute(task, workspace, abort)
        if task['operation'] == 'compile':
            return await server_compile.compile_snapshot(workspace, task['arguments'], owner)
        if task['operation'] == 'simulate_firmware':
            return await server_compile.simulate_snapshot(workspace, task['arguments'], owner, abort)
        if task['operation'] == 'install_library':
            return await server_compile.install_snapshot_library_checked(workspace, task['arguments'], owner)
        if task['operation'] == 'search_libraries':
            return await asyncio.to_thread(server_compile.search_snapshot_libraries, task['arguments'], workspace)
        raise RuntimeError('Unknown board operation')

    is_uno = (task['operation'] == 'avr_session' or task['operation'] in SAVED_UNO_OPERATIONS) and uno is not None
    published = False
    operation = asyncio.create_task(run_tool())
    try:
        while not operation.done():
            if stop.is_set() or not await board_queue.parent_is_active(pool, task):
                abort.set()
                # The shared compiler protects in-progress cache writes. Let it
                # drain without publishing output or claiming more work. A
                # simulation observes abort and kills/reaps its child instead.
                await asyncio.gather(operation, return_exceptions=True)
                if stop.is_set():
                    await board_queue.finish(pool, task, {
                        'ok': False, 'error': 'The board worker stopped during this operation.'})
                return
            await asyncio.wait({operation}, timeout=board_queue.POLL_SECONDS)
        try:
            result = operation.result()
            await jobs._check_job_access(pool, {'owner_id': owner})
        except jobs.JobAccessDenied:
            if is_uno:
                await uno.close(uno.identity(task))
            result = {'ok': False, 'error': 'Your account no longer has access to background AI tools.'}
        except Exception:
            log.exception('Background board operation failed')
            result = {'ok': False, 'error': 'The dedicated board worker could not complete this operation.'}
        published = await board_queue.finish(pool, task, result)
    finally:
        abort.set()
        # Do not overlap a protected build with the next operation, even when
        # a DB query aborts polling. The orchestrator can hard-stop the container.
        await asyncio.gather(operation, return_exceptions=True)
        if is_uno and not published:
            await uno.close(uno.identity(task))


async def _consume(pool, stop, lock_connection) -> None:
    from app.ai.avr_session import UnoSessions

    uno = UnoSessions()
    try:
        await board_queue.recover_interrupted(pool)
        while not stop.is_set():
            await lock_connection.fetchval('SELECT 1', timeout=5)
            await uno.sweep(pool)
            task = await board_queue.claim(pool)
            if task:
                # Monitor the lock connection also during a long protected build.
                running = asyncio.create_task(_process(pool, task, stop, uno))
                try:
                    while not running.done():
                        done, _ = await asyncio.wait({running}, timeout=2)
                        if not done:
                            await lock_connection.fetchval('SELECT 1', timeout=3)
                            if task['operation'] != 'avr_session' and task['operation'] not in SAVED_UNO_OPERATIONS:
                                await uno.sweep(pool)
                    await running
                finally:
                    if not running.done():
                        stop.set()
                        await asyncio.gather(running, return_exceptions=True)
            else:
                try:
                    await asyncio.wait_for(stop.wait(), timeout=board_queue.POLL_SECONDS)
                except asyncio.TimeoutError:
                    pass
    finally:
        await uno.close()


async def _run(stop: asyncio.Event) -> None:
    if not external_tools_enabled() or not db.auth_enabled():
        raise RuntimeError('Board worker requires POWERX_AI_BOARD_TOOLS=external and shared PostgreSQL')

    token = dedicated_worker.set(True)
    try:
        # Register optional compiler/library hooks without web lifespan,
        # model calls, web seed jobs or opening an HTTP listener. Set the role
        # before importing the compiler singleton (no index/core bootstrap).
        from app import main as _app  # noqa: F401
        from app.ai import jobs

        await jobs.ensure_schema()
        pool = await db.get_pool()
        await board_queue.ensure_schema(pool)
        async with pool.acquire(timeout=10) as conn:
            while not stop.is_set():
                if await conn.fetchval(_LOCK_SQL, timeout=5):
                    log.info('Dedicated PowerX board worker acquired its database lock')
                    await _consume(pool, stop, conn)
                    return
                try:
                    await asyncio.wait_for(stop.wait(), timeout=5)
                except asyncio.TimeoutError:
                    pass
            # Pool release resets the session and frees its advisory lock.
    finally:
        dedicated_worker.reset(token)
        await db.close_pool()


async def main() -> None:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(signum, stop.set)
    await _run(stop)


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO)
    asyncio.run(main())
