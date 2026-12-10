"""Administrator entitlement routes and payment idempotency without a live database."""
import asyncio
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.auth import routes as auth_routes
from app.billing import routes, service


class FakeConnection:
    def __init__(self):
        self.users = {"user": "user@example.com", "admin": "admin@example.com"}
        self.entitlements = {}
        self.audit = []
        self.payments = {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    def acquire(self):
        return self

    def transaction(self):
        return self

    async def fetchval(self, sql, *args):
        if "pg_advisory_xact_lock" in sql:
            return None
        if "SELECT 1 FROM users" in sql:
            return 1 if args[0] in self.users else None
        if "UPDATE powerx_entitlements SET active = FALSE" in sql:
            row = self.entitlements.get((args[0], args[1]))
            if row and row["active"]:
                row["active"] = False
                return 1
            return None
        raise AssertionError(sql)

    async def fetchrow(self, sql, *args):
        if "FROM flutterwave_payments WHERE transaction_id" in sql:
            return self.payments.get(args[0])
        if "FROM flutterwave_payments WHERE tx_ref" in sql:
            return next((p for p in self.payments.values() if p["tx_ref"] == args[0]), None)
        if "SELECT id FROM users" in sql:
            return next(({"id": uid} for uid, email in self.users.items() if email == args[0]), None)
        if "FROM powerx_entitlements" in sql:
            row = self.entitlements.get((args[0], args[1]))
            if "AND active" in sql and row and not row["active"]:
                return None
            return row
        raise AssertionError(sql)

    async def fetch(self, sql, *args):
        assert "FROM powerx_entitlements" in sql
        return [dict(row, entitlement=ent) for (uid, ent), row in self.entitlements.items()
                if uid == args[0] and row["active"]]

    async def execute(self, sql, *args):
        if "INSERT INTO flutterwave_payments" in sql:
            tx_id, tx_ref, user_id, email, _, _ = args
            self.payments[tx_id] = {"tx_ref": tx_ref, "user_id": user_id, "payer_email": email, "status": "credited"}
        elif "INSERT INTO powerx_entitlements" in sql:
            user, ent, source, payment_id, actor, expiry, note = args
            old = self.entitlements.get((user, ent), {})
            self.entitlements[user, ent] = {"active": True, "source": source,
                "payment_transaction_id": payment_id or old.get("payment_transaction_id"),
                "expires_at": expiry, "granted_by": actor, "note": note}
        elif "INSERT INTO powerx_entitlement_audit" in sql:
            self.audit.append(("revoke" if "'revoke'" in sql else "grant", args))
        else:
            raise AssertionError(sql)


@pytest.fixture
def billing(monkeypatch):
    conn = FakeConnection()
    async def pool(): return conn
    async def ensure(): pass
    async def current_user(authorization):
        if authorization == "Bearer admin":
            return {"id": "admin", "role": "admin"}
        if authorization == "Bearer user":
            return {"id": "user", "role": "user"}
        return None
    monkeypatch.setattr(service.db, "get_pool", pool)
    monkeypatch.setattr(service, "ensure_schema", ensure)
    monkeypatch.setattr(auth_routes, "current_user", current_user)
    app = FastAPI()
    app.include_router(routes.router, prefix="/api")
    app.dependency_overrides[auth_routes.require_auth_enabled] = lambda: None
    with TestClient(app) as client:
        yield client, conn


def test_legacy_admin_route_renews_expired_grant_and_revoke_is_idempotent(billing):
    client, db = billing
    path = "/api/admin/entitlements/users/user/esp32"
    headers = {"Authorization": "Bearer admin"}
    assert client.post(path, json={}).status_code == 401
    assert client.post(path, json={}, headers={"Authorization": "Bearer user"}).status_code == 403
    assert client.post(path.replace("/user/", "/missing/"), json={}, headers=headers).status_code == 404
    first = client.post(path, json={"note": "  test  "}, headers=headers)
    assert first.status_code == 200
    assert first.json()["esp32CompileAccess"] is True
    assert datetime.fromisoformat(first.json()["esp32CompileExpiresAt"]) > datetime.now(timezone.utc)
    assert db.audit[0][1][3] == "admin"
    assert client.post(path, json={}, headers=headers).json() == first.json()
    assert len(db.audit) == 1
    row = db.entitlements["user", service.ESP32_ENTITLEMENT]
    row["expires_at"] = datetime.now(timezone.utc) - timedelta(days=1)
    renewed = client.post(path, json={}, headers=headers)
    assert renewed.status_code == 200 and renewed.json()["esp32CompileAccess"] is True
    assert datetime.fromisoformat(renewed.json()["esp32CompileExpiresAt"]) > datetime.now(timezone.utc) + timedelta(days=29)
    assert len(db.audit) == 2
    for _ in range(2):
        revoke = client.delete(path, headers=headers)
        assert revoke.status_code == 200
        assert revoke.json() == {"esp32CompileAccess": False, "esp32CompileExpiresAt": None}
    assert [item[0] for item in db.audit] == ["grant", "grant", "revoke"]
    assert client.post(path, json={}, headers=headers).json()["esp32CompileAccess"] is True
    assert len(db.audit) == 4


def test_paid_webhook_retries_and_admin_grants_do_not_extend_active_access(billing, monkeypatch):
    client, db = billing
    monkeypatch.setenv("FLW_SECRET_HASH", "secret")
    async def verify(tx_id):
        return {"id": tx_id, "tx_ref": "ref-" + tx_id, "status": "successful", "currency": "NGN",
                "amount": 15000, "customer": {"email": "user@example.com"}}
    monkeypatch.setattr(service, "verify_flutterwave", verify)
    event = {"event": "charge.completed", "data": {"id": "tx1"}}
    assert client.post("/api/payments/flutterwave/webhook", json=event).status_code == 401
    for _ in range(2):
        assert client.post("/api/payments/flutterwave/webhook", json=event, headers={"verif-hash": "secret"}).json() == {"ok": True}
    row = db.entitlements["user", service.ESP32_ENTITLEMENT]
    expiry = row["expires_at"]
    assert len(db.audit) == 2
    admin = {"Authorization": "Bearer admin"}
    assert client.post("/api/admin/entitlements/users/user/esp32", json={}, headers=admin).status_code == 200
    assert db.entitlements["user", service.ESP32_ENTITLEMENT]["expires_at"] == expiry
    assert len(db.audit) == 2
    event["data"]["id"] = "tx2"
    assert client.post("/api/payments/flutterwave/webhook", json=event, headers={"verif-hash": "secret"}).status_code == 200
    assert db.entitlements["user", service.ESP32_ENTITLEMENT]["expires_at"] == expiry + service.ESP32_ACCESS_DURATION
    assert len(db.audit) == 4
    # Even at the lower-level grant helper, the same non-null payment id is a no-op.
    async def retry():
        return await service._grant_entitlement_conn(db, "user", source="payment", payment_transaction_id="tx2:esp32_compile")
    assert asyncio.run(retry()) is False
    assert len(db.audit) == 4
    db.entitlements["user", service.ESP32_ENTITLEMENT]["expires_at"] = datetime.now(timezone.utc) - timedelta(days=1)
    assert asyncio.run(retry()) is False
    assert len(db.audit) == 4
    assert client.post("/api/admin/entitlements/users/user/esp32_compile", json={}, headers=admin).json()["entitlements"][service.ESP32_ENTITLEMENT]["active"] is True
    assert len(db.audit) == 5


@pytest.mark.parametrize("method,path", [("post", "esp32"), ("delete", "esp32"), ("post", "esp32_compile"), ("delete", "esp32_compile")])
def test_admin_routes_report_errors(billing, monkeypatch, method, path):
    client, db = billing
    headers = {"Authorization": "Bearer admin"}
    url = f"/api/admin/entitlements/users/missing/{path}"
    request = getattr(client, method)
    kwargs = {"json": {}} if method == "post" else {}
    assert request(url, headers=headers, **kwargs).status_code == 404
    assert request(url.replace(path, "unknown"), headers=headers, **kwargs).status_code == 404
    async def unavailable(): raise RuntimeError("database unavailable")
    monkeypatch.setattr(service, "ensure_schema", unavailable)
    response = request(url.replace("missing", "user"), headers=headers, **kwargs)
    assert response.status_code == 503
    assert response.json()["detail"] == "Entitlements are not available."


def test_route_read_failures_are_reported(billing, monkeypatch):
    client, _ = billing
    headers = {"Authorization": "Bearer admin"}
    async def unavailable(*args): raise RuntimeError("database unavailable")
    monkeypatch.setattr(service, "entitlement_status", unavailable)
    assert client.post("/api/admin/entitlements/users/user/esp32", json={}, headers=headers).status_code == 503
    monkeypatch.setattr(service, "entitlements_for", unavailable)
    for method in ("post", "delete"):
        kwargs = {"json": {}} if method == "post" else {}
        assert getattr(client, method)("/api/admin/entitlements/users/user/esp32_compile", headers=headers, **kwargs).status_code == 503


def test_admin_self_grant_unlocks_compile_until_revoked(billing, monkeypatch):
    """Exercise admin-panel grant and the real compile identity dependency together."""
    from unittest.mock import AsyncMock
    from app.api.routes import compile as compile_routes
    from app.core import hooks

    client, db = billing
    monkeypatch.setattr(hooks, '_get_current_user_id_hook', None)
    monkeypatch.setattr(compile_routes.auth_db, 'auth_enabled', lambda: True)
    async def has_access(user_id):
        row = db.entitlements.get((user_id, service.ESP32_ENTITLEMENT))
        return bool(row and row['active'] and row['expires_at'] > datetime.now(timezone.utc))
    monkeypatch.setattr(service, 'has_entitlement', has_access)
    monkeypatch.setattr(compile_routes.compiler_settings, 'esp32_compile_location', AsyncMock(return_value='server'))
    monkeypatch.setattr(compile_routes, '_resolve_queue_priority', AsyncMock(return_value=(100, 'free', None)))
    monkeypatch.setattr(compile_routes, '_resolve_compile_scope', AsyncMock(return_value=(None, None)))
    monkeypatch.setattr(compile_routes, '_admit_compile', AsyncMock(return_value=(None, False, None, None)))
    monkeypatch.setattr(compile_routes, '_compile_job', AsyncMock())
    compile_routes.COMPILE_JOBS.clear(); compile_routes.JOB_BY_KEY.clear()
    client.app.include_router(compile_routes.router, prefix='/api/compile')
    headers = {'Authorization': 'Bearer admin'}
    compile_body = {'code': 'void setup(){} void loop(){}', 'board_fqbn': 'esp32:esp32:esp32'}
    grant_url = '/api/admin/entitlements/users/admin/esp32_compile'
    assert client.post('/api/compile/start', headers=headers, json=compile_body).status_code == 402
    grant = client.post(grant_url, headers=headers, json={})
    assert grant.status_code == 200 and grant.json()['entitlements']['esp32_compile']['active']
    assert client.post('/api/compile/start', headers=headers, json=compile_body).status_code == 200
    assert client.delete(grant_url, headers=headers).status_code == 200
    assert client.post('/api/compile/start', headers=headers, json=compile_body).status_code == 402
