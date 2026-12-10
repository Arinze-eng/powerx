"""Regression coverage for the public JWT development-key escalation."""
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.announcements import routes as announcements
from app.api.routes import compile as compile_routes
from app.auth import crypto, routes as auth, store
from app.billing import routes as billing, service
from app.core import hooks


@pytest.fixture
def guarded_client(monkeypatch):
    monkeypatch.setenv('AUTH_DATABASE_URL', 'postgres://configured')
    monkeypatch.setattr(hooks, '_get_current_user_id_hook', None)
    monkeypatch.setattr(store, 'find_by_id', AsyncMock(return_value={'id': 'admin', 'blocked': False, 'role': 'admin'}))
    monkeypatch.setattr(store, 'touch_last_seen', AsyncMock())
    monkeypatch.setattr(store, 'public_user', lambda user: user)
    actions = {}
    for name in ('set_all_esp32_access', 'grant_esp32_access', 'revoke_esp32_access',
                 'grant_entitlement', 'revoke_entitlement'):
        actions[name] = AsyncMock(return_value=1)
        monkeypatch.setattr(service, name, actions[name])
    monkeypatch.setattr(service, 'entitlement_status', AsyncMock(return_value={'active': True, 'expiresAt': None}))
    monkeypatch.setattr(service, 'entitlements_for', AsyncMock(return_value={}))
    monkeypatch.setattr(service, 'has_entitlement', AsyncMock(return_value=True))
    monkeypatch.setattr(announcements, 'ensure_schema', AsyncMock())
    monkeypatch.setattr(announcements.db, 'fetch_one', AsyncMock(return_value={'id': 1, 'title': 't', 'body': 'b', 'created_at': None, 'announcement_id': 1}))
    monkeypatch.setattr(announcements, 'public_post', lambda row: {'id': row['id']})
    monkeypatch.setattr(compile_routes.compiler_settings, 'esp32_compile_location', AsyncMock(return_value='server'))
    monkeypatch.setattr(compile_routes, '_resolve_queue_priority', AsyncMock(return_value=(100, 'free', None)))
    monkeypatch.setattr(compile_routes, '_resolve_compile_scope', AsyncMock(return_value=(None, None)))
    monkeypatch.setattr(compile_routes, '_admit_compile', AsyncMock(return_value=(None, False, None, None)))
    monkeypatch.setattr(compile_routes, '_compile_job', AsyncMock())
    compile_routes.COMPILE_JOBS.clear(); compile_routes.JOB_BY_KEY.clear()
    app = FastAPI()
    app.include_router(billing.router, prefix='/api')
    app.include_router(announcements.router, prefix='/api/announcements')
    app.include_router(compile_routes.router, prefix='/api/compile')
    with TestClient(app) as client:
        yield client, actions


def _mutations(client, headers):
    for method, path, body in [
        ('POST', '/api/admin/entitlements/esp32/all', None),
        ('DELETE', '/api/admin/entitlements/esp32/all', None),
        ('POST', '/api/admin/entitlements/users/user/esp32', {}),
        ('DELETE', '/api/admin/entitlements/users/user/esp32', None),
        ('POST', '/api/admin/entitlements/users/user/esp32_compile', {}),
        ('DELETE', '/api/admin/entitlements/users/user/esp32_compile', None),
        ('POST', '/api/announcements', {'title': 't', 'body': 'b'}),
        ('DELETE', '/api/announcements/1', None),
    ]:
        yield method, path, client.request(method, path, headers=headers, json=body)


@pytest.mark.parametrize('secret', [None, '', '   ', 'dev-only-insecure-secret'])
def test_missing_or_public_secret_blocks_all_protected_mutations_and_compile(monkeypatch, guarded_client, secret):
    client, actions = guarded_client
    if secret is None:
        monkeypatch.delenv('JWT_SECRET', raising=False)
    else:
        monkeypatch.setenv('JWT_SECRET', secret)
    # A real attacker can make a valid token when unset or set to the public key.
    monkeypatch.setenv('JWT_SECRET', 'dev-only-insecure-secret')
    token = crypto.sign_token('admin', 'admin@example.test', 'admin')
    if secret is None:
        monkeypatch.delenv('JWT_SECRET')
    else:
        monkeypatch.setenv('JWT_SECRET', secret)
    headers = {'Authorization': 'Bearer ' + token}
    for method, path, response in _mutations(client, headers):
        assert response.status_code == 503, (method, path, response.text)
    for path in ('/api/compile/', '/api/compile/start'):
        for board in ('esp32:esp32:esp32', 'arduino:esp32:nano_nora'):
            response = client.post(path, headers=headers, json={'code': 'x', 'board_fqbn': board})
            assert response.status_code == 503, response.text
    for action in actions.values(): action.assert_not_awaited()
    service.has_entitlement.assert_not_awaited()
    announcements.db.fetch_one.assert_not_awaited()
    # Unrelated generic capability and non-ESP compilation remain available.
    monkeypatch.setattr(auth, 'current_user', AsyncMock(return_value={'id': 'admin', 'role': 'admin'}))
    assert client.post('/api/admin/entitlements/users/user/server_task', headers=headers, json={}).status_code == 200
    response = client.post('/api/compile/start', headers=headers, json={'code': 'x', 'board_fqbn': 'arduino:avr:uno'})
    assert response.status_code == 200, response.text


