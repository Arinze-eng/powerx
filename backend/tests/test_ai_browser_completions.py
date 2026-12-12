"""Browser completions: run with TEST_AI_JOBS_DATABASE_URL for PostgreSQL races."""
import asyncio
import json
import os
import uuid
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse

from app.ai import browser_completions as bc, routes
from app.auth import routes as auth_routes


@pytest.mark.asyncio
async def test_guards_and_failure_are_fail_closed(monkeypatch):
    app = FastAPI()
    app.include_router(bc.router, prefix='/api/assistant')
    app.dependency_overrides[auth_routes.require_auth_enabled] = lambda: None
    owner = str(uuid.uuid4())
    app.dependency_overrides[auth_routes.require_user] = lambda: {'id': owner}
    location = AsyncMock(return_value='server')
    monkeypatch.setattr(bc.execution_settings, 'get_execution_location', location)
    complete = AsyncMock()
    monkeypatch.setattr(routes, '_complete_body', complete)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as c:
        url = '/api/assistant/browser-completions'
        body = {'request_id': str(uuid.uuid4()), 'messages': [{'role': 'user', 'content': 'hi'}]}
        assert (await c.post(url, json=body)).status_code == 409
        location.return_value = 'browser'
        assert (await c.post(url, json={**body, 'request_id': 2})).status_code == 422
        assert (await c.post(url, json={**body, 'messages': [{'role': 'assistant', 'content': 'hi'}]})).status_code == 422
        monkeypatch.setattr(bc, 'ensure_schema', AsyncMock(side_effect=RuntimeError('db secret')))
        response = await c.post(url, json=body)
        assert response.status_code == 503
        assert 'db secret' not in response.text
        assert (await c.get(url + '/' + body['request_id'])).status_code == 503
    complete.assert_not_awaited()


