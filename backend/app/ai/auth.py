"""Admin gate: one shared password from ADMIN_PASSWORD, signed bearer tokens.

Fails closed: if ADMIN_PASSWORD is unset, every admin call is refused.
Tokens are HMAC-signed with a per-process secret, so a restart signs everyone
out. Tokens expire after TOKEN_TTL_S regardless.
"""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import time

TOKEN_TTL_S = 12 * 3600
_PREFIX = "adm"
_SECRET = secrets.token_bytes(32)


def admin_password() -> str:
    return os.environ.get("ADMIN_PASSWORD", "")


def admin_configured() -> bool:
    return bool(admin_password())


def check_password(candidate: str) -> bool:
    expected = admin_password()
    if not expected or not candidate:
        return False
    return hmac.compare_digest(
        hashlib.sha256(candidate.encode()).digest(),
        hashlib.sha256(expected.encode()).digest(),
    )


def _sign(payload: str) -> str:
    return hmac.new(_SECRET, payload.encode(), hashlib.sha256).hexdigest()


def issue_token(now: float | None = None) -> str:
    exp = int((now if now is not None else time.time()) + TOKEN_TTL_S)
    payload = f"{_PREFIX}.{exp}"
    return f"{payload}.{_sign(payload)}"


def verify_token(token: str, now: float | None = None) -> bool:
    if not token:
        return False
    parts = token.split(".")
    if len(parts) != 3 or parts[0] != _PREFIX:
        return False
    payload = f"{parts[0]}.{parts[1]}"
    if not hmac.compare_digest(_sign(payload), parts[2]):
        return False
    try:
        exp = int(parts[1])
    except ValueError:
        return False
    return exp > (now if now is not None else time.time())
