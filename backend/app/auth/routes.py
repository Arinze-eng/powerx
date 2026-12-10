"""HTTP routes: /api/auth (sign up, sign in, recovery) and admin user control.

Everything returns 503 while auth is unconfigured, so an unset
``AUTH_DATABASE_URL`` leaves the editor exactly as public and anonymous as it
was before.

Passwords are never the only way in: each account carries a 16-character
recovery code that the user must copy and type back once after sign-up, and an
administrator can reveal that code later — every reveal is written to
``recovery_reveals`` so the trail shows who looked and when.
"""

from __future__ import annotations

import os
import re
from datetime import datetime, timezone
from typing import Any, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel, Field, field_validator

from app.ai.ratelimit import SlidingWindowLimiter, client_ip
from app.auth import crypto, db, store
from app.billing import service as billing_service

router = APIRouter()

# Sign-up and credential checks are the expensive paths (scrypt ~60 ms each) and
# the ones a bot would hammer. Per-IP, generous enough for real typing.
_auth_limiter = SlidingWindowLimiter()
_AUTH_LIMIT = 12
_AUTH_WINDOW_S = 60.0
_SIGNUP_CLAIM_COOKIE = "powerx.account.claimed"
_SIGNUP_CLAIM_MAX_AGE = 60 * 60 * 24 * 365 * 5

_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def require_auth_enabled() -> None:
    if not db.auth_enabled():
        raise HTTPException(
            status_code=503,
            detail="Accounts are not configured on this server (AUTH_DATABASE_URL is unset).",
        )


def require_secure_jwt_secret() -> None:
    """Fail closed for operations that must not trust the development key."""
    if not crypto.jwt_secret_configured():
        raise HTTPException(status_code=503, detail="Secure authentication is not configured.")


def require_secure_jwt_for_esp32(entitlement: str) -> None:
    if entitlement == billing_service.ESP32_ENTITLEMENT:
        require_secure_jwt_secret()


def _rate_limit(request: Request, bucket: str) -> None:
    wait = _auth_limiter.check(f"{bucket}:{client_ip(request)}", _AUTH_LIMIT, _AUTH_WINDOW_S)
    if wait is not None:
        raise HTTPException(
            status_code=429,
            detail="Too many attempts. Wait a moment and try again.",
            headers={"Retry-After": str(int(wait) + 1)},
        )


def _bearer(authorization: str | None) -> str:
    if authorization and authorization.lower().startswith("bearer "):
        return authorization[7:].strip()
    return ""


async def current_user(authorization: str | None) -> dict[str, Any] | None:
    """Resolve the caller from the token and stamp last_seen. Blocked or deleted
    accounts stop authenticating immediately, even on a valid unexpired token."""
    claims = crypto.verify_token(_bearer(authorization))
    if not claims or not claims.get("sub"):
        return None
    row = await store.find_by_id(str(claims["sub"]))
    if not row or row["blocked"]:
        return None
    await store.touch_last_seen(row["id"])
    row["last_seen"] = datetime.now(timezone.utc)
    return store.public_user(row)


