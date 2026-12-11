"""Admin execution selection and authenticated assistant capabilities."""

from types import SimpleNamespace

import pytest
from cryptography.fernet import Fernet
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.ai import routes
from app.ai.pool import KeyPool
from app.ai.store import AIStore
from app.auth import routes as auth_routes


@pytest.fixture
def execution_env(tmp_path, monkeypatch):
    monkeypatch.setenv("ADMIN_PASSWORD", "correct horse")
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setattr(routes, "_login_limiter", type(routes._login_limiter)())
    key = Fernet.generate_key()
    store = AIStore(tmp_path / "ai.db", Fernet(key))
    service = SimpleNamespace(store=store, pool=KeyPool(), routes=lambda: [])
    monkeypatch.setattr(routes, "get_service", lambda: service)
    state = {"location": "browser"}
    async def get_location(conn=None): return state["location"]
    async def set_location(value): state["location"] = value
    monkeypatch.setattr(routes.execution_settings, "get_execution_location", get_location)
    monkeypatch.setattr(routes.execution_settings, "set_execution_location", set_location)

    async def current_user(authorization):
        return {"id": "u-test", "role": "user"} if authorization == "Bearer user-token" else None

    monkeypatch.setattr(auth_routes, "current_user", current_user)
    app = FastAPI()
    app.include_router(routes.admin_router, prefix="/api/admin")
    app.include_router(routes.assistant_router, prefix="/api/assistant")
    app.dependency_overrides[routes.require_auth_enabled] = lambda: None
    return TestClient(app), store, key, tmp_path


@pytest.mark.parametrize('location', ['server', 'intermediary'])
def test_selection_is_saved_and_reported_only_to_authenticated_users(execution_env, location):
    client, _, key, tmp_path = execution_env
    assert client.get("/api/admin/config").status_code == 401
    assert client.put("/api/admin/settings", json={"execution_location": location}).status_code == 401
    assert client.get("/api/assistant/capabilities").status_code == 401
    token = client.post("/api/admin/login", json={"password": "correct horse"}).json()["token"]
    admin = {"Authorization": f"Bearer {token}"}
    user = {"Authorization": "Bearer user-token"}

    assert client.get("/api/admin/config", headers=admin).json()["settings"]["execution_location"] == "browser"
    assert client.get("/api/assistant/capabilities", headers=user).json() == {
        "vision": False, "execution_location": "browser"
    }
    updated = client.put("/api/admin/settings", headers=admin, json={"execution_location": location})
    assert updated.status_code == 200
    assert updated.json()["settings"]["execution_location"] == location
    assert "execution_location" not in AIStore(tmp_path / "ai.db", Fernet(key)).get_settings()
    assert client.get("/api/assistant/capabilities", headers=user).json() == {
        "vision": False, "execution_location": location
    }
    # Unrelated settings updates leave the selection intact.
    updated = client.put("/api/admin/settings", headers=admin, json={"rate_limit_per_minute": 9})
    assert updated.json()["settings"]["execution_location"] == location
    updated = client.put("/api/admin/settings", headers=admin, json={"execution_location": "browser"})
    assert updated.json()["settings"]["execution_location"] == "browser"
    assert client.get("/api/assistant/capabilities", headers=user).json()["execution_location"] == "browser"


@pytest.mark.parametrize("value", ["invalid", "SERVER", "", None, 1, [], {}])
def test_invalid_selection_is_rejected_without_partial_update(execution_env, value):
    client, store, _, _ = execution_env
    token = client.post("/api/admin/login", json={"password": "correct horse"}).json()["token"]
    result = client.put(
        "/api/admin/settings", headers={"Authorization": f"Bearer {token}"},
        json={"execution_location": value, "rate_limit_per_minute": 1},
    )
    assert result.status_code == 422
    assert "execution_location" not in store.get_settings()
    assert store.get_settings()["rate_limit_per_minute"] == 30


def test_legacy_sqlite_values_cannot_enable_server(execution_env):
    client, store, _, _ = execution_env
    # Historical rows remain untouched but are no longer read or written.
    store._conn.execute("INSERT INTO ai_settings (key, value) VALUES (?, ?)",
                        ("execution_location", '"server"'))
    store._conn.commit()
    assert "execution_location" not in store.get_settings()
    store.update_settings({"execution_location": "browser"})
    assert store._conn.execute("SELECT value FROM ai_settings WHERE key=?", ("execution_location",)).fetchone()[0] == '"server"'
    assert client.get("/api/assistant/capabilities", headers={"Authorization": "Bearer user-token"}).json()["execution_location"] == "browser"


def test_vision_capability_is_preserved(execution_env, monkeypatch):
    client, store, _, _ = execution_env
    service = SimpleNamespace(store=store, routes=lambda: [SimpleNamespace(vision=True)])
    monkeypatch.setattr(routes, "get_service", lambda: service)
    assert client.get(
        "/api/assistant/capabilities", headers={"Authorization": "Bearer user-token"}
    ).json() == {"vision": True, "execution_location": "browser"}