def test_configured_secret_restores_authorized_paths_and_rejects_old_fallback(monkeypatch, guarded_client):
    client, _ = guarded_client
    monkeypatch.setenv('JWT_SECRET', 'dev-only-insecure-secret')
    forged = crypto.sign_token('admin', 'x@example.test', 'admin')
    monkeypatch.setenv('JWT_SECRET', 'test-configured-secret')
    token = crypto.sign_token('admin', 'x@example.test', 'admin')
    headers = {'Authorization': 'Bearer ' + token}
    for method, path, response in _mutations(client, headers):
        assert response.status_code == (201 if path == '/api/announcements' else 204 if path == '/api/announcements/1' else 200), (method, path, response.text)
    assert client.post('/api/announcements', headers={'Authorization': 'Bearer ' + forged}, json={'title':'t', 'body':'b'}).status_code == 401
    response = client.post('/api/compile/start', headers=headers, json={'code':'x', 'board_fqbn':'esp32:esp32:esp32'})
    assert response.status_code == 200, response.text


def test_non_jwt_overlay_can_compile_but_cannot_launder_fallback_jwt(monkeypatch, guarded_client):
    client, _ = guarded_client
    monkeypatch.delenv('JWT_SECRET', raising=False)
    monkeypatch.setattr(hooks, '_get_current_user_id_hook', AsyncMock(return_value='overlay-user'))
    body = {'code': 'x', 'board_fqbn': 'esp32:esp32:esp32'}
    assert client.post('/api/compile/start', json=body, headers={'Authorization':'Bearer opaque-token'}).status_code == 200
    forged = crypto.sign_token('admin', 'x@example.test', 'admin')
    assert client.post('/api/compile/start', json=body, headers={'Authorization':'Bearer ' + forged}).status_code == 503
    assert client.post('/api/compile/start', json=body, cookies={'session': forged}).status_code == 503


def test_esp32_payment_requery_fails_closed_but_credit_packs_do_not(monkeypatch, guarded_client):
    client, _ = guarded_client
    monkeypatch.delenv('JWT_SECRET', raising=False)
    token = crypto.sign_token('admin', 'x@example.test', 'admin')
    verify = AsyncMock(return_value={'amount': service.ESP32_COMPILE_PRICE_NGN})
    apply = AsyncMock(return_value={'status': 'credited'})
    monkeypatch.setattr(service, 'verify_flutterwave', verify)
    monkeypatch.setattr(service, 'credit_verified_transaction', apply)
    headers = {'Authorization': 'Bearer ' + token}
    assert client.post('/api/payments/flutterwave/requery', headers=headers, json={'transactionId': '1'}).status_code == 503
    apply.assert_not_awaited()
    verify.return_value = {'amount': 42}
    assert client.post('/api/payments/flutterwave/requery', headers=headers, json={'transactionId': '1'}).status_code == 200
    apply.assert_awaited_once()
    monkeypatch.setenv('JWT_SECRET', 'test-configured-secret')
    token = crypto.sign_token('admin', 'x@example.test', 'admin')
    verify.return_value = {'amount': service.ESP32_COMPILE_PRICE_NGN}
    assert client.post('/api/payments/flutterwave/requery', headers={'Authorization':'Bearer '+token}, json={'transactionId': '2'}).status_code == 200


def test_secret_loss_closes_existing_jobs_and_status(monkeypatch, guarded_client):
    import asyncio
    client, _ = guarded_client
    monkeypatch.setenv('JWT_SECRET', 'test-configured-secret')
    token = crypto.sign_token('admin', 'x@example.test', 'admin')
    headers = {'Authorization': 'Bearer ' + token}
    compile_routes.COMPILE_JOBS['old'] = {'board_fqbn': 'esp32:esp32:esp32', 'state': 'done',
        'started_at': 1, 'requester_id': 'admin', 'result': {'success': True, 'stdout': '', 'stderr': ''}}
    assert client.get('/api/compile/status/old', headers=headers).status_code == 200
    monkeypatch.delenv('JWT_SECRET')
    assert client.get('/api/compile/status/old', headers=headers).status_code == 503
    job = {'state': 'pending'}
    compile_routes.COMPILE_JOBS['queued-gh'] = job
    dispatch = AsyncMock()
    monkeypatch.setattr(compile_routes.github_actions_compile, 'compile', dispatch)
    asyncio.run(compile_routes._github_actions_compile_job(
        'queued-gh', {'code': 'x', 'board_fqbn': 'esp32:esp32:esp32'}, 'admin'))
    assert job['state'] == 'error'
    dispatch.assert_not_awaited()
