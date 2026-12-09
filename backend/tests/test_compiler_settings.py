"""Independent, fail-closed compiler settings, without changing compile paths."""
import asyncio
import os
import uuid

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.ai import compiler_settings, routes


class FakeConnection:
    def __init__(self):
        self.value = None
        self.table = False

    async def execute(self, sql, *args):
        if sql.startswith('CREATE TABLE'):
            self.table = True
        elif sql.startswith('INSERT'):
            self.value = args[0]

    async def fetchval(self, sql):
        if 'to_regclass' in sql:
            return not self.table
        return self.value

    def transaction(self):
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass


class FakePool:
    def __init__(self):
        self.conn = FakeConnection()

    def acquire(self):
        return self.conn


@pytest.fixture
def env(monkeypatch):
    pool = FakePool()
    async def get_pool(): return pool
    monkeypatch.setattr(compiler_settings.db, 'get_pool', get_pool)
    monkeypatch.setattr(compiler_settings, '_schema_ready', False)
    monkeypatch.setattr(compiler_settings, '_schema_lock', asyncio.Lock())
    monkeypatch.setenv('ADMIN_PASSWORD', 'correct horse')
    monkeypatch.setattr(routes, '_login_limiter', type(routes._login_limiter)())
    app = FastAPI()
    app.include_router(routes.admin_router, prefix='/admin')
    client = TestClient(app)
    token = client.post('/admin/login', json={'password': 'correct horse'}).json()['token']
    return client, {'Authorization': f'Bearer {token}'}, pool


def test_admin_default_validation_and_fail_closed(env, monkeypatch):
    client, headers, pool = env
    assert client.get('/admin/compiler-settings').status_code == 401
    assert client.put('/admin/compiler-settings', json={'compiler_location': 'server'}).status_code == 401
    assert client.get('/admin/compiler-settings', headers=headers).json() == {
        'compiler_location': 'server', 'browser_available': False}
    for value in ('browser',):
        response = client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': value})
        assert response.status_code == 409
        assert 'not available' in response.json()['detail']
        assert pool.conn.value is None
    for value in ('invalid', None, 1):
        assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': value}).status_code == 422
    # A runtime environment variable must not be capable of enabling unfinished code.
    monkeypatch.setenv('ENABLE_BROWSER_COMPILER', 'true')
    assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': 'browser'}).status_code == 409
    assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': 'server'}).status_code == 200
    assert pool.conn.value == 'server'
    # Emulate another process/restart: the database row remains authoritative.
    monkeypatch.setattr(compiler_settings, '_schema_ready', False)
    assert client.get('/admin/compiler-settings', headers=headers).json()['compiler_location'] == 'server'
    pool.conn.value = 'browser'
    assert client.get('/admin/compiler-settings', headers=headers).status_code == 503
    assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': 'server'}).status_code == 200


def test_database_failure_does_not_fake_default(env, monkeypatch):
    client, headers, _ = env
    async def unavailable(): raise RuntimeError('offline')
    monkeypatch.setattr(compiler_settings.db, 'get_pool', unavailable)
    assert client.get('/admin/compiler-settings', headers=headers).status_code == 503
    assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': 'server'}).status_code == 503


def test_postgres_persistence_and_schema_isolation(monkeypatch):
    url = os.environ.get('TEST_AI_JOBS_DATABASE_URL')
    if not url:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')

    async def exercise():
        schema = 'test_compiler_' + uuid.uuid4().hex
        admin = await asyncpg.connect(url)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = None
        try:
            pool = await asyncpg.create_pool(url, min_size=1, max_size=5, server_settings={'search_path': schema})
            async def get_pool(): return pool
            monkeypatch.setattr(compiler_settings.db, 'get_pool', get_pool)
            monkeypatch.setattr(compiler_settings, '_schema_ready', False)
            monkeypatch.setattr(compiler_settings, '_schema_lock', asyncio.Lock())
            assert await asyncio.gather(*(compiler_settings.get_compiler_location() for _ in range(5))) == ['server'] * 5
            await compiler_settings.set_compiler_location('server')
            await pool.close()
            pool = await asyncpg.create_pool(url, min_size=1, max_size=5, server_settings={'search_path': schema})
            monkeypatch.setattr(compiler_settings, '_schema_ready', False)
            assert await compiler_settings.get_compiler_location() == 'server'
            assert await pool.fetchval('SELECT compiler_location FROM powerx_compiler_location_v1') == 'server'
            assert await pool.fetchval("SELECT to_regclass('powerx_ai_execution_location_v1') IS NULL")
        finally:
            if pool is not None:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()
    asyncio.run(exercise())
