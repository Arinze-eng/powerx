"""Durable handoff of one AI board operation per parent job to an external worker.

The web process stores only the operation and its small result. The worker reads
sources and the owner from the fenced parent snapshot; no standalone compile
endpoint, credential forwarding, or firmware is stored in this queue.
"""
from __future__ import annotations

import asyncio
import json
import uuid

from app.ai.worker_role import (ANALOG_SNAPSHOT_OPERATIONS, analog_snapshot_enabled, avr_session_enabled,
                                dedicated_worker, offline_library_install_enabled)

_schema_ready = False
_schema_lock = asyncio.Lock()
POLL_SECONDS = 1
MAX_RESULT_BYTES = 32_000
# Queued jobs must report a useful error rather than waiting forever if the
# board worker is absent. A running build gets the compiler's own timeout.
QUEUE_TIMEOUT_SECONDS = 120
RUN_TIMEOUT_SECONDS = 25 * 60
_ALLOWED = frozenset({'compile', 'simulate_firmware', 'search_libraries', 'install_library', 'avr_session'}) | ANALOG_SNAPSHOT_OPERATIONS
_ANALOG_MAX_ARGS = 16_384
_OPERATION_SQL = ','.join(f"'{op}'" for op in sorted(_ALLOWED))
_ANALOG_SQL = ','.join(f"'{op}'" for op in sorted(ANALOG_SNAPSHOT_OPERATIONS))
_ARGS_SQL = f"CHECK (octet_length(arguments) <= CASE WHEN operation IN ({_ANALOG_SQL}) THEN {_ANALOG_MAX_ARGS} ELSE 1024 END)"


async def ensure_schema(pool) -> None:
    global _schema_ready
    if _schema_ready:
        return
    async with _schema_lock:
        if _schema_ready:
            return
        async with pool.acquire() as conn, conn.transaction():
            await conn.execute("SELECT pg_advisory_xact_lock(hashtext('powerx_ai_board_tools_schema_v1'))")
            if await conn.fetchval("SELECT to_regclass('powerx_ai_board_tools') IS NULL"):
                await conn.execute(f'''CREATE TABLE powerx_ai_board_tools (
                    job_id text PRIMARY KEY REFERENCES powerx_ai_jobs(id) ON DELETE CASCADE,
                    request_id uuid NOT NULL, parent_lease text NOT NULL,
                    tool_index integer NOT NULL, operation text NOT NULL,
                    arguments text NOT NULL, status text NOT NULL,
                    result jsonb, queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                    CHECK (status IN ('queued','running','done')),
                    CONSTRAINT powerx_ai_board_tools_operation_check
                        CHECK (operation IN ({_OPERATION_SQL})),
                    CONSTRAINT powerx_board_analog_args_v2 {_ARGS_SQL}
                )''')
                await conn.execute("CREATE INDEX powerx_ai_board_tools_ready_idx ON powerx_ai_board_tools (queued_at) WHERE status='queued'")
            elif offline_library_install_enabled() or avr_session_enabled() or analog_snapshot_enabled():
                definition = await conn.fetchval('''SELECT pg_get_constraintdef(oid) FROM pg_constraint
                    WHERE conrelid='powerx_ai_board_tools'::regclass
                      AND conname='powerx_ai_board_tools_operation_check'
                    ''')
                if not definition or any(f"'{name}'" not in definition for name in _ALLOWED):
                    await conn.execute("SET LOCAL lock_timeout = '5s'")
                    await conn.execute(f'''ALTER TABLE powerx_ai_board_tools
                        DROP CONSTRAINT IF EXISTS powerx_ai_board_tools_operation_check,
                        ADD CONSTRAINT powerx_ai_board_tools_operation_check
                          CHECK (operation IN ({_OPERATION_SQL}))''')
                if analog_snapshot_enabled() and not await conn.fetchval('''SELECT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid='powerx_ai_board_tools'::regclass AND conname='powerx_board_analog_args_v2')'''):
                    await conn.execute("SET LOCAL lock_timeout = '5s'")
                    await conn.execute(f'''ALTER TABLE powerx_ai_board_tools
                        DROP CONSTRAINT IF EXISTS powerx_ai_board_tools_arguments_check,
                        ADD CONSTRAINT powerx_board_analog_args_v2 {_ARGS_SQL}''')
        _schema_ready = True


