"""Independent, fail-closed compiler settings, without changing compile paths."""
import asyncio
import os
import uuid

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fastapi import HTTPException

from app.ai import compiler_settings, routes
from app.services import github_actions_compile
from app.api.routes import compile as compile_routes
from app.api.routes.compile import CompileRequest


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


@pytest.fixture(autouse=True)
def configured_jwt_secret(monkeypatch):
    monkeypatch.setenv("JWT_SECRET", "test-only-configured-secret")
    monkeypatch.setattr(github_actions_compile, 'enabled', lambda: False)
    monkeypatch.setattr(routes.raspberry_pi_compiler, 'token', '')


def test_admin_default_validation_and_fail_closed(env, monkeypatch):
    client, headers, pool = env
    assert client.get('/admin/compiler-settings').status_code == 401
    assert client.get('/admin/compiler-settings', headers=headers).json() == {
        'compiler_location': 'server', 'browser_available': False, 'raspberry_pi_actions_configured': False}
    assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': 'browser'}).status_code == 409
    monkeypatch.setenv('ENABLE_BROWSER_COMPILER', 'true')
    assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': 'browser'}).status_code == 409
    pool.conn.value = 'browser'
    assert client.get('/admin/compiler-settings', headers=headers).json()['compiler_location'] == 'browser'
    assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': 'server'}).status_code == 200
    for value in ('invalid', None, 1):
        assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': value}).status_code == 422


def test_actions_selectable_only_with_configured_runner(env, monkeypatch):
    client, headers, pool = env
    monkeypatch.setattr(github_actions_compile, 'enabled', lambda: True)
    assert client.get('/admin/compiler-settings', headers=headers).json() == {
        'compiler_location': 'server', 'browser_available': True, 'raspberry_pi_actions_configured': False}
    assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': 'browser'}).status_code == 200
    assert pool.conn.value == 'browser'
    assert client.get('/admin/compiler-settings', headers=headers).json() == {
        'compiler_location': 'browser', 'browser_available': True, 'raspberry_pi_actions_configured': False}
    # Keep the stored choice visible instead of silently falling back to local builds.
    monkeypatch.setattr(github_actions_compile, 'enabled', lambda: False)
    assert client.get('/admin/compiler-settings', headers=headers).json() == {'compiler_location': 'browser', 'browser_available': False, 'raspberry_pi_actions_configured': False}
    assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': 'browser'}).status_code == 409
    assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': 'server'}).status_code == 200
    assert pool.conn.value == 'server'


def test_esp32_location_without_database_is_server(monkeypatch):
    async def no_pool(): return None
    monkeypatch.setattr(compiler_settings.db, 'get_pool', no_pool)
    assert asyncio.run(compiler_settings.esp32_compile_location()) == 'server'


def test_esp32_location_fails_closed_on_database_error(monkeypatch):
    async def broken(): raise RuntimeError('offline')
    monkeypatch.setattr(compiler_settings.db, 'get_pool', broken)
    with pytest.raises(HTTPException) as err:
        asyncio.run(compiler_settings.esp32_compile_location())
    assert err.value.status_code == 503


def test_esp32_location_preserves_stored_actions_selection(env, monkeypatch):
    _, _, pool = env
    pool.conn.value = 'browser'
    monkeypatch.setattr(github_actions_compile, 'enabled', lambda: False)
    assert asyncio.run(compiler_settings.esp32_compile_location()) == 'browser'
    monkeypatch.setattr(github_actions_compile, 'enabled', lambda: True)
    assert asyncio.run(compiler_settings.esp32_compile_location()) == 'browser'


def test_esp32_compile_gate_follows_location(env, monkeypatch):
    _, _, pool = env
    async def not_paid(_user_id):
        return False
    monkeypatch.setattr(compile_routes.billing_service, 'has_entitlement', not_paid)
    esp32 = CompileRequest(code='void setup(){}', board_fqbn='esp32:esp32:esp32')
    uno = CompileRequest(code='void setup(){}', board_fqbn='arduino:avr:uno')

    pool.conn.value = 'server'
    refusal = asyncio.run(compile_routes._esp32_compile_refusal(esp32, None))
    assert refusal is not None and refusal.status_code == 402  # server path still paid

    monkeypatch.setattr(github_actions_compile, 'enabled', lambda: True)
    pool.conn.value = 'browser'
    refusal = asyncio.run(compile_routes._esp32_compile_refusal(esp32, 'user-1'))
    assert refusal.status_code == 402
    assert b'esp32_entitlement_required' in refusal.body
    assert asyncio.run(compile_routes._esp32_compile_refusal(uno, None)) is None

    monkeypatch.setattr(github_actions_compile, 'enabled', lambda: False)
    refusal = asyncio.run(compile_routes._esp32_compile_refusal(esp32, 'user-1'))
    assert refusal.status_code == 402
    assert b'esp32_entitlement_required' in refusal.body
    assert asyncio.run(compile_routes._esp32_compile_refusal(uno, None)) is None


