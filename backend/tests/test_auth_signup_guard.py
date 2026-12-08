from __future__ import annotations

import asyncio

from fastapi import Response
from fastapi import HTTPException
from starlette.requests import Request

from app.auth import routes


def request_with_cookie(value: str | None = None) -> Request:
    headers = []
    if value:
        headers.append((b"cookie", f"{routes._SIGNUP_CLAIM_COOKIE}={value}".encode()))
    return Request({"type": "http", "method": "POST", "path": "/api/auth/signup", "headers": headers})


def response_cookie(response: Response) -> str:
    set_cookie = response.headers["set-cookie"]
    return set_cookie.split(";", 1)[0].split("=", 1)[1]


async def _test_signup_claims_first_browser_and_rejects_repeat(monkeypatch):
    monkeypatch.setattr(routes, "_rate_limit", lambda *_args: None)
    monkeypatch.setattr(routes.store, "is_admin_email", lambda _email: False)

    async def no_user(_email):
        return None

    monkeypatch.setattr(routes.store, "find_by_email", no_user)

    async def create_user(*_args):
        return {"id": "user-1", "email": "one@example.com", "role": "user"}

    async def pending_code(_user_id):
        return "AAAA-BBBB-CCCC-DDDD"

    monkeypatch.setattr(routes.store, "create_user", create_user)
    monkeypatch.setattr(routes.store, "pending_recovery_code", pending_code)
    monkeypatch.setattr(routes.store, "public_user", lambda row: {**row, "recoveryCodeConfirmed": False})
    monkeypatch.setattr(routes.crypto, "sign_token", lambda *_args: "token-1")

    body = routes.SignUpBody(
        name="First User", phone="+2348000000000", email="one@example.com", password="password-1"
    )
    first_response = Response()
    result = await routes.sign_up(body, request_with_cookie(), first_response)

    assert result["token"] == "token-1"
    assert response_cookie(first_response) == "1"

    try:
        await routes.sign_up(body, request_with_cookie("1"), Response())
    except HTTPException as exc:
        assert exc.status_code == 409
        assert "sign in" in exc.detail.lower()
    else:  # pragma: no cover - makes a regression failure explicit
        raise AssertionError("a claimed browser was allowed to sign up again")


async def _test_signin_is_allowed_from_claimed_browser_and_refreshes_claim(monkeypatch):
    monkeypatch.setattr(routes, "_rate_limit", lambda *_args: None)
    row = {
        "id": "user-1",
        "email": "one@example.com",
        "role": "user",
        "password_hash": "stored",
        "blocked": False,
    }
    async def find_user(_email):
        return row

    monkeypatch.setattr(routes.store, "find_by_email", find_user)
    monkeypatch.setattr(routes.crypto, "check_password", lambda *_args: True)
    async def touch_last_seen(_user_id):
        return None

    monkeypatch.setattr(routes.store, "touch_last_seen", touch_last_seen)
    monkeypatch.setattr(routes.store, "public_user", lambda value: {**value, "recoveryCodeConfirmed": True})
    async def no_pending_code(_user_id):
        return None

    monkeypatch.setattr(routes.store, "pending_recovery_code", no_pending_code)
    monkeypatch.setattr(routes.crypto, "sign_token", lambda *_args: "token-1")

    response = Response()
    result = await routes.sign_in(
        routes.SignInBody(email="one@example.com", password="password-1"),
        request_with_cookie("1"),
        response,
    )

    assert result["token"] == "token-1"
    assert response_cookie(response) == "1"


async def _test_unclaimed_browser_can_signup_even_if_another_browser_claimed(monkeypatch):
    monkeypatch.setattr(routes, "_rate_limit", lambda *_args: None)
    monkeypatch.setattr(routes.store, "is_admin_email", lambda _email: False)

    async def no_user(_email):
        return None

    monkeypatch.setattr(routes.store, "find_by_email", no_user)
    async def create_user(*_args):
        return {"id": "user-2", "email": "two@example.com", "role": "user"}

    async def pending_code(_user_id):
        return "EEEE-FFFF-GGGG-HHHH"

    monkeypatch.setattr(routes.store, "create_user", create_user)
    monkeypatch.setattr(routes.store, "pending_recovery_code", pending_code)
    monkeypatch.setattr(routes.store, "public_user", lambda row: {**row, "recoveryCodeConfirmed": False})
    monkeypatch.setattr(routes.crypto, "sign_token", lambda *_args: "token-2")

    response = Response()
    result = await routes.sign_up(
        routes.SignUpBody(name="Second User", phone="+2348000000001", email="two@example.com", password="password-2"),
        request_with_cookie(),
        response,
    )

    assert result["user"]["email"] == "two@example.com"
    assert response_cookie(response) == "1"


def test_signup_claims_first_browser_and_rejects_repeat(monkeypatch):
    asyncio.run(_test_signup_claims_first_browser_and_rejects_repeat(monkeypatch))


def test_signin_is_allowed_from_claimed_browser_and_refreshes_claim(monkeypatch):
    asyncio.run(_test_signin_is_allowed_from_claimed_browser_and_refreshes_claim(monkeypatch))


def test_unclaimed_browser_can_signup_even_if_another_browser_claimed(monkeypatch):
    asyncio.run(_test_unclaimed_browser_can_signup_even_if_another_browser_claimed(monkeypatch))