@pytest.mark.asyncio
async def test_postgres_recovery_and_atomic_deduplication(monkeypatch):
    url = os.environ.get('TEST_AI_JOBS_DATABASE_URL')
    if not url:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')
    admin = await asyncpg.connect(url)
    schema = 'browser_completion_' + uuid.uuid4().hex
    pool = None
    try:
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = await asyncpg.create_pool(url, min_size=1, max_size=10, server_settings={'search_path': schema})
        async with pool.acquire() as conn:
            await conn.execute('CREATE TABLE users (id uuid PRIMARY KEY)')
            owner, other = uuid.uuid4(), uuid.uuid4()
            await conn.execute('INSERT INTO users VALUES ($1), ($2)', owner, other)
        async def get_pool():
            return pool
        monkeypatch.setattr(bc.db, 'get_pool', get_pool)
        worker_connections = []
        async def worker_connection():
            conn = await asyncpg.connect(url, server_settings={'search_path': schema})
            worker_connections.append(conn)
            return conn
        monkeypatch.setattr(bc, '_worker_connection', worker_connection)
        monkeypatch.setattr(bc, '_schema_ready', False)
        monkeypatch.setattr(bc, '_schema_lock', None)
        monkeypatch.setattr(bc.execution_settings, 'get_execution_location', AsyncMock(return_value='browser'))
        service = MagicMock()
        service.store.get_settings.return_value = {'rate_limit_per_minute': 0}
        monkeypatch.setattr(routes, 'get_service', lambda: service)
        started, release = asyncio.Event(), asyncio.Event()
        calls = []
        async def complete(body, user, service):
            calls.append(user['id'])
            started.set()
            await release.wait()
            return JSONResponse({'message': {'role': 'assistant', 'content': 'ok'}, 'finish_reason': 'stop', 'mode': body.mode})
        monkeypatch.setattr(routes, '_complete_body', complete)
        app = FastAPI()
        app.include_router(bc.router, prefix='/api/assistant')
        app.dependency_overrides[auth_routes.require_auth_enabled] = lambda: None
        app.dependency_overrides[auth_routes.require_user] = lambda: {'id': str(owner)}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as c:
            path = '/api/assistant/browser-completions'
            rid = str(uuid.uuid4())
            body = {'request_id': rid, 'mode': 'suggest', 'messages': [{'role': 'user', 'content': 'hi'}], 'context': {}}
            responses = await asyncio.gather(*(c.post(path, json=body) for _ in range(8)))
            assert all(r.status_code == 200 and r.json()['status'] == 'pending' for r in responses)
            await asyncio.wait_for(started.wait(), 2)
            assert len(calls) == 1
            # Even when the worker's timestamp looks ancient, a live session
            # lock keeps it pending and continues to consume admission.
            async with pool.acquire() as conn:
                await conn.execute("UPDATE powerx_browser_completions_v1 SET updated_at=now()-interval '31 minutes' WHERE request_id=$1", uuid.UUID(rid))
            monkeypatch.setattr(bc, 'MAX_ACTIVE', 1)
            assert (await c.get(path + '/' + rid)).json()['status'] == 'pending'
            app.dependency_overrides[auth_routes.require_user] = lambda: {'id': str(other)}
            assert (await c.post(path, json={**body, 'request_id': str(uuid.uuid4())})).status_code == 429
            app.dependency_overrides[auth_routes.require_user] = lambda: {'id': str(owner)}
            monkeypatch.setattr(bc, 'MAX_ACTIVE', 8)
            assert (await c.post(path, json={**body, 'mode': 'act'})).status_code == 409
            assert (await c.post(path, json={**body, 'request_id': str(uuid.uuid4())})).status_code == 429
            app.dependency_overrides[auth_routes.require_user] = lambda: {'id': str(other)}
            assert (await c.get(path + '/' + rid)).status_code == 404
            app.dependency_overrides[auth_routes.require_user] = lambda: {'id': str(owner)}
            release.set()
            await asyncio.gather(*list(bc._tasks))
            result = (await c.get(path + '/' + rid)).json()
            assert result['status'] == 'done' and result['reply']['message']['content'] == 'ok'
            assert (await c.post(path, json=body)).json() == result
            assert len(calls) == 1
            # A lost worker's pending row fails closed and its id remains a tombstone.
            lost = uuid.uuid4()
            async with pool.acquire() as conn:
                await conn.execute('''INSERT INTO powerx_browser_completions_v1
                    (owner_id, request_id, request_hash, status, updated_at)
                    VALUES ($1,$2,'x','pending', now() - interval '31 minutes')''', owner, lost)
            result = (await c.get(path + '/' + str(lost))).json()
            assert result['status'] == 'error' and 'unknown' in result['detail'].lower()
            assert (await c.post(path, json={**body, 'request_id': str(lost)})).status_code == 409
            # A delayed scheduled worker cannot dispatch after expiry won.
            parsed = routes.AssistantBody.model_validate({k: v for k, v in body.items() if k != 'request_id'})
            await bc._run(owner, lost, parsed, {'id': str(owner)}, service)
            assert len(calls) == 1
            # Nor may it claim a stale row before an expiration pass occurs.
            delayed = uuid.uuid4()
            async with pool.acquire() as conn:
                await conn.execute("INSERT INTO powerx_browser_completions_v1 (owner_id,request_id,request_hash,status,updated_at) VALUES ($1,$2,'x','pending',now()-interval '31 minutes')", owner, delayed)
            await bc._run(owner, delayed, parsed, {'id': str(owner)}, service)
            assert len(calls) == 1
            assert (await c.get(path + '/' + str(delayed))).json()['status'] == 'error'
            # Expirer holds the fence before committing: a scheduled worker
            # must return promptly without claiming or overwriting the row.
            racing = uuid.uuid4()
            async with pool.acquire() as conn:
                await conn.execute("INSERT INTO powerx_browser_completions_v1 (owner_id,request_id,request_hash,status,updated_at) VALUES ($1,$2,'x','pending',now()-interval '31 minutes')", owner, racing)
                async with conn.transaction():
                    await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2::uuid::text, 0))", owner, racing)
                    await asyncio.wait_for(bc._run(owner, racing, parsed, {'id': str(owner)}, service), 2)
                    assert len(calls) == 1
                    await conn.execute("UPDATE powerx_browser_completions_v1 SET status='error',detail=$3 WHERE owner_id=$1 AND request_id=$2", owner, racing, bc.UNKNOWN)
            assert (await c.get(path + '/' + str(racing))).json()['detail'] == bc.UNKNOWN
            async with pool.acquire() as conn:
                await conn.execute("UPDATE powerx_browser_completions_v1 SET updated_at=now()-interval '8 days' WHERE request_id=$1", uuid.UUID(rid))
            result = (await c.get(path + '/' + rid)).json()
            assert result['status'] == 'error' and 'expired' in result['detail'].lower()
            assert (await c.post(path, json=body)).json() == result
            assert len(calls) == 1
            # Losing the session fence interrupts local work. Even if the
            # provider already saw the request, the ID is never dispatched again.
            dispatched, cancelled = asyncio.Event(), asyncio.Event()
            async def interrupted(*args):
                dispatched.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.set()
            monkeypatch.setattr(routes, '_complete_body', interrupted)
            lost_session_id = str(uuid.uuid4())
            lost_session_body = {**body, 'request_id': lost_session_id}
            assert (await c.post(path, json=lost_session_body)).status_code == 200
            await asyncio.wait_for(dispatched.wait(), 2)
            pid = worker_connections[-1].get_server_pid()
            async with pool.acquire() as conn:
                await conn.execute('SELECT pg_terminate_backend($1)', pid)
            await asyncio.wait_for(cancelled.wait(), 2)
            await asyncio.gather(*list(bc._tasks))
            async with pool.acquire() as conn:
                await conn.execute("UPDATE powerx_browser_completions_v1 SET updated_at=now()-interval '31 minutes' WHERE request_id=$1", uuid.UUID(lost_session_id))
            lost_result = (await c.get(path + '/' + lost_session_id)).json()
            assert lost_result['status'] == 'error' and 'unknown' in lost_result['detail'].lower()
            assert (await c.post(path, json=lost_session_body)).json() == lost_result
    finally:
        if pool:
            await pool.close()
        await admin.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        await admin.close()