async def require_user(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = await current_user(authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Sign in to continue")
    return user


async def require_admin(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = await require_user(authorization)
    if user["role"] != "admin":
        raise HTTPException(status_code=403, detail="Admin access required")
    return user


# ── bodies ─────────────────────────────────────────────────────────────────


class SignUpBody(BaseModel):
    name: str = Field(min_length=2, max_length=80)
    phone: str = Field(min_length=7, max_length=20)
    email: str = Field(max_length=200)
    password: str = Field(min_length=8, max_length=200)

    @field_validator("name", "phone")
    @classmethod
    def _trim(cls, v: str) -> str:
        return v.strip()

    @field_validator("email")
    @classmethod
    def _email(cls, v: str) -> str:
        email = v.strip().lower()
        if not _EMAIL_RE.match(email):
            raise ValueError("Enter a valid email address")
        return email


class SignInBody(BaseModel):
    email: str = Field(max_length=200)
    password: str = Field(min_length=1, max_length=200)

    @field_validator("email")
    @classmethod
    def _email(cls, v: str) -> str:
        return v.strip().lower()


class ConfirmBody(BaseModel):
    code: str = Field(min_length=1, max_length=64)


class RecoverBody(BaseModel):
    email: str = Field(max_length=200)
    code: str = Field(min_length=1, max_length=64)
    new_password: str = Field(min_length=8, max_length=200, alias="newPassword")

    @field_validator("email")
    @classmethod
    def _email(cls, v: str) -> str:
        return v.strip().lower()

    model_config = {"populate_by_name": True}


class ChangePasswordBody(BaseModel):
    current_password: str = Field(min_length=1, max_length=200, alias="currentPassword")
    new_password: str = Field(min_length=8, max_length=200, alias="newPassword")

    model_config = {"populate_by_name": True}


class BlockBody(BaseModel):
    blocked: bool


# ── public ─────────────────────────────────────────────────────────────────


@router.get("/status")
async def auth_status() -> dict[str, Any]:
    """Tells the frontend whether to show sign-in at all. Never requires a token."""
    return {
        "enabled": db.auth_enabled(),
        "admin_email": store.admin_email() if db.auth_enabled() else None,
    }


@router.post("/signup", dependencies=[Depends(require_auth_enabled)])
async def sign_up(body: SignUpBody, request: Request, response: Response) -> dict[str, Any]:
    _rate_limit(request, "signup")
    if request.cookies.get(_SIGNUP_CLAIM_COOKIE):
        raise HTTPException(status_code=409, detail="This browser already has an account. Sign in instead.")
    # The admin address is public in the client bundle. If sign-up could claim
    # it, the first visitor to try would own the admin panel.
    if store.is_admin_email(body.email):
        raise HTTPException(status_code=400, detail="That address is reserved. Sign in instead.")

    if await store.find_by_email(body.email):
        raise HTTPException(status_code=409, detail="An account with that email already exists")

    row = await store.create_user(body.name, body.phone, body.email, body.password)
    user = store.public_user(row)
    # Every new account starts on the recovery screen: shown once, must be typed
    # back before anything else is reachable.
    code = await store.pending_recovery_code(user["id"])
    _mark_browser_claimed(request, response)
    return {"token": crypto.sign_token(user["id"], user["email"], user["role"]), "user": user, "recoveryCode": code}


@router.post("/signin", dependencies=[Depends(require_auth_enabled)])
async def sign_in(body: SignInBody, request: Request, response: Response) -> dict[str, Any]:
    _rate_limit(request, "signin")
    invalid = HTTPException(status_code=401, detail="Incorrect email or password")
    row = await store.find_by_email(body.email)
    # Same message either way: never reveal whether an address is registered.
    if not row or not crypto.check_password(body.password, row["password_hash"]):
        raise invalid
    if row["blocked"]:
        raise HTTPException(status_code=403, detail="This account has been blocked. Contact the administrator.")

    await store.touch_last_seen(row["id"])
    row["last_seen"] = datetime.now(timezone.utc)
    user = store.public_user(row)
    code = await store.pending_recovery_code(row["id"])
    _mark_browser_claimed(request, response)
    return {"token": crypto.sign_token(user["id"], user["email"], user["role"]), "user": user, "recoveryCode": code}


def _mark_browser_claimed(request: Request, response: Response) -> None:
    """Remember an account-bearing browser without storing identifying data."""
    response.set_cookie(
        _SIGNUP_CLAIM_COOKIE,
        "1",
        max_age=_SIGNUP_CLAIM_MAX_AGE,
        httponly=True,
        secure=request.url.scheme == "https",
        samesite="lax",
        path="/",
    )


@router.get("/me", dependencies=[Depends(require_auth_enabled)])
async def me(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = await current_user(authorization)
    code = None
    if user and not user["recoveryCodeConfirmed"]:
        code = await store.pending_recovery_code(user["id"])
    return {"user": user, "recoveryCode": code}


@router.post("/confirm-recovery", dependencies=[Depends(require_auth_enabled)])
async def confirm_recovery(
    body: ConfirmBody, user: dict[str, Any] = Depends(require_user)
) -> dict[str, Any]:
    if user["recoveryCodeConfirmed"]:
        return {"user": user}
    result = await store.check_recovery_code(user["id"], body.code)
    if result != "ok":
        raise HTTPException(status_code=400, detail=_recovery_failure(result))
    await store.confirm_recovery_code(user["id"])
    row = await store.find_by_id(user["id"])
    return {"user": store.public_user(row)}


@router.post("/recover", dependencies=[Depends(require_auth_enabled)])
async def recover(body: RecoverBody, request: Request, response: Response) -> dict[str, Any]:
    """Lost password, code in hand: set a new password and sign in.

    The code is spent here — a fresh one is issued and the account returns to
    the confirm screen, because whoever held the old code may not be the only
    one who has it any more.
    """
    _rate_limit(request, "recover")
    nomatch = HTTPException(status_code=401, detail="That email and recovery code do not match.")
    row = await store.find_by_email(body.email)
    if not row:
        raise nomatch
    result = await store.check_recovery_code(row["id"], body.code)
    if result == "wrong":
        raise nomatch
    if result == "locked":
        raise HTTPException(status_code=429, detail=_recovery_failure(result))
    if row["blocked"]:
        raise HTTPException(status_code=403, detail="This account has been blocked. Contact the administrator.")

    await store.set_password(row["id"], body.new_password)
    fresh = await store.seal_new_recovery_code(row["id"])
    await store.touch_last_seen(row["id"])
    user = store.public_user(await store.find_by_id(row["id"]))
    _mark_browser_claimed(request, response)
    return {"token": crypto.sign_token(user["id"], user["email"], user["role"]), "user": user, "recoveryCode": fresh}


@router.post("/change-password", dependencies=[Depends(require_auth_enabled)])
async def change_password(
    body: ChangePasswordBody, user: dict[str, Any] = Depends(require_user)
) -> dict[str, Any]:
    row = await store.find_by_email(user["email"])
    if not row:
        raise HTTPException(status_code=404, detail="Account not found")
    if not crypto.check_password(body.current_password, row["password_hash"]):
        raise HTTPException(status_code=400, detail="Your current password is not correct")
    await store.set_password(row["id"], body.new_password)
    return {"ok": True}


def _recovery_failure(result: Literal["wrong", "locked"]) -> str:
    if result == "locked":
        return f"Too many wrong codes. Wait {crypto.RECOVERY_LOCK_MINUTES} minutes and try again."
    return "That recovery code does not match. Check it and try again."


# ── admin: see, block, last seen, reveal recovery code ─────────────────────


@router.get("/admin/users", dependencies=[Depends(require_auth_enabled)])
async def admin_users(
    search: str = "",
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    await billing_service.ensure_schema()
    rows = await store.list_users(search.strip()[:120])
    stats = await store.user_stats()
    return {
        "users": [
            {
                "id": str(r["id"]),
                "name": r["name"],
                "phone": r["phone"],
                "email": r["email"],
                "role": r["role"],
                "blocked": bool(r["blocked"]),
                "lastSeen": r["last_seen"].isoformat() if r["last_seen"] else None,
                "createdAt": r["created_at"].isoformat() if r["created_at"] else None,
                "recoveryConfirmed": r["recovery_confirmed_at"] is not None,
                "creditChecks": r.get("credit_checks"),
                "unlimited": r.get("unlimited"),
                "credits": int(r.get("credits") or 0),
                "esp32CompileAccess": r.get("esp32_compile_expires_at") is not None,
                "esp32CompileExpiresAt": r["esp32_compile_expires_at"].isoformat()
                if r.get("esp32_compile_expires_at")
                else None,
                # Eligibility only: execution mode and credits are separate.
                "serverTaskAccess": not bool(r["blocked"]),
                "serverTaskExpiresAt": None,
            }
            for r in rows
        ],
        "stats": stats,
        "viewer": admin["email"],
    }


@router.post("/admin/users/{user_id}/blocked", dependencies=[Depends(require_auth_enabled)])
async def admin_set_blocked(
    user_id: str,
    body: BlockBody,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    if user_id == admin["id"] and body.blocked:
        raise HTTPException(status_code=400, detail="You cannot block your own account.")
    row = await store.set_blocked(user_id, body.blocked)
    if not row:
        raise HTTPException(status_code=404, detail="User not found")
    return {"id": str(row["id"]), "blocked": bool(row["blocked"])}


@router.get("/admin/users/{user_id}/recovery", dependencies=[Depends(require_auth_enabled)])
async def admin_recovery_code(
    user_id: str,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Reveal a user's recovery code. Audited: the row count here is the number
    of humans who have ever looked."""
    code = await store.reveal_recovery_code(admin["id"], user_id)
    if code is None:
        raise HTTPException(status_code=404, detail="No recovery code stored for that user.")
    history = await store.reveal_history(user_id)
    return {
        "code": code,
        "reveals": [
            {"at": h["created_at"].isoformat() if h.get("created_at") else None, "admin": h.get("admin_email")}
            for h in history
        ],
    }


@router.get("/admin/reveals", dependencies=[Depends(require_auth_enabled)])
async def admin_recent_reveals(admin: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    rows = await db.fetch_all(
        """
        SELECT r.id, r.created_at, u.email AS admin_email, t.email AS user_email
        FROM recovery_reveals r
        LEFT JOIN users u ON u.id = r.admin_id
        LEFT JOIN users t ON t.id = r.user_id
        ORDER BY r.created_at DESC LIMIT 50
        """
    )
    return {
        "reveals": [
            {
                "at": r["created_at"].isoformat() if r.get("created_at") else None,
                "admin": r.get("admin_email"),
                "user": r.get("user_email"),
            }
            for r in rows
        ]
    }
