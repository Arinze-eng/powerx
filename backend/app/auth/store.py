"""User table access, mirroring the Node implementation in ReceiptGuard.

Every function here assumes ``db.auth_enabled()`` is true; the routes check that
first and answer 503 otherwise.
"""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from typing import Any

from app.auth import crypto, db

PUBLIC_COLUMNS = (
    "id, name, phone, email, role, blocked, delegated_admin, last_seen, created_at, recovery_confirmed_at"
)


def admin_email() -> str:
    """The reserved address seeded as the main administrator. Never sign-up-able."""
    return (os.environ.get("ADMIN_EMAIL") or "allisonarinze@gmail.com").strip().lower()


def is_admin_email(email: str) -> bool:
    return email == admin_email()


def public_user(row: dict[str, Any]) -> dict[str, Any]:
    """The browser-safe view. Never includes a hash or a sealed code."""
    return {
        "id": str(row["id"]),
        "name": row["name"],
        "phone": row["phone"],
        "email": row["email"],
        "role": row["role"],
        "blocked": bool(row["blocked"]),
        "lastSeen": row["last_seen"].isoformat() if row.get("last_seen") else None,
        "createdAt": row["created_at"].isoformat() if row.get("created_at") else None,
        "recoveryCodeConfirmed": row.get("recovery_confirmed_at") is not None,
    }


async def find_by_email(email: str) -> dict[str, Any] | None:
    return await db.fetch_one(f"SELECT {PUBLIC_COLUMNS}, password_hash FROM users WHERE email = $1 LIMIT 1", email)


async def find_by_id(user_id: str) -> dict[str, Any] | None:
    return await db.fetch_one(f"SELECT {PUBLIC_COLUMNS} FROM users WHERE id = $1::uuid LIMIT 1", user_id)


async def create_user(name: str, phone: str, email: str, password: str) -> dict[str, Any]:
    """Sign-up always creates a plain user; the admin role comes from env seeding."""
    return await db.fetch_one(
        "INSERT INTO users (name, phone, email, password_hash, role, last_seen)\n"
        "VALUES ($1, $2, $3, $4, 'user', now())\n"
        f"RETURNING {PUBLIC_COLUMNS}",
        name,
        phone,
        email,
        crypto.hash_password(password),
    )


async def touch_last_seen(user_id: str) -> None:
    await db.execute("UPDATE users SET last_seen = now() WHERE id = $1::uuid", user_id)


async def set_password(user_id: str, password: str) -> None:
    await db.execute(
        "UPDATE users SET password_hash = $2 WHERE id = $1::uuid", user_id, crypto.hash_password(password)
    )


async def seal_new_recovery_code(user_id: str) -> str:
    """Issue a fresh code and park the account on the confirm screen."""
    code = crypto.generate_recovery_code()
    await db.execute(
        "UPDATE users SET recovery_code_enc = $2, recovery_confirmed_at = NULL WHERE id = $1::uuid",
        user_id,
        crypto.seal_recovery_code(code),
    )
    return crypto.format_recovery_code(code)


async def pending_recovery_code(user_id: str) -> str | None:
    """The user's own code while unconfirmed, so a page reload lands on the same one."""
    row = await db.fetch_one(
        "SELECT recovery_code_enc, recovery_confirmed_at FROM users WHERE id = $1::uuid LIMIT 1", user_id
    )
    if not row or row["recovery_confirmed_at"] is not None:
        return None
    existing = crypto.open_recovery_code(row["recovery_code_enc"])
    if existing and crypto.is_well_formed_code(existing):
        return crypto.format_recovery_code(existing)
    return await seal_new_recovery_code(user_id)


async def confirm_recovery_code(user_id: str) -> None:
    await db.execute("UPDATE users SET recovery_confirmed_at = now() WHERE id = $1::uuid", user_id)