@pytest.mark.asyncio
async def test_worker_reuses_completion_accounting_and_bounds_persistence(monkeypatch):
    class Connection:
        claimed = True
        updates = []
        async def fetchval(self, sql, *args):
            return True if 'pg_try_advisory_lock' in sql else self.claimed
        async def execute(self, sql, *args):
            self.updates.append(args)
        def is_closed(self):
            return False
        def add_termination_listener(self, callback):
            pass
        def remove_termination_listener(self, callback):
            pass
        async def close(self, **kwargs):
            pass
    conn = Connection()
    monkeypatch.setattr(bc, '_worker_connection', AsyncMock(return_value=conn))
    monkeypatch.setattr(bc.execution_settings, 'get_execution_location', AsyncMock(return_value='browser'))
    charge = AsyncMock(return_value=('ref', 42))
    refund = AsyncMock()
    monkeypatch.setattr(routes.billing_service, 'charge_ai_call', charge)
    monkeypatch.setattr(routes.billing_service, 'refund_ai_call', refund)
    service = MagicMock()
    service.store.get_settings.return_value = {}
    service.complete = AsyncMock(return_value={'choices': [{'message': {'role': 'assistant', 'content': 'ok'}, 'finish_reason': 'stop'}]})
    user = {'id': str(uuid.uuid4())}
    owner, rid = uuid.UUID(user['id']), uuid.uuid4()
    body = routes.AssistantBody.model_validate({'mode': 'suggest', 'messages': [{'role': 'user', 'content': 'hi'}]})
    await bc._run(owner, rid, body, user, service)
    assert conn.updates[-1][2] == 'done'
    assert json.loads(conn.updates[-1][3])['message']['content'] == 'ok'
    assert charge.await_args.args == (user['id'],)
    assert charge.await_args.kwargs['reference'].startswith('ai:')
    service.complete.assert_awaited_once()
    refund.assert_not_awaited()
    # If a delayed task was already expired, it must not charge or dispatch.
    conn.claimed = False
    await bc._run(owner, uuid.uuid4(), body, user, service)
    assert charge.await_count == 1 and service.complete.await_count == 1
    # Oversized replies are not persisted, although the external action happened.
    conn.claimed = True
    monkeypatch.setattr(bc, 'MAX_RESULT_BYTES', 10)
    await bc._run(owner, uuid.uuid4(), body, user, service)
    assert conn.updates[-1][2] == 'error' and conn.updates[-1][3] is None
    assert 'large' in conn.updates[-1][4]
    # Upstream details (possibly secrets) are not retained on errors.
    service.complete = AsyncMock(side_effect=RuntimeError('secret upstream data'))
    await bc._run(owner, uuid.uuid4(), body, user, service)
    assert conn.updates[-1][2] == 'error'
    assert 'secret' not in conn.updates[-1][4]
    assert refund.await_count == 1


