"""Compile authorization must identify real bearer sessions, not claim cookies."""
from unittest.mock import AsyncMock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes import compile as c
from app.auth import routes as auth
from app.core import hooks


def client(monkeypatch, entitlement=True):
    monkeypatch.setenv("JWT_SECRET", "test-only-configured-secret")
    monkeypatch.setattr(hooks, '_get_current_user_id_hook', None)
    monkeypatch.setattr(c.auth_db, 'auth_enabled', lambda: True)
    monkeypatch.setattr(auth.crypto, 'verify_token', lambda token: {'sub': 'account'} if token == 'valid' else None)
    monkeypatch.setattr(auth.store, 'find_by_id', AsyncMock(return_value={'id':'account','blocked':False}))
    monkeypatch.setattr(auth.store, 'touch_last_seen', AsyncMock())
    monkeypatch.setattr(auth.store, 'public_user', lambda row: {'id': row['id'], 'role':'admin'})
    checker = AsyncMock(return_value=entitlement)
    monkeypatch.setattr(c.billing_service, 'has_entitlement', checker)
    monkeypatch.setattr(c.compiler_settings, 'esp32_compile_location', AsyncMock(return_value='server'))
    # Refusal is exercised through the actual dependency and compiler gate,
    # without dispatching expensive firmware builds during this test.
    monkeypatch.setattr(c, '_resolve_queue_priority', AsyncMock(return_value=(100, 'free', None)))
    monkeypatch.setattr(c, '_resolve_compile_scope', AsyncMock(return_value=(None, None)))
    monkeypatch.setattr(c, '_admit_compile', AsyncMock(return_value=(None, False, None, None)))
    monkeypatch.setattr(c, '_compile_job', AsyncMock())
    c.COMPILE_JOBS.clear(); c.JOB_BY_KEY.clear()
    app = FastAPI(); app.include_router(c.router, prefix='/api/compile')
    return TestClient(app), checker


def post(test, token=None):
    return test.post('/api/compile/start', json={'code':'void setup(){} void loop(){}',
        'board_fqbn':'esp32:esp32:esp32'}, headers={'Authorization': f'Bearer {token}'} if token else {})


def test_authenticated_granted_user_reaches_compile_and_anonymous_is_rejected(monkeypatch):
    cclient, checker = client(monkeypatch)
    assert post(cclient).status_code == 402
    assert post(cclient, 'invalid').status_code == 402
    assert checker.await_count == 0
    response = post(cclient, 'valid')
    assert response.status_code == 200, response.text
    checker.assert_awaited_once_with('account')


def test_admin_role_does_not_bypass_grant(monkeypatch):
    cclient, checker = client(monkeypatch, entitlement=False)
    response = post(cclient, 'valid')
    assert response.status_code == 402
    checker.assert_awaited_once_with('account')


def test_blocked_account_cannot_use_its_grant(monkeypatch):
    cclient, checker = client(monkeypatch)
    monkeypatch.setattr(auth.store, 'find_by_id', AsyncMock(return_value={'id':'account','blocked':True}))
    assert post(cclient, 'valid').status_code == 402
    checker.assert_not_awaited()


def test_resolver_respects_late_installed_hook(monkeypatch):
    cclient, checker = client(monkeypatch)
    monkeypatch.setattr(hooks, '_get_current_user_id_hook', AsyncMock(return_value='overlay-user'))
    assert post(cclient, 'invalid').status_code == 200
    checker.assert_awaited_once_with('overlay-user')


def test_all_compile_entry_points_and_status_enforce_access(monkeypatch):
    cclient, checker = client(monkeypatch, entitlement=False)
    esp = {'code': 'void setup(){} void loop(){}', 'board_fqbn': 'esp32:esp32:esp32'}
    headers = {'Authorization': 'Bearer valid'}
    for path in ('/api/compile/', '/api/compile/start'):
        for backend in ('server', 'github_actions'):
            assert cclient.post(path, headers=headers, json={**esp, 'compile_backend': backend}).status_code == 402
        assert cclient.post(path, headers=headers, json={**esp, 'board_fqbn': 'arduino:esp32:nano_nora'}).status_code == 402
    # Async results cannot be obtained anonymously or after revocation, even
    # when another entitled caller knows the job ID.
    c.COMPILE_JOBS['job'] = {'board_fqbn': esp['board_fqbn'], 'state': 'done', 'started_at': 1,
                             'result': {'success': True, 'stdout': '', 'stderr': ''}, 'lane': 'heavy', 'requester_id': 'account'}
    assert cclient.get('/api/compile/status/job').status_code == 403
    assert cclient.get('/api/compile/status/job', headers=headers).status_code == 402
    checker.return_value = True
    assert cclient.get('/api/compile/status/job', headers=headers).status_code == 200
    # Metadata survives the normal completion rewrite.
    assert c._job_display_fields('job')['board_fqbn'] == esp['board_fqbn']
    checker.side_effect = RuntimeError('offline')
    assert cclient.get('/api/compile/status/job', headers=headers).status_code == 503
    # Non-ESP jobs remain accessible without entitlement.
    c.COMPILE_JOBS['job']['board_fqbn'] = 'arduino:avr:uno'
    assert cclient.get('/api/compile/status/job').status_code == 200


