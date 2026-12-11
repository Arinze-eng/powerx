"""Optional integration test in an isolated schema of a disposable PostgreSQL DB."""
import asyncio
import json
import os
import uuid
from types import SimpleNamespace

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi import FastAPI, HTTPException

from app.ai import execution_settings, jobs, routes
from app.ai.pool import KeyPool
from app.ai.store import AIStore
from app.auth import routes as auth_routes


URL = os.environ.get('TEST_AI_JOBS_DATABASE_URL')


def test_real_postgres_authority_and_fail_closed(tmp_path, monkeypatch):
    if not URL:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')

    async def exercise():
        schema = 'test_ai_execution_' + uuid.uuid4().hex
        admin = await asyncpg.connect(URL)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = None
        try:
            async def new_pool():
                return await asyncpg.create_pool(URL, min_size=1, max_size=5,
                                                  server_settings={'search_path': schema})
            pool = await new_pool()
            # Admission verifies the account before checking execution location;
            # it does not need an entitlement table.
            await pool.execute('''CREATE TABLE users (
                id uuid PRIMARY KEY, blocked boolean NOT NULL DEFAULT false
            )''')
            owner, other = str(uuid.uuid4()), str(uuid.uuid4())
            await pool.execute('INSERT INTO users(id) VALUES($1::uuid), ($2::uuid)', owner, other)
            state = {'pool': pool}
            async def get_pool(): return state['pool']
            monkeypatch.setattr(routes.execution_settings.db, 'get_pool', get_pool)
            monkeypatch.setattr(jobs, '_pool', get_pool)
            monkeypatch.setattr(routes.execution_settings, '_schema_ready', False)
            monkeypatch.setattr(routes.execution_settings, '_schema_lock', asyncio.Lock())
            monkeypatch.setattr(jobs, '_schema_ready', False)
            monkeypatch.setattr(jobs, '_schema_lock', asyncio.Lock())
            # A fresh schema can be initialized concurrently by multiple replicas.
            assert await asyncio.gather(*(routes.execution_settings.get_execution_location() for _ in range(5))) == ['browser'] * 5
            await execution_settings.set_execution_location('intermediary')
            assert await execution_settings.get_execution_location() == 'intermediary'
            await execution_settings.set_execution_location('browser')
            monkeypatch.setenv('ADMIN_PASSWORD', 'correct horse')
            monkeypatch.setattr(routes, '_login_limiter', type(routes._login_limiter)())
            key = Fernet.generate_key()
            store = AIStore(tmp_path / 'one.db', Fernet(key))
            store._conn.execute('INSERT INTO ai_settings(key, value) VALUES (?, ?)',
                                ('execution_location', json.dumps('server')))
            store._conn.commit()
            service = SimpleNamespace(store=store, pool=KeyPool(), routes=lambda: [],
                                      check_routes=lambda **kwargs: [])
            monkeypatch.setattr(routes, 'get_service', lambda: service)
            monkeypatch.setattr(jobs, 'get_service', lambda: service)
            monkeypatch.setattr(jobs._assistant_limiter, 'check', lambda *args: None)
            user = {'id': owner}
            app = FastAPI()
            app.include_router(routes.admin_router, prefix='/admin')
            app.include_router(routes.assistant_router, prefix='/assistant')
            app.include_router(jobs.router, prefix='/jobs')
            app.dependency_overrides[auth_routes.require_auth_enabled] = lambda: None
            app.dependency_overrides[auth_routes.require_user] = lambda: user
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
                assert (await client.get('/admin/config')).status_code == 401
                assert (await client.put('/admin/settings', json={'execution_location':'server'})).status_code == 401
                login = await client.post('/admin/login', json={'password':'correct horse'})
                headers = {'Authorization': 'Bearer ' + login.json()['token']}
                config = await client.get('/admin/config', headers=headers)
                assert config.json()['settings']['execution_location'] == 'browser'
                assert (await client.get('/assistant/capabilities')).json()['execution_location'] == 'browser'
                body = {'request_id': str(uuid.uuid4()), 'mode':'suggest',
                        'messages':[{'role':'user','content':'hello'}], 'context':{},
                        'workspace':{'active_board_id':None}}
                denied = await client.post('/jobs', json=body)
                assert denied.status_code == 403
                assert denied.json()['detail'] == 'Server execution is not enabled.'
                response = await client.put('/admin/settings', headers=headers,
                                            json={'execution_location':'server', 'rate_limit_per_minute': 9})
                assert response.status_code == 200
                assert response.json()['settings']['execution_location'] == 'server'
                assert store.get_settings()['rate_limit_per_minute'] == 9
                assert store._conn.execute('SELECT value FROM ai_settings WHERE key=?', ('execution_location',)).fetchone()[0] == '"server"'
                accepted = await client.post('/jobs', json=body)
                assert accepted.status_code == 200, accepted.text
                # Replace both the pool and local SQLite store, as after a restart or on another replica.
                await pool.close()
                pool = await new_pool()
                state['pool'] = pool
                service.store = AIStore(tmp_path / 'two.db', Fernet(key))
                assert (await client.get('/admin/config', headers=headers)).json()['settings']['execution_location'] == 'server'
                assert (await client.get('/assistant/capabilities')).json()['execution_location'] == 'server'
                assert (await client.put('/admin/settings', headers=headers, json={'model':'other'})).json()['settings']['execution_location'] == 'server'
                assert (await client.put('/admin/settings', headers=headers, json={'execution_location':'browser'})).status_code == 200
                assert (await client.post('/jobs', json=body)).json() == accepted.json()  # idempotent retry
                user['id'] = other
                denied = await client.post('/jobs', json={**body, 'request_id':str(uuid.uuid4())})
                assert denied.status_code == 403
                assert denied.json()['detail'] == 'Server execution is not enabled.'
                # Failure never reads stale SQLite or permits a new server job, and no unrelated SQLite setting is written.
                async def unavailable(): raise RuntimeError('database unavailable')
                monkeypatch.setattr(routes.execution_settings.db, 'get_pool', unavailable)
                monkeypatch.setattr(jobs, '_pool', unavailable)
                assert (await client.get('/admin/config', headers=headers)).status_code == 503
                assert (await client.get('/assistant/capabilities')).status_code == 503
                assert (await client.post('/admin/endpoints', headers=headers, json={'name':'not-created', 'base_url':'https://example.com'})).status_code == 503
                assert service.store.list_endpoints() == []
                result = await client.put('/admin/settings', headers=headers,
                                          json={'execution_location':'server', 'model':'should-not-write'})
                assert result.status_code == 503
                assert service.store.get_settings()['model'] == 'other'
                assert (await client.post('/jobs', json={**body, 'request_id':str(uuid.uuid4())})).status_code == 503
        finally:
            if pool is not None:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()

    asyncio.run(exercise())