@pytest.mark.asyncio
async def test_cancelled_after_charge_refunds_shielded(monkeypatch):
    charge = AsyncMock(return_value=('known-charge', 1))
    entered, finish, refunded = asyncio.Event(), asyncio.Event(), asyncio.Event()
    async def refund(user_id, ref):
        assert (user_id, ref) == ('owner', 'known-charge')
        entered.set()
        await finish.wait()
        refunded.set()
    refund_mock = AsyncMock(side_effect=refund)
    monkeypatch.setattr(routes.billing_service, 'charge_ai_call', charge)
    monkeypatch.setattr(routes.billing_service, 'refund_ai_call', refund_mock)
    service = MagicMock()
    service.store.get_settings.return_value = {}
    async def complete(*args):
        await asyncio.Event().wait()
    service.complete = AsyncMock(side_effect=complete)
    body = routes.AssistantBody.model_validate({'messages': [{'role': 'user', 'content': 'hi'}]})
    worker = asyncio.create_task(routes._complete_body(body, {'id': 'owner'}, service))
    while service.complete.await_count == 0:
        await asyncio.sleep(0)
    worker.cancel()
    await asyncio.wait_for(entered.wait(), 2)
    worker.cancel()  # shielded refund survives another cancellation
    with pytest.raises(asyncio.CancelledError):
        await worker
    finish.set()
    await asyncio.wait_for(refunded.wait(), 2)
    refund_mock.assert_awaited_once_with('owner', 'known-charge')


@pytest.mark.asyncio
async def test_known_credit_failure_is_safe_and_terminal(monkeypatch):
    class Connection:
        updates = []
        async def fetchval(self, *args): return True
        async def execute(self, sql, *args): self.updates.append(args)
        def is_closed(self): return False
        def add_termination_listener(self, callback): pass
        def remove_termination_listener(self, callback): pass
        async def close(self, **kwargs): pass
    conn = Connection()
    monkeypatch.setattr(bc, '_worker_connection', AsyncMock(return_value=conn))
    monkeypatch.setattr(bc.execution_settings, 'get_execution_location', AsyncMock(return_value='browser'))
    monkeypatch.setattr(routes.billing_service, 'charge_ai_call', AsyncMock(side_effect=ValueError(bc.NO_CREDITS)))
    service = MagicMock()
    service.store.get_settings.return_value = {}
    service.complete = AsyncMock()
    body = routes.AssistantBody.model_validate({'messages': [{'role': 'user', 'content': 'hi'}]})
    await bc._run(uuid.uuid4(), uuid.uuid4(), body, {'id': 'owner'}, service)
    assert conn.updates[-1][2] == 'error'
    assert conn.updates[-1][4] == bc.NO_CREDITS
    service.complete.assert_not_awaited()


@pytest.mark.asyncio
async def test_worker_timeout_refunds_known_charge_and_records_unknown(monkeypatch):
    class Connection:
        updates = []
        async def fetchval(self, *args): return True
        async def execute(self, sql, *args): self.updates.append(args)
        def is_closed(self): return False
        def add_termination_listener(self, callback): pass
        def remove_termination_listener(self, callback): pass
        async def close(self, **kwargs): pass
    conn = Connection()
    monkeypatch.setattr(bc, '_worker_connection', AsyncMock(return_value=conn))
    monkeypatch.setattr(bc.execution_settings, 'get_execution_location', AsyncMock(return_value='browser'))
    monkeypatch.setattr(bc, 'CALL_TIMEOUT', 0.02)
    monkeypatch.setattr(routes.billing_service, 'charge_ai_call', AsyncMock(return_value=('charged', 0)))
    refund = AsyncMock()
    monkeypatch.setattr(routes.billing_service, 'refund_ai_call', refund)
    service = MagicMock()
    service.store.get_settings.return_value = {}
    async def complete(*args):
        await asyncio.Event().wait()
    service.complete = AsyncMock(side_effect=complete)
    body = routes.AssistantBody.model_validate({'messages': [{'role': 'user', 'content': 'hi'}]})
    await bc._run(uuid.uuid4(), uuid.uuid4(), body, {'id': 'owner'}, service)
    refund.assert_awaited_once_with('owner', 'charged')
    assert conn.updates[-1][2] == 'error' and conn.updates[-1][4] == bc.UNKNOWN