async def submit_and_wait(pool, job, operation: str, arguments: str) -> dict | None:
    """Return only this operation's outcome; None means the parent was cancelled."""
    from app.ai.jobs import LostLease

    if operation not in _ALLOWED or len(arguments.encode()) > (_ANALOG_MAX_ARGS if operation in ANALOG_SNAPSHOT_OPERATIONS else 1024):
        return {'ok': False, 'error': 'Invalid background board tool request.'}
    await ensure_schema(pool)
    request_id = uuid.uuid4()
    inserted = await pool.fetchval('''
        INSERT INTO powerx_ai_board_tools (job_id, request_id, parent_lease, tool_index,
                                          operation, arguments, status)
        SELECT id, $2, lease_token, tool_index, $5, $6, 'queued' FROM powerx_ai_jobs
        WHERE id=$1 AND lease_token=$3 AND tool_index=$4 AND phase='tool_running'
          AND status='running' AND lease_until>clock_timestamp() AND NOT cancel_requested
          AND ($5 <> 'install_library' OR NOT design_locked)
        ON CONFLICT (job_id) DO UPDATE SET request_id=EXCLUDED.request_id,
            parent_lease=EXCLUDED.parent_lease, tool_index=EXCLUDED.tool_index,
            operation=EXCLUDED.operation, arguments=EXCLUDED.arguments, status='queued',
            result=NULL, queued_at=clock_timestamp()
        WHERE powerx_ai_board_tools.status='done'
        RETURNING 1''', job['id'], request_id, job['lease_token'], job['tool_index'], operation, arguments)
    if not inserted:
        if await pool.fetchval('SELECT cancel_requested FROM powerx_ai_jobs WHERE id=$1 AND lease_token=$2',
                               job['id'], job['lease_token']):
            return None
        raise LostLease()
    while True:
        # Expire queued work atomically. A claimed operation cannot be mistaken
        # for an offline worker, and expired work can never start late.
        await pool.execute('''UPDATE powerx_ai_board_tools SET status='done', result=$3::jsonb
            WHERE job_id=$1 AND request_id=$2 AND (
              (status='queued' AND queued_at <= clock_timestamp()-($4 * interval '1 second')) OR
              (status='running' AND queued_at <= clock_timestamp()-($5 * interval '1 second')))''',
            job['id'], request_id, json.dumps({'ok': False, 'error': 'The dedicated board worker did not return a result in time. Ask an administrator to check the worker.'}),
            QUEUE_TIMEOUT_SECONDS, RUN_TIMEOUT_SECONDS)
        row = await pool.fetchrow('''SELECT j.cancel_requested, t.status, t.result
            FROM powerx_ai_jobs j JOIN powerx_ai_board_tools t ON t.job_id=j.id
            WHERE j.id=$1 AND t.request_id=$2 AND j.lease_token=$3
              AND j.phase='tool_running' AND j.status='running'
              AND j.lease_until>clock_timestamp()''', job['id'], request_id, job['lease_token'])
        if not row:
            raise LostLease()
        if row['cancel_requested']:
            return None
        if row['status'] == 'done':
            result = row['result']
            return json.loads(result) if isinstance(result, str) else result
        await asyncio.sleep(POLL_SECONDS)


async def recover_interrupted(pool) -> None:
    """Called under the worker singleton lock; never replay uncertain builds."""
    if not dedicated_worker.get():
        raise RuntimeError('Only the dedicated worker can recover board operations')
    await pool.execute('''UPDATE powerx_ai_board_tools SET status='done', result=$1::jsonb
        WHERE status='running' ''', json.dumps({'ok': False, 'error': 'The board worker restarted during this operation. No result was committed; it was not retried automatically.'}))


async def claim(pool):
    if not dedicated_worker.get():
        raise RuntimeError('Only the dedicated worker can claim board operations')
    return await pool.fetchrow('''WITH candidate AS (
        SELECT t.job_id, j.owner_id, j.workspace, j.design_locked FROM powerx_ai_board_tools t
        JOIN powerx_ai_jobs j ON j.id=t.job_id
        WHERE t.status='queued' AND t.queued_at > clock_timestamp()-($1 * interval '1 second')
          AND j.phase='tool_running' AND j.status='running' AND j.mode='act'
          AND t.tool_index=j.tool_index AND t.parent_lease=j.lease_token
          AND j.lease_until>clock_timestamp() AND NOT j.cancel_requested
          AND (t.operation <> 'install_library' OR NOT j.design_locked)
        ORDER BY t.queued_at FOR UPDATE OF t SKIP LOCKED LIMIT 1)
        UPDATE powerx_ai_board_tools t SET status='running' FROM candidate c
        WHERE t.job_id=c.job_id RETURNING t.*, c.owner_id, c.workspace, c.design_locked''', QUEUE_TIMEOUT_SECONDS)


async def parent_is_active(pool, task) -> bool:
    return bool(await pool.fetchval('''SELECT 1 FROM powerx_ai_jobs WHERE id=$1
        AND lease_token=$2 AND tool_index=$3 AND phase='tool_running' AND status='running'
        AND lease_until>clock_timestamp() AND NOT cancel_requested
        AND ($4 <> 'install_library' OR NOT design_locked)''',
        task['job_id'], task['parent_lease'], task['tool_index'], task['operation']))


async def finish(pool, task, result) -> bool:
    if not dedicated_worker.get():
        raise RuntimeError('Only the dedicated worker can publish board results')
    raw = json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
    if len(raw.encode()) > MAX_RESULT_BYTES:
        raw = json.dumps({'ok': False, 'error': 'The board tool result exceeded its output limit.'})
    return bool(await pool.fetchval('''UPDATE powerx_ai_board_tools t SET status='done', result=$3::jsonb
        FROM powerx_ai_jobs j WHERE t.job_id=$1 AND t.request_id=$2 AND t.status='running'
          AND j.id=t.job_id AND j.lease_token=t.parent_lease AND j.tool_index=t.tool_index
          AND j.phase='tool_running' AND j.status='running' AND NOT j.cancel_requested
          AND (t.operation <> 'install_library' OR NOT j.design_locked)
          AND j.lease_until>clock_timestamp() RETURNING 1''', task['job_id'], task['request_id'], raw))
