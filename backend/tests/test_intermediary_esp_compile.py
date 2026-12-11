"""The ESP handoff must honor durable selection and reuse the normal Actions lane."""
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.api.routes import compile as routes
from app.auth import routes as auth
from app.core import hooks


PATH = '/compile/intermediary/esp/start'
HEADERS = {'Authorization': 'Bearer valid'}
BODY = {'code': 'void setup(){}', 'board_kind': 'esp32-s3',
        'board_fqbn': 'esp32:esp32:esp32s3', 'initiated_by': 'agent',
        'libraries': ['Wire'], 'project_id': 'project', 'compile_backend': 'server'}


@pytest.fixture
def api(monkeypatch):
    monkeypatch.setattr(auth.db, 'auth_enabled', lambda: True)
    monkeypatch.setattr(auth.crypto, 'jwt_secret_configured', lambda: True)
    monkeypatch.setattr(auth.crypto, 'verify_token', lambda token: {'sub': 'alice'} if token == 'valid' else None)
    monkeypatch.setattr(auth.store, 'find_by_id', AsyncMock(return_value={'id': 'alice', 'blocked': False}))
    monkeypatch.setattr(auth.store, 'touch_last_seen', AsyncMock())
    monkeypatch.setattr(auth.store, 'public_user', lambda row: {'id': row['id']})
    monkeypatch.setattr(hooks, '_get_current_user_id_hook', None)
    monkeypatch.setattr(routes.compiler_settings, 'get_compiler_location', AsyncMock(return_value='browser'))
    monkeypatch.setattr(routes.billing_service, 'has_entitlement', AsyncMock(return_value=True))
    monkeypatch.setattr(routes.github_actions_compile, 'enabled', lambda: True)
    monkeypatch.setattr(routes.github_actions_compile, 'compile', AsyncMock(return_value={
        'success': True, 'stdout': 'ok', 'stderr': '', 'binary_content': 'YWJj'}))
    routes.COMPILE_JOBS.clear()
    app = FastAPI()
    app.include_router(routes.router, prefix='/compile')
    with TestClient(app) as client:
        yield client
    routes.COMPILE_JOBS.clear()


def test_authentication_and_secure_configuration_are_required(api, monkeypatch):
    assert api.post(PATH, json=BODY).status_code == 401
    assert api.post(PATH, json=BODY, headers={'Authorization': 'Bearer invalid'}).status_code == 401
    monkeypatch.setattr(auth.store, 'find_by_id', AsyncMock(return_value={'id': 'alice', 'blocked': True}))
    assert api.post(PATH, json=BODY, headers=HEADERS).status_code == 401
    monkeypatch.setattr(auth.crypto, 'jwt_secret_configured', lambda: False)
    assert api.post(PATH, json=BODY, headers=HEADERS).status_code == 503
    routes.compiler_settings.get_compiler_location.assert_not_awaited()


def test_server_selection_and_setting_failure_never_dispatch(api, monkeypatch):
    setting = routes.compiler_settings.get_compiler_location
    setting.return_value = 'server'
    for backend in ('server', 'github_actions'):
        response = api.post(PATH, json={**BODY, 'compile_backend': backend}, headers=HEADERS)
        assert response.status_code == 409
    setting.side_effect = HTTPException(503, 'settings unavailable')
    assert api.post(PATH, json=BODY, headers=HEADERS).status_code == 503
    assert not routes.COMPILE_JOBS
    routes.github_actions_compile.compile.assert_not_awaited()


@pytest.mark.parametrize('kind,fqbn', [
    ('raspberry-pi-pico', 'esp32:esp32:esp32'),
    ('esp32', 'rp2040:rp2040:rpipico'),
    ('esp32-s3', 'esp32:esp32:esp32c3'),
    (None, 'esp32:esp32:esp32'),
    ('esp32', 'esp32'),
])
def test_rejects_non_esp_and_mismatched_boards(api, kind, fqbn):
    assert api.post(PATH, json={**BODY, 'board_kind': kind, 'board_fqbn': fqbn}, headers=HEADERS).status_code == 422
    routes.compiler_settings.get_compiler_location.assert_not_awaited()
    assert not routes.COMPILE_JOBS


@pytest.mark.parametrize('kind,fqbn', list(routes._INTERMEDIARY_ESP_FQBNS.items()))
def test_supported_boards_and_options_reach_actions(api, kind, fqbn):
    response = api.post(PATH, json={**BODY, 'board_kind': kind, 'board_fqbn': fqbn + ':FlashSize=4M'}, headers=HEADERS)
    assert response.status_code == 200, response.text
    job_id = response.json()['job_id']
    status = api.get('/compile/status/' + job_id, headers=HEADERS)
    assert status.status_code == 200
    assert status.json()['tier'] == 'github_actions'
    assert status.json()['state'] == 'done'
    assert status.json()['result']['binary_content'] == 'YWJj'
    payload, dispatched_id = routes.github_actions_compile.compile.await_args.args
    assert dispatched_id == job_id
    assert payload['compile_backend'] == 'github_actions'
    assert payload['libraries'] == ['Wire'] and payload['project_id'] == 'project'
    assert payload['files'] == [{'name': 'sketch.ino', 'content': BODY['code']}]
    assert routes.COMPILE_JOBS[job_id]['requester_id'] == 'alice'
    assert api.get('/compile/status/' + job_id).status_code == 403


def test_normal_billing_and_actions_configuration_are_preserved(api, monkeypatch):
    entitlement = routes.billing_service.has_entitlement
    entitlement.return_value = False
    response = api.post(PATH, json=BODY, headers=HEADERS)
    assert response.status_code == 402
    assert response.json()['code'] == 'esp32_entitlement_required'
    entitlement.assert_awaited_once_with('alice')
    entitlement.return_value = True
    monkeypatch.setattr(routes.github_actions_compile, 'enabled', lambda: False)
    assert api.post(PATH, json=BODY, headers=HEADERS).status_code == 503
    routes.github_actions_compile.compile.assert_not_awaited()
    assert not routes.COMPILE_JOBS


def test_exact_user_and_response_are_forwarded_to_normal_start(api, monkeypatch):
    original = routes.CompileStartResponse(job_id='ordinary-job')
    start = AsyncMock(return_value=original)
    monkeypatch.setattr(routes, 'compile_start', start)
    response = api.post(PATH, json={**BODY, 'compile_backend': 'server'}, headers=HEADERS)
    assert response.status_code == 200 and response.json() == {'job_id': 'ordinary-job'}
    args, kwargs = start.await_args
    assert args[0].compile_backend == 'github_actions'
    assert args[0].libraries == BODY['libraries']
    assert args[1].url.path == PATH
    assert kwargs == {'user_id': 'alice'}


def test_missing_route_in_old_replica_returns_404():
    old = FastAPI()
    with TestClient(old) as client:
        assert client.post(PATH, json=BODY, headers=HEADERS).status_code == 404
