"""Recoverable browser model calls. Rows are permanent idempotency tombstones.

No input is stored: a process crash may lose the result, but can never cause a
second dispatch for that id. Pending rows time out as unknown, not retryable.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import uuid

import asyncpg
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import ValidationError

from app.ai import execution_settings, limits, routes
from app.ai.ratelimit import client_ip
from app.auth import db
from app.auth.routes import require_auth_enabled, require_user

router = APIRouter(dependencies=[Depends(require_auth_enabled)])
MAX_ACTIVE = 8  # cluster-wide, plus an independent per-process task bound
MAX_OWNER_ACTIVE = 1
MAX_RESULT_BYTES = 1_000_000
CALL_TIMEOUT = 20 * 60
# This must exceed CALL_TIMEOUT; interrupted tasks are never resumed.
UNKNOWN_AFTER = 30 * 60
RESULT_RETENTION_DAYS = 7
UNKNOWN = "Completion outcome is unknown; it will not be retried automatically."
EXPIRED = "The completion result has expired; this request ID cannot be reused."
_tasks: set[asyncio.Task] = set()
_cleanup_tasks: set[asyncio.Task] = set()
_schema_ready = False
_schema_lock = None
DB_WAIT_SECONDS = 5
CLEANUP_WAIT_SECONDS = 5
NO_CREDITS = "No credits remaining. Your free daily credits reset at midnight UTC, or buy a credit pack."
SAFE_FAILURES = {
    (402, NO_CREDITS),
    (503, "Credits are not available."),
    (503, "The assistant has no model configured yet."),
    (503, "The assistant has no API keys configured yet."),
    (422, "Images need a vision-capable model, and none is enabled. "
          "Ask the admin to flag one as vision-capable, or remove the image."),
}


def _retain_cleanup(task):
    """Keep detached, cancellation-resistant work alive and consume errors."""
    _cleanup_tasks.add(task)
    def finished(done):
        _cleanup_tasks.discard(done)
        if not done.cancelled():
            done.exception()
    task.add_done_callback(finished)


async def _bounded(awaitable, timeout):
    # wait_for can itself hang if the awaited coroutine suppresses cancellation.
    task = asyncio.ensure_future(awaitable)
    try:
        done, _ = await asyncio.wait({task}, timeout=timeout)
        if done:
            return task.result()
        raise asyncio.TimeoutError()
    finally:
        if not task.done():
            task.cancel()
            _retain_cleanup(task)
        elif not task.cancelled():
            # Also consume an exception if our caller was cancelled just as
            # the detached operation completed.
            task.exception()


async def _worker_connection():
    # This connection is dedicated to one worker for its whole run. Never take
    # it from the small shared auth/billing pool or workers could starve refunds.
    url = db.database_url()
    kwargs = {"timeout": DB_WAIT_SECONDS}
    if "sslmode=require" in url:
        url = url.replace("sslmode=require", "")
        kwargs["ssl"] = "prefer"
    return await asyncpg.connect(url, **kwargs)


async def _pool():
    pool = await asyncio.wait_for(db.get_pool(), timeout=DB_WAIT_SECONDS)
    if pool is None:
        raise RuntimeError("PostgreSQL unavailable")
    return pool


async def ensure_schema():
    global _schema_ready, _schema_lock
    if _schema_ready:
        return
    if _schema_lock is None:
        _schema_lock = asyncio.Lock()
    async with _schema_lock:
        if _schema_ready:
            return
        pool = await _pool()
        async with pool.acquire(timeout=DB_WAIT_SECONDS) as conn:
            async with conn.transaction():
                await conn.execute("SET LOCAL lock_timeout = '3s'")
                await conn.execute("SET LOCAL statement_timeout = '5s'")
                await conn.execute("SELECT pg_advisory_xact_lock(hashtext('powerx_browser_completion_schema_v1'))")
                if await conn.fetchval("SELECT to_regclass('powerx_browser_completions_v1') IS NULL"):
                    await conn.execute('''CREATE TABLE powerx_browser_completions_v1 (
                        owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                        request_id uuid NOT NULL,
                        request_hash text NOT NULL,
                        status text NOT NULL CHECK (status IN ('pending', 'done', 'error')),
                        reply jsonb, detail text,
                        created_at timestamptz NOT NULL DEFAULT now(),
                        updated_at timestamptz NOT NULL DEFAULT now(),
                        PRIMARY KEY (owner_id, request_id)
                    )''')
                    await conn.execute("CREATE INDEX powerx_browser_completions_pending_v1 ON powerx_browser_completions_v1 (updated_at) WHERE status='pending'")
                    await conn.execute("CREATE INDEX powerx_browser_completions_done_v1 ON powerx_browser_completions_v1 (updated_at) WHERE status='done'")
                # A pre-provisioned table must actually enforce idempotency and
                # erase account-owned records on account deletion. Never assume
                # CREATE IF NOT EXISTS makes an existing table safe.
                valid_key = await conn.fetchval("""SELECT EXISTS (
                    SELECT 1 FROM pg_constraint c
                    JOIN pg_attribute o ON o.attrelid=c.conrelid AND o.attname='owner_id'
                    JOIN pg_attribute r ON r.attrelid=c.conrelid AND r.attname='request_id'
                    WHERE c.conrelid=to_regclass('powerx_browser_completions_v1')
                      AND c.contype='p' AND c.convalidated
                      AND c.conkey=ARRAY[o.attnum,r.attnum]::smallint[]
                )""")
                valid_owner = await conn.fetchval("""SELECT EXISTS (
                    SELECT 1 FROM pg_constraint c
                    JOIN pg_attribute o ON o.attrelid=c.conrelid AND o.attname='owner_id'
                    JOIN pg_attribute u ON u.attrelid=c.confrelid AND u.attname='id'
                    WHERE c.conrelid=to_regclass('powerx_browser_completions_v1')
                      AND c.confrelid=to_regclass('users') AND c.contype='f'
                      AND c.confdeltype='c' AND c.convalidated
                      AND c.conkey=ARRAY[o.attnum]::smallint[]
                      AND c.confkey=ARRAY[u.attnum]::smallint[]
                )""")
                if not valid_key or not valid_owner:
                    raise RuntimeError('Browser completion table lacks required constraints')
        _schema_ready = True


async def _expire(conn):
    # Acquiring the exact same advisory key as the worker makes expiry and
    # worker claim mutually exclusive, without waiting for a live worker. The
    # transaction lock lasts through the status update and commit.
    await conn.execute('''UPDATE powerx_browser_completions_v1 SET status='error', detail=$1, updated_at=now()
        WHERE status='pending' AND updated_at < now() - ($2 * interval '1 second')
        AND pg_try_advisory_xact_lock(hashtextextended(owner_id::text || ':' || request_id::text, 0))''', UNKNOWN, UNKNOWN_AFTER)
    await conn.execute('''UPDATE powerx_browser_completions_v1 SET status='error', reply=NULL, detail=$1, updated_at=now()
        WHERE status='done' AND updated_at < now() - ($2 * interval '1 day')''', EXPIRED, RESULT_RETENTION_DAYS)


def _public(row):
    result = {"request_id": str(row['request_id']), "status": row['status']}
    if row['status'] == 'done':
        result['reply'] = json.loads(row['reply']) if isinstance(row['reply'], str) else row['reply']
    elif row['status'] == 'error':
        result['detail'] = row['detail'] or UNKNOWN
    return result


def _parse_request_id(value):
    if not isinstance(value, str):
        raise HTTPException(422, 'request_id must be a UUID string.')
    try:
        return uuid.UUID(value)
    except (ValueError, AttributeError):
        raise HTTPException(422, 'request_id must be a UUID string.') from None


async def _complete_while_locked(conn, body, user, service):
    # A severed session no longer fences expiration. Stop local work as soon
    # as asyncpg reports termination; no database lock can retract an already
    # dispatched remote call. Its result remains unknown and is never retried.
    lost = asyncio.get_running_loop().create_future()
    def terminated(_connection):
        if not lost.done():
            lost.set_result(None)
    conn.add_termination_listener(terminated)
    task = None
    try:
        if conn.is_closed():
            return None
        task = asyncio.create_task(routes._complete_body(body, user, service))
        done, _ = await asyncio.wait((task, lost), timeout=CALL_TIMEOUT,
                                     return_when=asyncio.FIRST_COMPLETED)
        if lost in done or not done:
            return None
        return await task
    finally:
        conn.remove_termination_listener(terminated)
        lost.cancel()
        if task is not None and not task.done():
            task.cancel()
            # Do not hold the advisory lock indefinitely if local/provider
            # cancellation is suppressed. Keep a reference for late cleanup.
            try:
                await asyncio.wait({task}, timeout=CLEANUP_WAIT_SECONDS)
            finally:
                if not task.done():
                    _retain_cleanup(task)
                elif not task.cancelled():
                    task.exception()
        elif task is not None and not task.cancelled():
            # Session loss may race with a failed completion.
            task.exception()


async def _run(owner, request_id, body, user, service):
    status, reply, detail = 'error', None, UNKNOWN
    conn = None
    claimed = False
    try:
        conn = await _worker_connection()
        # No blocking lock acquisition. If expiry won, or another worker owns
        # the key, never charge/dispatch. A delayed task must claim an unexpired
        # pending row *after* locking it, not before.
        locked = await _bounded(conn.fetchval('''SELECT pg_try_advisory_lock(
            hashtextextended($1::uuid::text || ':' || $2::uuid::text, 0))''', owner, request_id), DB_WAIT_SECONDS)
        if not locked:
            return
        claimed = await _bounded(conn.fetchval('''UPDATE powerx_browser_completions_v1 SET updated_at=now()
            WHERE owner_id=$1 AND request_id=$2 AND status='pending'
              AND updated_at >= now() - ($3 * interval '1 second') RETURNING true''',
            owner, request_id, UNKNOWN_AFTER), DB_WAIT_SECONDS)
        if not claimed:
            return
        if await _bounded(execution_settings.get_execution_location(), DB_WAIT_SECONDS) != 'browser':
            detail = 'Assistant execution mode is no longer Browser.'
            return
        if conn.is_closed():
            return
        response = await _complete_while_locked(conn, body, user, service)
        if response is None:
            return
        if response.status_code == 200:
            if len(response.body) <= MAX_RESULT_BYTES:
                reply = response.body.decode('utf-8')
                status, detail = 'done', None
            else:
                detail = 'The completion result was too large to retain.'
        else:
            # Only exact local, known-safe failures may be persisted. Others
            # may follow a remote action and must remain outcome-unknown.
            try:
                body_detail = json.loads(response.body).get('detail')
            except (ValueError, AttributeError):
                body_detail = None
            if (response.status_code, body_detail) in SAFE_FAILURES:
                detail = body_detail

    except asyncio.CancelledError:
        raise
    except Exception:
        detail = UNKNOWN
    finally:
        if conn is not None:
            try:
                if claimed and not conn.is_closed():
                    await _bounded(conn.execute('''UPDATE powerx_browser_completions_v1
                        SET status=$3, reply=$4::jsonb, detail=$5, updated_at=now()
                        WHERE owner_id=$1 AND request_id=$2 AND status='pending' ''',
                        owner, request_id, status, reply, detail), DB_WAIT_SECONDS)
            except Exception:
                pass  # Expiry eventually records unknown; never replay.
            finally:
                try:
                    await _bounded(conn.close(timeout=DB_WAIT_SECONDS), DB_WAIT_SECONDS)
                except asyncio.CancelledError:
                    conn.terminate()
                    raise
                except Exception:
                    conn.terminate()


@router.post('/browser-completions')
async def start(request: Request, user: dict[str, Any] = Depends(require_user)):
    try:
        location = await asyncio.wait_for(execution_settings.get_execution_location(), timeout=DB_WAIT_SECONDS)
    except Exception:
        raise HTTPException(503, 'Browser completion database is unavailable.') from None
    if location != 'browser':
        raise HTTPException(409, 'Assistant execution mode is not Browser. Reload the page to continue.')
    raw = await request.body()
    if len(raw) > limits.MAX_BODY_BYTES:
        raise HTTPException(413, 'Request is too large.')
    try:
        payload = json.loads(raw or b'{}', parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
        if not isinstance(payload, dict):
            raise ValueError()
        request_id = _parse_request_id(payload.get('request_id'))
        content = {k: v for k, v in payload.items() if k != 'request_id'}
        body = routes.AssistantBody.model_validate(content)
        # Same input bounds and message validation as direct completion, before
        # consuming an id or starting an external action.
        routes._validated_messages(body)
        canonical = json.dumps(content, sort_keys=True, separators=(',', ':'), ensure_ascii=True, allow_nan=False)
    except (ValueError, ValidationError, RecursionError):
        raise HTTPException(422, 'Invalid request.') from None
    digest = hashlib.sha256(canonical.encode()).hexdigest()
    try:
        owner = uuid.UUID(str(user['id']))
        await ensure_schema()
        pool = await _pool()
        async with pool.acquire(timeout=DB_WAIT_SECONDS) as conn:
            async with conn.transaction():
                await conn.execute("SET LOCAL lock_timeout = '3s'")
                await conn.execute("SET LOCAL statement_timeout = '5s'")
                # Serializes both the unique insert and cluster-wide capacity check.
                await conn.execute("SELECT pg_advisory_xact_lock(hashtext('powerx_browser_completion_admission_v1'))")
                await _expire(conn)
                existing = await conn.fetchrow('''SELECT * FROM powerx_browser_completions_v1
                    WHERE owner_id=$1 AND request_id=$2''', owner, request_id)
                if existing:
                    if existing['request_hash'] != digest:
                        raise HTTPException(409, 'request_id was already used with a different payload.')
                    return _public(existing)
                count = await conn.fetchrow('''SELECT count(*) AS total,
                    count(*) FILTER (WHERE owner_id=$1) AS owned
                    FROM powerx_browser_completions_v1 WHERE status='pending' ''', owner)
                if (count['total'] >= MAX_ACTIVE or count['owned'] >= MAX_OWNER_ACTIVE
                        or len(_tasks) + len(_cleanup_tasks) >= MAX_ACTIVE):
                    raise HTTPException(429, 'Too many active browser completions. Try again later.', headers={'Retry-After': '5'})
                service = routes.get_service()
                limit = int(service.store.get_settings().get('rate_limit_per_minute') or 0)
                wait = routes._assistant_limiter.check(client_ip(request), limit, 60.0)
                if wait is not None:
                    raise HTTPException(429, 'Too many assistant requests. Wait a moment and try again.',
                                        headers={'Retry-After': str(int(wait) + 1)})
                await conn.execute('''INSERT INTO powerx_browser_completions_v1
                    (owner_id, request_id, request_hash, status) VALUES ($1, $2, $3, 'pending')''',
                    owner, request_id, digest)
        # A crash in the commit-to-schedule gap leaves an unknown outcome, never a replay.
        task = asyncio.create_task(_run(owner, request_id, body, user, service))
        _tasks.add(task)
        task.add_done_callback(_tasks.discard)
        return {'request_id': str(request_id), 'status': 'pending'}
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, 'Browser completion database is unavailable.') from None


@router.get('/browser-completions/{request_id}')
async def get(request_id: str, user: dict[str, Any] = Depends(require_user)):
    rid = _parse_request_id(request_id)
    try:
        owner = uuid.UUID(str(user['id']))
        await ensure_schema()
        pool = await _pool()
        async with pool.acquire(timeout=DB_WAIT_SECONDS) as conn:
            async with conn.transaction():
                await conn.execute("SET LOCAL lock_timeout = '3s'")
                await conn.execute("SET LOCAL statement_timeout = '5s'")
                await _expire(conn)
                row = await conn.fetchrow('''SELECT * FROM powerx_browser_completions_v1
                    WHERE owner_id=$1 AND request_id=$2''', owner, rid)
        if row is None:
            raise HTTPException(404, 'Browser completion not found.')
        return _public(row)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, 'Browser completion database is unavailable.') from None