@pytest.mark.asyncio
@pytest.mark.parametrize('failure', [
    routes.AIUnavailable('upstream unavailable'),
    routes.AIUpstreamRejected(400, 'rejected'),
    RuntimeError('unexpected'),
])
async def test_cancellation_during_failure_refund_keeps_reconciliation(monkeypatch, failure):
    monkeypatch.setattr(routes.billing_service, 'charge_ai_call', AsyncMock(return_value=('ref', 0)))
    entered, release, finished = asyncio.Event(), asyncio.Event(), asyncio.Event()
    async def refund(*args):
        entered.set()
        await release.wait()
        finished.set()
    mock_refund = AsyncMock(side_effect=refund)
    monkeypatch.setattr(routes.billing_service, 'refund_ai_call', mock_refund)
    service = MagicMock()
    service.store.get_settings.return_value = {}
    service.complete = AsyncMock(side_effect=failure)
    body = routes.AssistantBody.model_validate({'messages': [{'role': 'user', 'content': 'hi'}]})
    task = asyncio.create_task(routes._complete_body(body, {'id': 'owner'}, service))
    await asyncio.wait_for(entered.wait(), 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert routes._refund_tasks
    release.set()
    await asyncio.wait_for(finished.wait(), 1)
    await asyncio.gather(*list(routes._refund_tasks))
    mock_refund.assert_awaited_once_with('owner', 'ref')


@pytest.mark.asyncio
async def test_refund_bounded_wait_and_retry_after_ambiguous_commit(monkeypatch):
    monkeypatch.setattr(routes, 'REFUND_WAIT_SECONDS', .01)
    monkeypatch.setattr(routes, 'REFUND_RETRY_DELAY', 0)
    release = asyncio.Event()
    credits, refunded, attempts = [], set(), []
    async def refund(user, reference):
        attempts.append(reference)
        await release.wait()
        # Model the row lock and transactional ledger idempotency: first call
        # committed but its acknowledgement was lost.
        if reference not in refunded:
            refunded.add(reference)
            credits.append(1)
            raise ConnectionError('commit acknowledgement lost')
    monkeypatch.setattr(routes.billing_service, 'refund_ai_call', refund)
    await asyncio.wait_for(routes._refund_failed_call('owner', 'ref'), .2)
    assert routes._refund_tasks and not credits
    release.set()
    await asyncio.wait_for(asyncio.gather(*list(routes._refund_tasks)), 1)
    assert attempts == ['ref', 'ref'] and credits == [1]


@pytest.mark.asyncio
@pytest.mark.parametrize('stage', ['mode', 'completion', 'write'])
async def test_stuck_operations_cannot_hold_worker_session_forever(monkeypatch, stage):
    release, started = asyncio.Event(), asyncio.Event()
    async def stubborn():
        started.set()
        try:
            await release.wait()
        except asyncio.CancelledError:
            await release.wait()
        return 'browser'
    class Connection:
        closed = False
        async def fetchval(self, *args): return True
        async def execute(self, *args):
            if stage == 'write': await stubborn()
        def is_closed(self): return self.closed
        def add_termination_listener(self, callback): pass
        def remove_termination_listener(self, callback): pass
        async def close(self, **kwargs): self.closed = True
        def terminate(self): self.closed = True
    conn = Connection()
    monkeypatch.setattr(bc, 'DB_WAIT_SECONDS', .02)
    monkeypatch.setattr(bc, 'CLEANUP_WAIT_SECONDS', .02)
    monkeypatch.setattr(bc, 'CALL_TIMEOUT', .02)
    monkeypatch.setattr(bc, '_worker_connection', AsyncMock(return_value=conn))
    monkeypatch.setattr(bc.execution_settings, 'get_execution_location',
                        stubborn if stage == 'mode' else AsyncMock(return_value='browser'))
    if stage == 'completion':
        async def complete(*args):
            await stubborn()
            return JSONResponse({'ok': True})
        monkeypatch.setattr(routes, '_complete_body', complete)
    else:
        monkeypatch.setattr(routes, '_complete_body', AsyncMock(return_value=JSONResponse({'ok': True})))
    body = routes.AssistantBody.model_validate({'messages': [{'role': 'user', 'content': 'hi'}]})
    try:
        await asyncio.wait_for(bc._run(uuid.uuid4(), uuid.uuid4(), body, {'id': 'owner'}, MagicMock()), .5)
        assert started.is_set() and conn.closed
        assert bc._cleanup_tasks
    finally:
        release.set()
        if bc._cleanup_tasks:
            await asyncio.wait_for(asyncio.gather(*list(bc._cleanup_tasks), return_exceptions=True), 1)

@pytest.mark.asyncio
async def test_real_refund_reconciliation_is_idempotent_after_lost_ack(monkeypatch):
    url = os.environ.get('TEST_AI_JOBS_DATABASE_URL')
    if not url:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')
    from app.billing import service as billing
    from app.auth import db
    admin = await asyncpg.connect(url)
    schema = 'browser_refund_' + uuid.uuid4().hex
    pool = None
    try:
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = await asyncpg.create_pool(url, min_size=1, max_size=5, server_settings={'search_path': schema})
        await pool.execute("""CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            email text NOT NULL DEFAULT '', name text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '',
            blocked boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())""")
        await pool.execute("CREATE TABLE app_settings (key text PRIMARY KEY, value text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now())")
        monkeypatch.setattr(db, 'get_pool', AsyncMock(return_value=pool))
        monkeypatch.setattr(billing, '_schema_ready', False)
        monkeypatch.setattr(billing, '_schema_lock', asyncio.Lock())
        await billing.ensure_schema()
        owner = str(await pool.fetchval('INSERT INTO users DEFAULT VALUES RETURNING id'))
        ref, _ = await billing.charge_ai_call(owner)
        real_refund = billing.refund_ai_call
        calls = []
        async def lost_ack(user, reference):
            calls.append(reference)
            await real_refund(user, reference)
            if len(calls) == 1:
                raise ConnectionError('lost commit acknowledgement')
        monkeypatch.setattr(billing, 'refund_ai_call', lost_ack)
        monkeypatch.setattr(routes, 'REFUND_RETRY_DELAY', 0)
        await routes._refund_failed_call(owner, ref)
        await asyncio.gather(*(real_refund(owner, ref) for _ in range(3)))
        assert len(calls) == 2
        assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE kind='refund'") == 1
        assert await pool.fetchval('SELECT powerx_daily_used FROM users WHERE id=$1::uuid', owner) == 0
    finally:
        if pool:
            await pool.close()
        await admin.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        await admin.close()

@pytest.mark.asyncio
async def test_repeated_cancellation_during_cleanup_closes_session(monkeypatch):
    started, cleanup_started, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    class Connection:
        closed = False
        async def fetchval(self, *args): return True
        async def execute(self, *args): pass
        def is_closed(self): return self.closed
        def add_termination_listener(self, callback): pass
        def remove_termination_listener(self, callback): pass
        async def close(self, **kwargs): self.closed = True
        def terminate(self): self.closed = True
    conn = Connection()
    async def completion(*args):
        started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cleanup_started.set()
            await release.wait()
    monkeypatch.setattr(bc, '_worker_connection', AsyncMock(return_value=conn))
    monkeypatch.setattr(bc.execution_settings, 'get_execution_location', AsyncMock(return_value='browser'))
    monkeypatch.setattr(routes, '_complete_body', completion)
    body = routes.AssistantBody.model_validate({'messages': [{'role': 'user', 'content': 'hi'}]})
    task = asyncio.create_task(bc._run(uuid.uuid4(), uuid.uuid4(), body, {'id': 'owner'}, MagicMock()))
    try:
        await asyncio.wait_for(started.wait(), 1)
        task.cancel()
        await asyncio.wait_for(cleanup_started.wait(), 1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
        assert conn.closed and bc._cleanup_tasks
    finally:
        release.set()
        if bc._cleanup_tasks:
            await asyncio.gather(*list(bc._cleanup_tasks), return_exceptions=True)

@pytest.mark.asyncio
@pytest.mark.parametrize('failure_after_ack', [False, True])
async def test_cancel_during_committed_charge_ack_refunds_known_reference(monkeypatch, failure_after_ack):
    committed, ack = asyncio.Event(), asyncio.Event()
    ledger, refunds = {}, []
    async def charge(owner, reference=None):
        # Commit has already happened, but the caller has not received its ref.
        ledger[reference] = owner
        committed.set()
        await ack.wait()
        if failure_after_ack:
            raise ConnectionError('lost charge commit acknowledgement')
        return reference, 0
    async def refund(owner, reference):
        assert ledger.get(reference) == owner
        if reference not in refunds:
            refunds.append(reference)
    monkeypatch.setattr(routes.billing_service, 'charge_ai_call', charge)
    monkeypatch.setattr(routes.billing_service, 'refund_ai_call', refund)
    service = MagicMock()
    service.store.get_settings.return_value = {}
    service.complete = AsyncMock()
    body = routes.AssistantBody.model_validate({'messages': [{'role': 'user', 'content': 'hi'}]})
    request = asyncio.create_task(routes._complete_body(body, {'id': 'owner'}, service))
    await asyncio.wait_for(committed.wait(), 1)
    request.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request
    await asyncio.sleep(0)
    assert not refunds  # No race against a still-running charge.
    service.complete.assert_not_awaited()
    ack.set()
    await asyncio.wait_for(asyncio.gather(*list(routes._refund_tasks)), 1)
    assert refunds == list(ledger)
    assert not routes._billing_slots


@pytest.mark.asyncio
async def test_timed_out_refund_is_cancelled_and_retries_do_not_overlap(monkeypatch):
    monkeypatch.setattr(routes, 'REFUND_OPERATION_SECONDS', .01)
    monkeypatch.setattr(routes, 'REFUND_WAIT_SECONDS', .01)
    monkeypatch.setattr(routes, 'REFUND_RETRY_DELAY', 0)
    cancelled, release = asyncio.Event(), asyncio.Event()
    attempts = []
    async def refund(*args):
        attempts.append(1)
        if len(attempts) == 1:
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                await release.wait()  # model a dependency resisting cancellation
    monkeypatch.setattr(routes.billing_service, 'refund_ai_call', refund)
    await routes._refund_failed_call('owner', 'ref')
    await asyncio.wait_for(cancelled.wait(), 1)
    await asyncio.sleep(.03)
    assert len(attempts) == 1
    assert len(routes._billing_slots) == 1
    release.set()
    await asyncio.wait_for(asyncio.gather(*list(routes._refund_tasks)), 1)
    assert len(attempts) == 2
    assert not routes._billing_slots


@pytest.mark.asyncio
async def test_billing_capacity_fails_closed_before_charge(monkeypatch):
    monkeypatch.setattr(routes, 'MAX_BILLING_TASKS', 1)
    monkeypatch.setattr(routes, 'REFUND_OPERATION_SECONDS', .01)
    monkeypatch.setattr(routes, 'REFUND_WAIT_SECONDS', .01)
    cancelled, release = asyncio.Event(), asyncio.Event()
    async def stuck_refund(*args):
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.set()
            await release.wait()
    monkeypatch.setattr(routes.billing_service, 'refund_ai_call', stuck_refund)
    charge = AsyncMock()
    monkeypatch.setattr(routes.billing_service, 'charge_ai_call', charge)
    service = MagicMock()
    service.store.get_settings.return_value = {}
    service.complete = AsyncMock()
    body = routes.AssistantBody.model_validate({'messages': [{'role': 'user', 'content': 'hi'}]})
    await routes._refund_failed_call('owner', 'ref')
    await asyncio.wait_for(cancelled.wait(), 1)
    response = await routes._complete_body(body, {'id': 'other'}, service)
    assert response.status_code == 503
    charge.assert_not_awaited()
    service.complete.assert_not_awaited()
    release.set()
    # Subsequent timed-out retries also need to finish promptly.
    monkeypatch.setattr(routes.billing_service, 'refund_ai_call', AsyncMock())
    monkeypatch.setattr(routes, 'REFUND_RETRY_DELAY', 0)
    await asyncio.wait_for(asyncio.gather(*list(routes._refund_tasks)), 1)
    assert not routes._billing_slots


@pytest.mark.asyncio
async def test_real_cancel_during_charge_commit_ack_refunds_once(monkeypatch):
    url = os.environ.get('TEST_AI_JOBS_DATABASE_URL')
    if not url:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')
    from app.billing import service as billing
    from app.auth import db
    admin = await asyncpg.connect(url)
    schema = 'charge_ack_' + uuid.uuid4().hex
    pool = None
    try:
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = await asyncpg.create_pool(url, min_size=1, max_size=2, server_settings={'search_path': schema})
        await pool.execute("""CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            email text NOT NULL DEFAULT '', name text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '',
            blocked boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())""")
        await pool.execute("CREATE TABLE app_settings (key text PRIMARY KEY, value text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now())")
        monkeypatch.setattr(db, 'get_pool', AsyncMock(return_value=pool))
        monkeypatch.setattr(billing, '_schema_ready', False)
        monkeypatch.setattr(billing, '_schema_lock', asyncio.Lock())
        await billing.ensure_schema()
        owner = str(await pool.fetchval('INSERT INTO users DEFAULT VALUES RETURNING id'))
        committed, ack = asyncio.Event(), asyncio.Event()
        real_charge, real_refund = billing.charge_ai_call, billing.refund_ai_call
        async def charge_with_blocked_ack(user, reference=None):
            result = await real_charge(user, reference=reference)
            committed.set()
            await ack.wait()
            return result
        monkeypatch.setattr(billing, 'charge_ai_call', charge_with_blocked_ack)
        service = MagicMock()
        service.store.get_settings.return_value = {}
        service.complete = AsyncMock()
        body = routes.AssistantBody.model_validate({'messages': [{'role': 'user', 'content': 'hi'}]})
        task = asyncio.create_task(routes._complete_body(body, {'id': owner}, service))
        await asyncio.wait_for(committed.wait(), 2)
        reference = await pool.fetchval("SELECT reference FROM credit_ledger WHERE kind='ai_use'")
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE kind='refund'") == 0
        ack.set()
        await asyncio.wait_for(asyncio.gather(*list(routes._refund_tasks)), 2)
        await asyncio.gather(*(real_refund(owner, reference) for _ in range(3)))
        assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE kind='refund'") == 1
        assert await pool.fetchval('SELECT powerx_daily_used FROM users WHERE id=$1::uuid', owner) == 0
        service.complete.assert_not_awaited()
    finally:
        if pool:
            await pool.close()
        await admin.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        await admin.close()

@pytest.mark.asyncio
async def test_refund_stalled_commit_terminates_database_connection(monkeypatch):
    from app.billing import service as billing
    closed = asyncio.Event()
    class Transaction:
        async def __aenter__(self): return self
        async def __aexit__(self, *args):
            await closed.wait()
            raise ConnectionError('connection terminated during commit')
    class Connection:
        def transaction(self): return Transaction()
        def terminate(self): closed.set()
        async def fetchrow(self, sql, *args):
            if 'SELECT source' in sql:
                from datetime import datetime, timezone
                return {'source': billing.SOURCE_PAID, 'created_at': datetime.now(timezone.utc)}
            return {'id': 'owner'}
        async def fetchval(self, *args): return None
        async def execute(self, *args): pass
    class Acquisition:
        async def __aenter__(self): return Connection()
        async def __aexit__(self, *args): pass
    class Pool:
        def acquire(self, timeout):
            assert timeout == .01
            return Acquisition()
    monkeypatch.setattr(billing, 'REFUND_DB_SECONDS', .01)
    monkeypatch.setattr(billing, 'ensure_schema', AsyncMock())
    monkeypatch.setattr(billing.db, 'get_pool', AsyncMock(return_value=Pool()))
    with pytest.raises(ConnectionError):
        await asyncio.wait_for(billing.refund_ai_call('owner', 'ref'), .5)
    assert closed.is_set()


@pytest.mark.asyncio
async def test_charge_timeout_cancels_operation_and_reconciles_without_dispatch(monkeypatch):
    monkeypatch.setattr(routes, 'CHARGE_WAIT_SECONDS', .01)
    monkeypatch.setattr(routes, 'REFUND_RETRY_DELAY', 0)
    cancelled = asyncio.Event()
    async def charge(owner, reference):
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()
    refund = AsyncMock(side_effect=ValueError('no charge'))
    monkeypatch.setattr(routes.billing_service, 'charge_ai_call', charge)
    monkeypatch.setattr(routes.billing_service, 'refund_ai_call', refund)
    service = MagicMock()
    service.store.get_settings.return_value = {}
    service.complete = AsyncMock()
    body = routes.AssistantBody.model_validate({'messages': [{'role': 'user', 'content': 'hi'}]})
    response = await routes._complete_body(body, {'id': 'owner'}, service)
    assert response.status_code == 503
    await asyncio.wait_for(cancelled.wait(), 1)
    await asyncio.wait_for(asyncio.gather(*list(routes._refund_tasks)), 1)
    assert refund.await_count == routes.REFUND_ATTEMPTS
    assert len({c.args[1] for c in refund.await_args_list}) == 1
    service.complete.assert_not_awaited()
    assert not routes._billing_slots

@pytest.mark.asyncio
async def test_cancel_during_inflight_charge_waits_for_commit_before_refund(monkeypatch):
    started, commit = asyncio.Event(), asyncio.Event()
    ledger, refunds = {}, []
    async def charge(owner, reference):
        started.set()
        await commit.wait()
        ledger[reference] = owner
        return reference, 0
    async def refund(owner, reference):
        assert ledger[reference] == owner
        refunds.append(reference)
    monkeypatch.setattr(routes.billing_service, 'charge_ai_call', charge)
    monkeypatch.setattr(routes.billing_service, 'refund_ai_call', refund)
    service = MagicMock()
    service.store.get_settings.return_value = {}
    service.complete = AsyncMock()
    body = routes.AssistantBody.model_validate({'messages': [{'role': 'user', 'content': 'hi'}]})
    task = asyncio.create_task(routes._complete_body(body, {'id': 'owner'}, service))
    await asyncio.wait_for(started.wait(), 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await asyncio.sleep(.01)
    assert not refunds
    commit.set()
    await asyncio.wait_for(asyncio.gather(*list(routes._refund_tasks)), 1)
    assert refunds == list(ledger)
    service.complete.assert_not_awaited()
