import asyncio
from unittest.mock import AsyncMock

import pytest

from app.ai import jobs, run_assistant_worker as runner
from app.ai.worker_role import external_assistant_enabled


def test_web_never_starts_consumer_in_external_mode(monkeypatch):
    monkeypatch.setenv('POWERX_AI_JOB_RUNNER', 'external')
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setattr(jobs.db, 'auth_enabled', lambda: True)
    monkeypatch.setattr(jobs, '_worker', None)
    jobs.start_worker()  # No running loop: any attempted task creation would fail.
    assert jobs._worker is None


@pytest.mark.parametrize('job_mode,board_mode', [('externl', 'external'), ('external', 'embedded')])
def test_invalid_role_cannot_fall_back_to_web(monkeypatch, job_mode, board_mode):
    monkeypatch.setenv('POWERX_AI_JOB_RUNNER', job_mode)
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', board_mode)
    with pytest.raises(RuntimeError, match='POWERX_AI_JOB_RUNNER'):
        external_assistant_enabled()


def test_worker_requires_provisioned_private_config(monkeypatch, tmp_path):
    monkeypatch.setenv('POWERX_AI_JOB_RUNNER', 'external')
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('DATA_DIR', str(tmp_path))
    monkeypatch.setattr(runner.db, 'auth_enabled', lambda: True)
    with pytest.raises(RuntimeError, match='provisioned ai.db'):
        runner._validate_config()
    assert not list(tmp_path.iterdir())


def test_runner_does_not_consume_before_lock_and_cancels_on_stop(monkeypatch):
    async def exercise():
        stop, entered, cancelled = asyncio.Event(), asyncio.Event(), asyncio.Event()
        connection = type('Connection', (), {'fetchval': AsyncMock(return_value=True)})()

        class Acquire:
            async def __aenter__(self):
                return connection

            async def __aexit__(self, *_):
                assert cancelled.is_set()

        pool = type('Pool', (), {'acquire': lambda self, **_: Acquire()})()

        async def job_loop():
            assert connection.fetchval.call_args_list[0].args == (runner._LOCK,)
            entered.set()
            try:
                await asyncio.Future()
            finally:
                cancelled.set()

        monkeypatch.setattr(runner, '_validate_config', lambda: None)
        monkeypatch.setattr(jobs, 'ensure_schema', AsyncMock())
        monkeypatch.setattr(jobs, '_pool', AsyncMock(return_value=pool))
        monkeypatch.setattr(jobs, '_worker_loop', job_loop)
        monkeypatch.setattr(runner.db, 'close_pool', AsyncMock())
        task = asyncio.create_task(runner._run(stop))
        await asyncio.wait_for(entered.wait(), 1)
        stop.set()
        await asyncio.wait_for(task, 1)
        runner.db.close_pool.assert_awaited_once()

    asyncio.run(exercise())