def test_legacy_check_migration_is_lazy_serialized_and_preserves_other_constraints(monkeypatch):
    if not URL:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')
    old_check = 'powerx_ai_execution_location_v1_execution_location_check'
    new_check = 'powerx_ai_execution_location_v1_location_modes_check'

    async def exercise():
        schema = 'test_ai_execution_' + uuid.uuid4().hex
        admin = await asyncpg.connect(URL)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = None
        try:
            pool = await asyncpg.create_pool(URL, min_size=1, max_size=3,
                                              server_settings={'search_path': schema})
            await pool.execute('''CREATE TABLE powerx_ai_execution_location_v1 (
                singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
                execution_location text NOT NULL CHECK (execution_location IN ('browser', 'server')),
                CONSTRAINT operator_check CHECK (length(execution_location) < 32),
                CONSTRAINT operator_blocks_intermediary CHECK (execution_location <> 'intermediary')
            )''')

            async def get_pool(): return pool

            async def constraints():
                rows = await pool.fetch('''SELECT conname, oid FROM pg_catalog.pg_constraint
                    WHERE conrelid = 'powerx_ai_execution_location_v1'::regclass''')
                return {row['conname']: row['oid'] for row in rows}

            monkeypatch.setattr(execution_settings.db, 'get_pool', get_pool)
            monkeypatch.setattr(execution_settings, '_schema_ready', False)
            monkeypatch.setattr(execution_settings, '_schema_lock', asyncio.Lock())
            assert await execution_settings.get_execution_location() == 'browser'
            before = await constraints()
            assert old_check in before and new_check not in before
            for location in ('server', 'browser', 'server'):
                await execution_settings.set_execution_location(location)
                assert await execution_settings.get_execution_location() == location
            assert await constraints() == before  # plain modes never need ALTER privileges

            with pytest.raises(HTTPException) as failed:
                await execution_settings.set_execution_location('intermediary')
            assert failed.value.status_code == 503
            assert await execution_settings.get_execution_location() == 'server'
            assert await constraints() == before  # failed write also rolls back the DDL

            await pool.execute('ALTER TABLE powerx_ai_execution_location_v1 DROP CONSTRAINT operator_blocks_intermediary')
            before.pop('operator_blocks_intermediary')
            await asyncio.gather(*(execution_settings.set_execution_location('intermediary') for _ in range(3)))
            assert await execution_settings.get_execution_location() == 'intermediary'
            after = await constraints()
            assert old_check not in after and new_check in after
            assert {name: oid for name, oid in after.items() if name != new_check} == {
                name: oid for name, oid in before.items() if name != old_check
            }
            for location in ('browser', 'server', 'intermediary'):
                await execution_settings.set_execution_location(location)
                assert await execution_settings.get_execution_location() == location
            assert await constraints() == after
            with pytest.raises(asyncpg.CheckViolationError, match=new_check):
                await pool.execute("UPDATE powerx_ai_execution_location_v1 SET execution_location = 'invalid'")
        finally:
            if pool is not None:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()

    asyncio.run(exercise())