def test_database_failure_does_not_fake_default(env, monkeypatch):
    client, headers, _ = env
    async def unavailable(): raise RuntimeError('offline')
    monkeypatch.setattr(compiler_settings.db, 'get_pool', unavailable)
    assert client.get('/admin/compiler-settings', headers=headers).status_code == 503
    assert client.put('/admin/compiler-settings', headers=headers, json={'compiler_location': 'server'}).status_code == 503


def test_admin_browser_location_routes_compile_start_to_github_actions(env, monkeypatch):
    _, _, pool = env
    pool.conn.value = 'browser'
    monkeypatch.setattr(github_actions_compile, 'enabled', lambda: True)

    async def paid(_user_id):
        return True

    monkeypatch.setattr(compile_routes.billing_service, 'has_entitlement', paid)
    monkeypatch.setattr(compile_routes.github_actions_compile, 'enabled', lambda: True)
    created = []

    def capture(coro):
        created.append(coro)
        coro.close()
        return object()

    monkeypatch.setattr(compile_routes.asyncio, 'create_task', capture)
    compile_routes.COMPILE_JOBS.clear()
    compile_routes.JOB_BY_KEY.clear()
    request = CompileRequest(
        code='void setup(){} void loop(){}',
        board_fqbn='esp32:esp32:esp32',
        language='espidf',
        spiffs_files=[{'name': 'config.txt', 'content_b64': 'aGVsbG8='}],
    )
    http_request = type('Request', (), {'headers': {}})()
    response = asyncio.run(compile_routes.compile_start(request, http_request, 'paid-user'))

    assert response.job_id in compile_routes.COMPILE_JOBS
    assert created
    assert compile_routes.COMPILE_JOBS[response.job_id]['lane'] == 'github_actions'


def test_github_actions_backend_keeps_free_user_entitlement_gate(monkeypatch):
    async def unpaid(_user_id):
        return False

    monkeypatch.setattr(compile_routes.billing_service, 'has_entitlement', unpaid)
    request = CompileRequest(
        code='void setup(){} void loop(){}',
        board_fqbn='esp32:esp32:esp32',
        compile_backend='github_actions',
    )
    refusal = asyncio.run(compile_routes._esp32_compile_refusal(request, 'free-user'))
    assert refusal is not None and refusal.status_code == 402
    assert b'esp32_entitlement_required' in refusal.body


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


def test_pi_configuration_is_independent_of_esp32(env, monkeypatch):
    client, headers, _ = env
    monkeypatch.setattr(routes.raspberry_pi_compiler, 'token', 'test-only')
    monkeypatch.setattr(routes.raspberry_pi_compiler, 'repository', 'test/private-builder')
    monkeypatch.setattr(routes.raspberry_pi_compiler, 'workflow', 'raspberry-pi-browser-compile.yml')
    data = client.get('/admin/compiler-settings', headers=headers).json()
    assert data['raspberry_pi_actions_configured'] is True
    assert data['browser_available'] is False


def test_stored_actions_unconfigured_does_not_fall_back_to_local(env, monkeypatch):
    _, _, pool = env
    pool.conn.value = 'browser'

    async def paid(_user_id):
        return True

    monkeypatch.setattr(compile_routes.billing_service, 'has_entitlement', paid)
    request = CompileRequest(code='void setup(){}', board_fqbn='esp32:esp32:esp32')
    response = asyncio.run(compile_routes.compile_start(request, None, 'paid-user'))
    assert response.status_code == 503
    assert b'GitHub Actions ESP32 compilation is not configured' in response.body
    with pytest.raises(HTTPException) as error:
        asyncio.run(compile_routes.compile_for_user(request, 'paid-user'))
    assert error.value.status_code == 503


def test_sync_esp32_actions_never_calls_local_toolchain(env, monkeypatch):
    from unittest.mock import AsyncMock

    _, _, pool = env
    pool.conn.value = 'browser'
    monkeypatch.setattr(github_actions_compile, 'enabled', lambda: True)
    monkeypatch.setattr(compile_routes.billing_service, 'has_entitlement', AsyncMock(return_value=True))
    monkeypatch.setattr(compile_routes, '_resolve_compile_scope', AsyncMock(return_value=(None, None)))
    monkeypatch.setattr(compile_routes, '_admit_compile', AsyncMock(return_value=(None, False, None, None)))
    monkeypatch.setattr(compile_routes, 'record_compile', AsyncMock())
    local = AsyncMock(side_effect=AssertionError('unexpected local compile'))
    monkeypatch.setattr(compile_routes, '_run_compile', local)
    runner = AsyncMock(return_value={'success': True, 'stdout': 'remote', 'stderr': ''})
    monkeypatch.setattr(github_actions_compile, 'compile', runner)
    request = CompileRequest(code='void setup(){}', board_fqbn='esp32:esp32:esp32')
    result = asyncio.run(compile_routes.compile_for_user(request, 'paid-user'))
    assert result.success and result.stdout == 'remote'
    assert runner.await_args.args[0]['files'][0]['content'] == 'void setup(){}'
    local.assert_not_awaited()
