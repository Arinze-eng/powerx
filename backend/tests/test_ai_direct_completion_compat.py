"""Old-tab direct completion must respect the durable execution location."""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.ai import routes
from app.auth import routes as auth_routes


REAL_GET_LOCATION = routes.execution_settings.get_execution_location

BODY = {"mode": "suggest", "messages": [{"role": "user", "content": "hello"}]}


def test_direct_completion_unit_rejects_before_body_or_service(monkeypatch):
    location = AsyncMock(return_value="intermediary")
    service = MagicMock()
    charge = AsyncMock()
    monkeypatch.setattr(routes.execution_settings, "get_execution_location", location)
    monkeypatch.setattr(routes, "get_service", service)
    monkeypatch.setattr(routes.billing_service, "charge_ai_call", charge)
    # No request object is needed: the mode guard precedes body and model access.
    with pytest.raises(HTTPException) as rejected:
        asyncio.run(routes.assistant_complete(None, {"id": "owner"}))
    assert rejected.value.status_code == 409
    assert "reload" in rejected.value.detail.lower()
    location.assert_awaited_once()
    service.assert_not_called()
    charge.assert_not_awaited()


@pytest.fixture
def environment(monkeypatch):
    monkeypatch.setenv("ADMIN_PASSWORD", "correct horse")
    monkeypatch.setattr(routes, "_login_limiter", type(routes._login_limiter)())
    monkeypatch.setattr(routes, "_assistant_limiter", type(routes._assistant_limiter)())
    state = {"location": "browser"}

    async def read_location():
        return state["location"]

    async def current_user(authorization):
        return {"id": "owner"} if authorization == "Bearer user-token" else None

    monkeypatch.setattr(routes.execution_settings, "get_execution_location", read_location)
    monkeypatch.setattr(auth_routes, "current_user", current_user)
    service = MagicMock()
    service.store.get_settings.return_value = {"rate_limit_per_minute": 0}
    service.complete = AsyncMock(return_value={"choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]})
    monkeypatch.setattr(routes, "get_service", lambda: service)
    charge = AsyncMock(return_value=("ref", 1))
    monkeypatch.setattr(routes.billing_service, "charge_ai_call", charge)
    monkeypatch.setattr(routes.billing_service, "refund_ai_call", AsyncMock())
    app = FastAPI()
    app.include_router(routes.assistant_router, prefix="/api/assistant")
    app.include_router(routes.admin_router, prefix="/api/admin")
    app.dependency_overrides[auth_routes.require_auth_enabled] = lambda: None
    return TestClient(app), state, service, charge


def test_switch_blocks_old_tab_and_normal_modes_continue(environment):
    client, state, service, charge = environment
    headers = {"Authorization": "Bearer user-token"}
    # This is a preexisting Browser conversation. No capability refetch occurs.
    for location, expected in (("browser", 200), ("intermediary", 409), ("server", 200), ("browser", 200)):
        state["location"] = location
        before_charge = charge.await_count
        before_provider = service.complete.await_count
        response = client.post("/api/assistant/complete", json=BODY, headers=headers)
        assert response.status_code == expected, response.text
        if expected == 409:
            assert "reload" in response.json()["detail"].lower()
            assert charge.await_count == before_charge
            assert service.complete.await_count == before_provider
        else:
            assert response.json()["message"]["content"] == "ok"
            assert charge.await_count == before_charge + 1
            assert service.complete.await_count == before_provider + 1
    assert charge.await_args_list[0].args == ("owner",)


def test_authentication_still_precedes_mode_guard(environment):
    client, state, service, charge = environment
    state["location"] = "intermediary"
    for headers in ({}, {"Authorization": "Bearer invalid"}):
        assert client.post("/api/assistant/complete", json=BODY, headers=headers).status_code == 401
    charge.assert_not_awaited()
    service.complete.assert_not_awaited()


def test_settings_database_failure_never_falls_back(environment, monkeypatch):
    client, _, service, charge = environment
    # Exercise the real getter's exception translation rather than a fake 503.
    async def unavailable():
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(routes.execution_settings, "get_execution_location", REAL_GET_LOCATION)
    monkeypatch.setattr(routes.execution_settings, "ensure_schema", unavailable)
    response = client.post("/api/assistant/complete", json=BODY, headers={"Authorization": "Bearer user-token"})
    assert response.status_code == 503
    assert "database" in response.json()["detail"].lower()
    charge.assert_not_awaited()
    service.check_routes.assert_not_called()
    service.complete.assert_not_awaited()


def test_admin_model_test_remains_separate_and_admin_protected(environment, monkeypatch):
    client, state, service, charge = environment
    state["location"] = "intermediary"
    route = SimpleNamespace(key=SimpleNamespace(endpoint_name="test"), model_id="model", reasoning=False)
    service.store.effective_models.return_value = [object()]
    service.routes.return_value = [route]
    provider = AsyncMock(return_value={"choices": [{"message": {"content": "ok"}}]})
    monkeypatch.setattr(routes.client_mod, "chat_completion", provider)
    assert client.post("/api/admin/test").status_code == 401
    login = client.post("/api/admin/login", json={"password": "correct horse"})
    assert login.status_code == 200
    response = client.post("/api/admin/test", headers={"Authorization": "Bearer " + login.json()["token"]})
    assert response.status_code == 200, response.text
    assert response.json()["ok"] is True
    provider.assert_awaited_once()
    charge.assert_not_awaited()
    service.complete.assert_not_awaited()


def test_direct_route_reads_real_postgres_on_each_request(monkeypatch):
    import os
    import uuid
    import httpx

    url = os.environ.get("TEST_AI_JOBS_DATABASE_URL")
    if not url:
        pytest.skip("TEST_AI_JOBS_DATABASE_URL is not configured")
    asyncpg = pytest.importorskip("asyncpg")

    async def exercise():
        schema = "direct_compat_" + uuid.uuid4().hex
        admin = await asyncpg.connect(url)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = None
        try:
            pool = await asyncpg.create_pool(url, min_size=1, max_size=2, server_settings={"search_path": schema})

            async def get_pool():
                return pool

            monkeypatch.setattr(routes.execution_settings.db, "get_pool", get_pool)
            monkeypatch.setattr(routes.execution_settings, "_schema_ready", False)
            monkeypatch.setattr(routes.execution_settings, "_schema_lock", asyncio.Lock())
            monkeypatch.setattr(routes, "_assistant_limiter", type(routes._assistant_limiter)())
            service = MagicMock()
            service.store.get_settings.return_value = {"rate_limit_per_minute": 0}
            service.complete = AsyncMock(return_value={"choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]})
            charge = AsyncMock(return_value=("ref", 1))
            monkeypatch.setattr(routes, "get_service", lambda: service)
            monkeypatch.setattr(routes.billing_service, "charge_ai_call", charge)
            app = FastAPI()
            app.include_router(routes.assistant_router, prefix="/assistant")
            app.dependency_overrides[auth_routes.require_auth_enabled] = lambda: None
            app.dependency_overrides[auth_routes.require_user] = lambda: {"id": "owner"}
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                # The absent row is Browser, not an error or an Intermediary fallback.
                assert (await client.post("/assistant/complete", json=BODY)).status_code == 200
                await routes.execution_settings.set_execution_location("intermediary")
                blocked = await client.post("/assistant/complete", json=BODY)
                assert blocked.status_code == 409
                assert "reload" in blocked.json()["detail"].lower()
                assert charge.await_count == service.complete.await_count == 1
                await routes.execution_settings.set_execution_location("server")
                assert (await client.post("/assistant/complete", json=BODY)).status_code == 200
                assert charge.await_count == service.complete.await_count == 2

                async def unavailable():
                    raise RuntimeError("database unavailable")

                monkeypatch.setattr(routes.execution_settings.db, "get_pool", unavailable)
                assert (await client.post("/assistant/complete", json=BODY)).status_code == 503
                assert charge.await_count == service.complete.await_count == 2
        finally:
            if pool:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()

    asyncio.run(exercise())