async def check_recovery_code(user_id: str, typed: str) -> str:
    """"ok" | "wrong" | "locked". Mirrors the Node failure counting."""
    row = await db.fetch_one(
        "SELECT recovery_code_enc, recovery_failures, recovery_locked_until FROM users WHERE id = $1::uuid LIMIT 1",
        user_id,
    )
    if not row:
        return "wrong"
    locked_until = row["recovery_locked_until"]
    if locked_until is not None:
        now = datetime.now(timezone.utc)
        stamp = locked_until if locked_until.tzinfo else locked_until.replace(tzinfo=timezone.utc)
        if stamp > now:
            return "locked"
    normalised = crypto.normalise_recovery_code(typed)
    if not crypto.is_well_formed_code(normalised):
        return "wrong"
    stored = crypto.open_recovery_code(row["recovery_code_enc"])
    if stored is not None and hmac_eq(normalised, stored):
        await db.execute(
            "UPDATE users SET recovery_failures = 0, recovery_locked_until = NULL WHERE id = $1::uuid", user_id
        )
        return "ok"
    failures = int(row["recovery_failures"] or 0) + 1
    locked = datetime.now(timezone.utc) + timedelta(minutes=crypto.RECOVERY_LOCK_MINUTES)
    await db.execute(
        "UPDATE users SET recovery_failures = $2, recovery_locked_until = $3 WHERE id = $1::uuid",
        user_id,
        failures,
        locked if failures >= crypto.RECOVERY_MAX_FAILURES else None,
    )
    return "locked" if failures >= crypto.RECOVERY_MAX_FAILURES else "wrong"


def hmac_eq(a: str, b: str) -> bool:
    import hmac as _hmac

    return _hmac.compare_digest(a.encode(), b.encode())


# ── admin ──────────────────────────────────────────────────────────────────


async def list_users(search: str = "", limit: int = 200) -> list[dict[str, Any]]:
    """Newest first. Search matches name, email or phone (case-insensitive)."""
    if search:
        return await db.fetch_all(
            """
            SELECT id, name, phone, email, role, blocked, last_seen, created_at,
                   recovery_confirmed_at, credit_checks, unlimited, subscription_until, credits,
                   (SELECT e.expires_at FROM powerx_entitlements e
                    WHERE e.user_id = users.id AND e.entitlement = 'esp32_compile' AND e.active
                      AND e.expires_at > now()
                    LIMIT 1) AS esp32_compile_expires_at,
                   (SELECT e.expires_at FROM powerx_entitlements e
                    WHERE e.user_id = users.id AND e.entitlement = 'server_task' AND e.active
                      AND e.expires_at > now()
                    LIMIT 1) AS server_task_expires_at
            FROM users
            WHERE email ILIKE $2 OR name ILIKE $2 OR phone ILIKE $2
            ORDER BY created_at DESC
            LIMIT $1
            """,
            limit,
            f"%{search}%",
        )
    return await db.fetch_all(
        """
        SELECT id, name, phone, email, role, blocked, last_seen, created_at,
               recovery_confirmed_at, credit_checks, unlimited, subscription_until, credits,
               (SELECT e.expires_at FROM powerx_entitlements e
                WHERE e.user_id = users.id AND e.entitlement = 'esp32_compile' AND e.active
                  AND e.expires_at > now()
                LIMIT 1) AS esp32_compile_expires_at,
               (SELECT e.expires_at FROM powerx_entitlements e
                WHERE e.user_id = users.id AND e.entitlement = 'server_task' AND e.active
                  AND e.expires_at > now()
                LIMIT 1) AS server_task_expires_at
        FROM users
        ORDER BY created_at DESC
        LIMIT $1
        """,
        limit,
    )


async def user_stats() -> dict[str, Any]:
    row = await db.fetch_one(
        """
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE blocked)::int AS blocked,
               count(*) FILTER (WHERE last_seen > now() - interval '7 days')::int AS active7
        FROM users
        """
    )
    return row or {"total": 0, "blocked": 0, "active7": 0}


async def set_blocked(user_id: str, blocked: bool) -> dict[str, Any] | None:
    return await db.fetch_one(
        "UPDATE users SET blocked = $2 WHERE id = $1::uuid RETURNING id, blocked", user_id, blocked
    )


async def reveal_recovery_code(admin_id: str, user_id: str) -> str | None:
    """Read the code and leave an audit trail — the same contract the admin panel
    of the existing system has: nothing else in the schema records who looked."""
    row = await db.fetch_one("SELECT recovery_code_enc FROM users WHERE id = $1::uuid LIMIT 1", user_id)
    if not row:
        return None
    await db.execute(
        "INSERT INTO recovery_reveals (admin_id, user_id) VALUES ($1::uuid, $2::uuid)", admin_id, user_id
    )
    code = crypto.open_recovery_code(row["recovery_code_enc"])
    return crypto.format_recovery_code(code) if code else None


async def reveal_history(user_id: str) -> list[dict[str, Any]]:
    return await db.fetch_all(
        """
        SELECT r.id, r.created_at, u.email AS admin_email
        FROM recovery_reveals r LEFT JOIN users u ON u.id = r.admin_id
        WHERE r.user_id = $1::uuid ORDER BY r.created_at DESC LIMIT 20
        """,
        user_id,
    )
