"""Run the server assistant job loop without starting the web service."""
from __future__ import annotations

import asyncio
import logging
import os
from pathlib import Path
import signal

from app.ai import jobs
from app.ai.worker_role import external_assistant_enabled
from app.auth import db

log = logging.getLogger(__name__)
_LOCK = "SELECT pg_try_advisory_lock(hashtext('powerx_assistant_runner_v1'))"


def _validate_config() -> None:
    if not external_assistant_enabled() or not db.auth_enabled():
        raise RuntimeError('Assistant runner requires external job routing and shared PostgreSQL')
    directory = os.environ.get('DATA_DIR', '').strip()
    if not directory or not (Path(directory) / 'ai.db').is_file():
        raise RuntimeError('Assistant runner requires a worker-owned DATA_DIR with a provisioned ai.db')
    if not os.environ.get('AI_ENCRYPTION_KEY', '').strip() and not (Path(directory) / '.ai_encryption_key').is_file():
        raise RuntimeError('Assistant runner needs the configured AI encryption key')
    from app.ai.service import get_service
    # Fail closed on an empty/undecryptable configuration. Never log key material.
    get_service().check_routes(needs_vision=False)


async def _watch(stop: asyncio.Event, conn) -> None:
    while not stop.is_set():
        # A fresh probe detects a lost session advisory lock before consuming more jobs.
        await conn.fetchval('SELECT 1', timeout=5)
        try:
            await asyncio.wait_for(stop.wait(), timeout=2)
        except TimeoutError:
            pass


async def _run(stop: asyncio.Event) -> None:
    _validate_config()
    try:
        await jobs.ensure_schema()
        pool = await jobs._pool()
        async with pool.acquire(timeout=10) as conn:
            while not stop.is_set():
                if await conn.fetchval(_LOCK, timeout=5):
                    log.info('Dedicated PowerX assistant runner acquired its database lock')
                    runner = asyncio.create_task(jobs._worker_loop(), name='powerx-assistant-jobs')
                    watch = asyncio.create_task(_watch(stop, conn), name='powerx-assistant-runner-lock')
                    try:
                        done, _ = await asyncio.wait({runner, watch}, return_when=asyncio.FIRST_COMPLETED)
                        for task in done:
                            task.result()
                    finally:
                        runner.cancel()
                        watch.cancel()
                        await asyncio.gather(runner, watch, return_exceptions=True)
                    return
                try:
                    await asyncio.wait_for(stop.wait(), timeout=5)
                except TimeoutError:
                    pass
    finally:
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