def test_mcp_fails_closed_for_all_esp32_aliases_without_blocking_uno(monkeypatch):
    import asyncio
    from app.mcp import server
    compiler = AsyncMock(return_value={'success': True})
    monkeypatch.setattr(server._arduino, 'compile', compiler)
    for fqbn in ('esp32:esp32:esp32', ' ESP32:esp32:esp32 ', 'arduino:esp32:nano_nora'):
        result = asyncio.run(server.compile_project(files=[{'name': 'a.ino', 'content': ''}], board=fqbn))
        assert result['code'] == 'esp32_entitlement_required'
    compiler.assert_not_awaited()
    assert asyncio.run(server.run_project(files=[{'name': 'a.ino', 'content': ''}], board='arduino:avr:uno'))['simulation_ready']
    compiler.assert_awaited_once()


def test_queued_job_rechecks_before_running(monkeypatch):
    import asyncio
    c.COMPILE_JOBS['queued'] = {'started_at': 1, 'board_fqbn': 'esp32:esp32:esp32'}
    monkeypatch.setattr(c.billing_service, 'has_entitlement', AsyncMock(return_value=False))
    run = AsyncMock()
    monkeypatch.setattr(c, '_run_compile', run)
    request = c.CompileRequest(code='x', board_fqbn='esp32:esp32:esp32')
    asyncio.run(c._compile_job('queued', request, [{'name': 'x.ino', 'content': 'x'}], 'account'))
    run.assert_not_awaited()
    assert c.COMPILE_JOBS['queued']['state'] == 'error'


def test_sync_compile_rechecks_access_before_delivery(monkeypatch):
    cclient, checker = client(monkeypatch)
    checker.side_effect = [True, True, False]
    run = AsyncMock(return_value=c.CompileResponse(success=True, stdout='', stderr=''))
    monkeypatch.setattr(c, '_run_compile', run)
    monkeypatch.setattr(c, 'record_compile', AsyncMock())
    response = cclient.post('/api/compile/', headers={'Authorization': 'Bearer valid'}, json={
        'code': 'void setup(){} void loop(){}', 'board_fqbn': 'esp32:esp32:esp32'})
    assert response.status_code == 402
    run.assert_awaited_once()


def test_esp32_job_artifacts_are_owner_only(monkeypatch):
    cclient, checker = client(monkeypatch)
    c.COMPILE_JOBS['owned'] = {'board_fqbn': 'esp32:esp32:esp32', 'state': 'done',
        'started_at': 1, 'requester_id': 'different-account', 'result': {'success': True, 'stdout': '', 'stderr': ''}}
    assert cclient.get('/api/compile/status/owned', headers={'Authorization': 'Bearer valid'}).status_code == 403
    checker.assert_not_awaited()
    assert c._job_display_fields('owned')['requester_id'] == 'different-account'


def test_github_job_rechecks_access_before_dispatch(monkeypatch):
    import asyncio
    c.COMPILE_JOBS['gh'] = {'state': 'pending'}
    monkeypatch.setattr(c.billing_service, 'has_entitlement', AsyncMock(return_value=False))
    dispatch = AsyncMock()
    monkeypatch.setattr(c.github_actions_compile, 'compile', dispatch)
    asyncio.run(c._github_actions_compile_job('gh', {'code': 'x', 'board_fqbn': 'esp32:esp32:esp32'}, 'account'))
    dispatch.assert_not_awaited()
    assert c.COMPILE_JOBS['gh']['state'] == 'error'


def test_bundle_disabled_even_with_entitlement_or_capability(monkeypatch):
    cclient, checker = client(monkeypatch)
    for headers in ({}, {'Authorization': 'Bearer valid'}):
        response = cclient.get('/api/compile/esp32-browser-bundle', headers=headers)
        assert response.status_code == 409
        assert response.json()['code'] == 'browser_compiler_unavailable'
        assert response.headers['cache-control'] == 'no-store'
    checker.assert_not_awaited()
