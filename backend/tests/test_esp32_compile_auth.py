"""Compile authorization must identify real bearer sessions, not claim cookies."""
from unittest.mock import AsyncMock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes import compile as c
from app.auth import routes as auth
from app.core import hooks


def client(monkeypatch, entitlement=True):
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
