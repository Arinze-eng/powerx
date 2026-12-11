from __future__ import annotations

import asyncio
import io
import json
import zipfile
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI, Header, Request
from fastapi.testclient import TestClient

from app.api.routes import compile as routes
from app.auth import routes as auth_routes
from app.services.raspberry_pi_compiler import RaspberryPiCompiler


def archive():
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('result.json', json.dumps({'success': True, 'stdout': 'ok', 'stderr': '', 'binary_content': 'YWJj'}))
    return out.getvalue()


def run_compiler(monkeypatch, *, private=True, dispatch_status=200, dispatch_body=None, attempt=1, redirect='https://artifact.blob.core.windows.net/a', size=None):
    calls = []
    data = archive()
    dispatch_body = {'workflow_run_id': 42} if dispatch_body is None else dispatch_body
    class Stream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield data
    def handler(req):
        calls.append(req)
        path = req.url.path
        if str(req.url).startswith('https://artifact.blob.core.windows.net'):
            assert 'authorization' not in req.headers
            return httpx.Response(200, stream=Stream())
        assert req.headers['authorization'] == 'Bearer secret'
        if path == '/repos/test/builder':
            return httpx.Response(200, json={'private': private})
        if path.endswith('/dispatches'):
            return httpx.Response(dispatch_status, json=dispatch_body)
        if path.endswith('/runs/42'):
            return httpx.Response(200, json={'id': 42, 'run_attempt': attempt, 'status': 'completed', 'conclusion': 'success'})
        if path.endswith('/runs/42/artifacts'):
            return httpx.Response(200, json={'total_count': 1, 'artifacts': [{'id': 7, 'name': 'raspberry-pi-compile-static', 'size_in_bytes': len(data) if size is None else size}]})
        if path.endswith('/artifacts/7/zip'):
            return httpx.Response(302, headers={'location': redirect})
        raise AssertionError(str(req.url))
    real = httpx.AsyncClient
    monkeypatch.setattr('app.services.raspberry_pi_compiler.httpx.AsyncClient', lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    compiler = RaspberryPiCompiler()
    compiler.token, compiler.repository = 'secret', 'test/builder'
    result = asyncio.run(compiler.compile_intermediary([{'name': 'main.ino', 'content': 'private'}], 'rp2040:rp2040:rpipico', 'raspberry-pi-pico', 'arduino', 'abc'))
    return result, calls


def test_safe_dispatch_uses_exact_id_and_private_repo(monkeypatch):
    result, calls = run_compiler(monkeypatch)
    assert result['success'] and result['binary_content'] == 'YWJj'
    assert calls[0].url.path == '/repos/test/builder'
    post = next(req for req in calls if req.method == 'POST')
    body = json.loads(post.content)
    assert body['return_run_details'] is True and body['inputs']['job_id'] == 'abc'
    assert all('/actions/runs?' not in str(req.url) for req in calls)


@pytest.mark.parametrize('private', [False, None, 'true'])
def test_private_check_fails_before_dispatch(monkeypatch, private):
    result, calls = run_compiler(monkeypatch, private=private)
    assert not result['success']
    assert not any(req.method == 'POST' for req in calls)


@pytest.mark.parametrize('status,body', [(204, {}), (200, {}), (200, {'workflow_run_id': True}), (500, {})])
def test_ambiguous_dispatch_is_never_retried_or_rediscovered(monkeypatch, status, body):
    result, calls = run_compiler(monkeypatch, dispatch_status=status, dispatch_body=body)
    assert not result['success']
    assert sum(req.method == 'POST' for req in calls) == 1
    assert not any('/actions/runs' in req.url.path for req in calls)


@pytest.mark.parametrize('kwargs', [{'attempt': 2}, {'redirect': 'https://evil.example/x'}, {'size': 33 * 1024 * 1024}])
def test_replay_and_unsafe_artifacts_fail_closed(monkeypatch, kwargs):
    result, calls = run_compiler(monkeypatch, **kwargs)
    assert not result['success']
    assert not any(req.url.host in ('evil.example', 'artifact.blob.core.windows.net') for req in calls)


@pytest.fixture
def api(monkeypatch):
    app = FastAPI()
    app.include_router(routes.router, prefix='/compile')
    app.dependency_overrides[auth_routes.require_auth_enabled] = lambda: None
    app.dependency_overrides[auth_routes.require_secure_jwt_secret] = lambda: None
    async def user(authorization: str | None = Header(default=None)):
        if authorization and authorization.startswith('Bearer '):
            return {'id': authorization.removeprefix('Bearer ')}
        # Existing start tests submit as alice without a header.
        return {'id': 'alice'}
    app.dependency_overrides[auth_routes.require_user] = user
    monkeypatch.setattr(auth_routes, 'require_auth_enabled', lambda: None)
    monkeypatch.setattr(auth_routes, 'require_secure_jwt_secret', lambda: None)
    async def current(auth):
        return {'id': auth.removeprefix('Bearer ')} if auth and auth.startswith('Bearer ') else None
    monkeypatch.setattr(auth_routes, 'current_user', current)
    monkeypatch.setattr(routes.raspberry_pi_compiler, 'token', 'test')
    monkeypatch.setattr(routes.raspberry_pi_compiler, 'compile_intermediary', AsyncMock(return_value={'success': True, 'stdout': '', 'stderr': '', 'binary_content': 'YWJj'}))
    monkeypatch.setattr(routes, '_resolve_compile_scope', AsyncMock(return_value=(None, 'alice')))
    monkeypatch.setattr(routes, '_admit_compile', AsyncMock(return_value=(None, True, None, None)))
    monkeypatch.setattr(routes, '_resolve_queue_priority', AsyncMock(return_value=(10, 'local', None)))
    routes.COMPILE_JOBS.clear()
    with TestClient(app) as client:
        yield client
    routes.COMPILE_JOBS.clear()


def test_endpoint_is_fresh_owned_and_never_cached(api):
    body = {'files': [{'name': 'main.ino', 'content': 'void setup(){}'}], 'board_fqbn': 'rp2040:rp2040:rpipico', 'board_kind': 'raspberry-pi-pico', 'initiated_by': 'agent'}
    first = api.post('/compile/intermediary/start', json=body)
    second = api.post('/compile/intermediary/start', json=body)
    assert first.status_code == second.status_code == 200
    a, b = first.json()['job_id'], second.json()['job_id']
    assert a != b
    assert api.get(f'/compile/status/{a}').status_code == 404
    assert api.get(f'/compile/status/{a}', headers={'Authorization': 'Bearer bob'}).status_code == 404
    status = api.get(f'/compile/status/{a}', headers={'Authorization': 'Bearer alice'})
    assert status.status_code == 200 and status.json()['state'] == 'done'
    assert status.json()['result']['binary_content'] == 'YWJj'
    assert routes.raspberry_pi_compiler.compile_intermediary.await_count == 2
    assert api.post('/compile/intermediary/start', json={**body, 'initiated_by': 'user'}).status_code == 422
    assert api.post('/compile/intermediary/start', json={**body, 'board_fqbn': 'arduino:avr:uno'}).status_code == 422


@pytest.mark.parametrize('field,value', [
    ('libraries', ['ArduinoJson@6.21.5']), ('board_options', {'clock': 'fast'}),
    ('spiffs_files', [{'name': 'a', 'content_b64': 'YQ=='}]),
    ('custom_wifi_ssids', ['home']), ('language', 'python'), ('for_hardware', True),
    ('board_fqbn', 'rp2040:rp2040:rpipicow'),
])
def test_unsupported_input_is_refused_before_dispatch(api, field, value):
    body = {'files': [{'name': 'main.ino', 'content': 'void setup(){}'}],
            'board_fqbn': 'rp2040:rp2040:rpipico', 'board_kind': 'raspberry-pi-pico', 'initiated_by': 'agent'}
    assert api.post('/compile/intermediary/start', json={**body, field: value}).status_code == 422
    assert routes.raspberry_pi_compiler.compile_intermediary.await_count == 0


def test_empty_defaults_and_project_scope(api, monkeypatch):
    body = {'files': [{'name': 'main.ino', 'content': 'void setup(){}'}],
            'board_fqbn': 'rp2040:rp2040:rpipico', 'board_kind': 'raspberry-pi-pico',
            'initiated_by': 'agent', 'libraries': [], 'board_options': {}, 'spiffs_files': [], 'custom_wifi_ssids': []}
    first = api.post('/compile/intermediary/start', json=body)
    assert first.status_code == 200
    # Wait for the accepted job, which is detached from the start response.
    async def finish():
        task = routes.COMPILE_JOBS[first.json()['job_id']].get('task')
        if task is not None:
            await task
    api.portal.call(finish)
    routes.raspberry_pi_compiler.compile_intermediary.reset_mock()
    monkeypatch.setattr(routes, '_resolve_compile_scope', AsyncMock(return_value=({'Wire'}, 'alice')))
    assert api.post('/compile/intermediary/start', json=body).status_code == 422
    assert routes.raspberry_pi_compiler.compile_intermediary.await_count == 0


def test_admission_cannot_add_an_unreproducible_library_scope(api, monkeypatch):
    monkeypatch.setattr(routes, '_admit_compile', AsyncMock(return_value=({'Wire'}, True, None, None)))
    body = {'files': [{'name': 'main.ino', 'content': 'void setup(){}'}],
            'board_fqbn': 'rp2040:rp2040:rpipico', 'board_kind': 'raspberry-pi-pico', 'initiated_by': 'agent'}
    assert api.post('/compile/intermediary/start', json=body).status_code == 422
    assert routes.raspberry_pi_compiler.compile_intermediary.await_count == 0


def test_cancel_during_private_check_prevents_dispatch(monkeypatch):
    async def scenario():
        entered = asyncio.Event()
        calls = []
        async def handler(req):
            calls.append(req)
            entered.set()
            await asyncio.Event().wait()
            return httpx.Response(200, json={'private': True})
        real = httpx.AsyncClient
        monkeypatch.setattr('app.services.raspberry_pi_compiler.httpx.AsyncClient',
                            lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
        compiler = RaspberryPiCompiler()
        compiler.token, compiler.repository = 'secret', 'test/builder'
        task = asyncio.create_task(compiler.compile_intermediary(
            [{'name': 'main.ino', 'content': 'private'}], 'rp2040:rp2040:rpipico',
            'raspberry-pi-pico', 'arduino', 'abc'))
        await entered.wait()
        task.cancel()
        result = await asyncio.gather(task, return_exceptions=True)
        assert isinstance(result[0], asyncio.CancelledError)
        assert len(calls) == 1 and calls[0].method == 'GET'
    asyncio.run(scenario())


def test_cancel_auth_scope_idempotence_and_completed_job(api):
    routes.COMPILE_JOBS['pending'] = {'intermediary_private': True, 'requester_id': 'alice',
                                      'state': 'pending', 'stage': 'queued', 'started_at': 0}
    routes.COMPILE_JOBS['ordinary'] = {'requester_id': 'alice', 'state': 'pending'}
    assert api.post('/compile/intermediary/pending/cancel', headers={'Authorization': 'Bearer bob'}).status_code == 404
    assert api.post('/compile/intermediary/ordinary/cancel', headers={'Authorization': 'Bearer alice'}).status_code == 404
    response = api.post('/compile/intermediary/pending/cancel', headers={'Authorization': 'Bearer alice'})
    assert response.json() == {'job_id': 'pending', 'state': 'cancelled', 'remote_may_continue': True}
    assert api.post('/compile/intermediary/pending/cancel', headers={'Authorization': 'Bearer alice'}).json() == response.json()
    assert api.get('/compile/status/pending', headers={'Authorization': 'Bearer alice'}).json()['state'] == 'cancelled'
    routes.COMPILE_JOBS['pending']['state'] = 'done'
    assert api.post('/compile/intermediary/pending/cancel', headers={'Authorization': 'Bearer alice'}).json()['state'] == 'done'


def test_cancelled_queue_and_running_tasks_cannot_dispatch_or_publish(monkeypatch):
    from app.services.build_queue import BuildQueue

    async def scenario():
        lane = BuildQueue('test', 1)
        monkeypatch.setattr(routes.build_queue, 'lane_for', lambda heavy: lane)
        monkeypatch.setattr(routes, '_resolve_compile_scope', AsyncMock(return_value=(None, 'alice')))
        monkeypatch.setattr(routes, '_admit_compile', AsyncMock(return_value=(None, True, None, None)))
        monkeypatch.setattr(routes, '_resolve_queue_priority', AsyncMock(return_value=(10, 'local', None)))
        monkeypatch.setattr(routes.raspberry_pi_compiler, 'token', 'test')
        compiler = AsyncMock(return_value={'success': True, 'stdout': '', 'stderr': ''})
        monkeypatch.setattr(routes.raspberry_pi_compiler, 'compile_intermediary', compiler)
        req = routes.CompileRequest(files=[{'name': 'main.ino', 'content': 'void setup(){}'}],
              board_fqbn='rp2040:rp2040:rpipico', board_kind='raspberry-pi-pico', initiated_by='agent')
        http = Request({'type': 'http', 'headers': []})
        routes.COMPILE_JOBS.clear()
        # Cancellation immediately after start, before the coroutine runs.
        started = await routes.compile_intermediary_start(req, http, {'id': 'alice'})
        job = routes.COMPILE_JOBS[started.job_id]
        task = job['task']
        await routes.compile_intermediary_cancel(started.job_id, {'id': 'alice'})
        await asyncio.gather(task, return_exceptions=True)
        assert job['state'] == 'cancelled' and compiler.await_count == 0
        assert 'task' not in job

        async with lane.slot():
            started = await routes.compile_intermediary_start(req, http, {'id': 'alice'})
            job = routes.COMPILE_JOBS[started.job_id]
            task = job['task']
            await asyncio.sleep(0)
            assert lane.waiting == 1
            result = await routes.compile_intermediary_cancel(started.job_id, {'id': 'alice'})
            assert result['state'] == 'cancelled'
            await asyncio.gather(task, return_exceptions=True)
            assert lane.waiting == 0
        await asyncio.sleep(0)
        assert compiler.await_count == 0 and lane.active == 0 and job['state'] == 'cancelled'
        assert 'task' not in job

        # Even an uncooperative compiler that suppresses cancellation cannot
        # overwrite cancelled state with a result.
        entered = asyncio.Event()
        async def suppress_cancel(*args, **kwargs):
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                return {'success': True, 'stdout': '', 'stderr': ''}
        monkeypatch.setattr(routes.raspberry_pi_compiler, 'compile_intermediary', suppress_cancel)
        started = await routes.compile_intermediary_start(req, http, {'id': 'alice'})
        job = routes.COMPILE_JOBS[started.job_id]
        task = job['task']
        await entered.wait()
        assert job['state'] == 'running'
        await routes.compile_intermediary_cancel(started.job_id, {'id': 'alice'})
        await asyncio.gather(task, return_exceptions=True)
        assert job['state'] == 'cancelled' and 'result' not in job and lane.active == 0
        routes.COMPILE_JOBS.clear()
    asyncio.run(scenario())


def test_endpoint_requires_real_account_dependency(monkeypatch):
    app = FastAPI()
    app.include_router(routes.router, prefix='/compile')
    app.dependency_overrides[auth_routes.require_auth_enabled] = lambda: None
    app.dependency_overrides[auth_routes.require_secure_jwt_secret] = lambda: None
    monkeypatch.setattr(auth_routes, 'current_user', AsyncMock(return_value=None))
    body = {'files': [{'name': 'main.ino', 'content': 'void setup(){}'}], 'board_fqbn': 'rp2040:rp2040:rpipico', 'board_kind': 'raspberry-pi-pico', 'initiated_by': 'agent'}
    with TestClient(app) as client:
        assert client.post('/compile/intermediary/start', json=body).status_code == 401
        routes.COMPILE_JOBS['private'] = {'intermediary_private': True, 'requester_id': 'alice', 'state': 'pending'}
        assert client.post('/compile/intermediary/private/cancel').status_code == 401
        routes.COMPILE_JOBS.clear()
