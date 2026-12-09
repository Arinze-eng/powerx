"""Postgres-backed credit balances and verified Flutterwave top-ups.

Credits share the existing users database. Each ledger reference is unique so
webhook retries and AI retry paths cannot duplicate balance changes.
"""
from __future__ import annotations

import asyncio
import hmac
import os
import uuid
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal, InvalidOperation
from typing import Any

import httpx

from app.auth import db

PACKS: dict[str, dict[str, int]] = {
    "100": {"credits": 100, "amount_ngn": 140},
    "300": {"credits": 300, "amount_ngn": 400},
    "1000": {"credits": 1000, "amount_ngn": 1200},
    "7000": {"credits": 7000, "amount_ngn": 8100},
}
PAYMENT_URL = os.environ.get("FLW_PAYMENT_URL", "https://flutterwave.com/pay/b85wn6lbkvbh").strip()
ESP32_PLAN_ID = "esp32-compile"
ESP32_COMPILE_PRICE_NGN = 15_000
ESP32_ENTITLEMENT = "esp32_compile"
ESP32_ACCESS_DURATION = timedelta(days=30)

# The ₦15,000 plan is sold as ONE product that unlocks both the ESP32 compile
# gate and unattended server-side task processing. They are separate
# entitlements on purpose: a build needs the first, a background agent job needs
# the second, and a future plan may sell only one of them.
SERVER_TASK_ENTITLEMENT = "server_task"
#: Everything the ₦15,000 payment grants, in one place so the grant path and the
#: wallet response can never disagree.
ESP32_PLAN_ENTITLEMENTS: tuple[str, ...] = (ESP32_ENTITLEMENT, SERVER_TASK_ENTITLEMENT)
#: Entitlements an administrator may hand out for free.
GRANTABLE_ENTITLEMENTS: tuple[str, ...] = (ESP32_ENTITLEMENT, SERVER_TASK_ENTITLEMENT)

# Every signed-in user gets this many AI credits per UTC day, on top of paid
# credits. The admin can change the amount; it lives in the shared app_settings
# table under a powerx-specific key so other apps' settings are untouched.
DAILY_FREE_SETTING_KEY = "powerx_free_daily_credits"
DEFAULT_DAILY_FREE_CREDITS = 300
MAX_DAILY_FREE_CREDITS = 1_000_000
SOURCE_DAILY = "daily"
SOURCE_PAID = "paid"

_schema_ready = False
_schema_lock = asyncio.Lock()


async def ensure_schema() -> None:
    global _schema_ready
    if _schema_ready:
        return
    async with _schema_lock:
        if _schema_ready:
            return
        pool = await db.get_pool()
        if pool is None:
            raise RuntimeError("Account database is not configured")
        async with pool.acquire() as conn:
            await conn.execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS credits BIGINT NOT NULL DEFAULT 0")
            await conn.execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS powerx_daily_day DATE")
            await conn.execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS powerx_daily_used INT NOT NULL DEFAULT 0")
            await conn.execute("""
                CREATE TABLE IF NOT EXISTS credit_ledger (
                    id BIGSERIAL PRIMARY KEY,
                    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    delta BIGINT NOT NULL,
                    kind TEXT NOT NULL CHECK (kind IN ('purchase', 'ai_use', 'refund', 'admin_grant')),
                    reference TEXT NOT NULL UNIQUE,
                    note TEXT NOT NULL DEFAULT '',
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
            """)
            # Which pool a charge came out of: today's free allowance or paid credits.
            await conn.execute("ALTER TABLE credit_ledger ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'paid'")
            await conn.execute("""
                CREATE TABLE IF NOT EXISTS flutterwave_payments (
                    id BIGSERIAL PRIMARY KEY,
                    transaction_id TEXT NOT NULL UNIQUE,
                    tx_ref TEXT,
                    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
                    payer_email TEXT NOT NULL DEFAULT '',
                    amount_ngn BIGINT NOT NULL,
                    credits BIGINT NOT NULL DEFAULT 0,
                    status TEXT NOT NULL CHECK (status IN ('credited', 'unmatched', 'rejected')),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
            """)
            await conn.execute("CREATE INDEX IF NOT EXISTS flutterwave_payments_created_idx ON flutterwave_payments(created_at DESC)")
            await conn.execute("""
                CREATE TABLE IF NOT EXISTS powerx_entitlements (
                    id BIGSERIAL PRIMARY KEY,
                    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    entitlement TEXT NOT NULL,
                    source TEXT NOT NULL CHECK (source IN ('payment', 'admin')),
                    payment_transaction_id TEXT UNIQUE,
                    granted_by UUID REFERENCES users(id) ON DELETE SET NULL,
                    active BOOLEAN NOT NULL DEFAULT TRUE,
                    expires_at TIMESTAMPTZ,
                    note TEXT NOT NULL DEFAULT '',
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    UNIQUE(user_id, entitlement)
                )
            """)
            await conn.execute("""
                CREATE TABLE IF NOT EXISTS powerx_entitlement_audit (
                    id BIGSERIAL PRIMARY KEY,
                    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    entitlement TEXT NOT NULL,
                    action TEXT NOT NULL CHECK (action IN ('grant', 'revoke')),
                    source TEXT NOT NULL CHECK (source IN ('payment', 'admin')),
                    actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
                    payment_transaction_id TEXT,
                    note TEXT NOT NULL DEFAULT '',
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
            """)
            await conn.execute("ALTER TABLE powerx_entitlements ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ")
            # Convert legacy lifetime grants to one month from their original grant.
            await conn.execute(
                """UPDATE powerx_entitlements
                   SET expires_at = COALESCE(updated_at, created_at) + $1::interval
                   WHERE expires_at IS NULL""",
                ESP32_ACCESS_DURATION,
            )
            await conn.execute("CREATE INDEX IF NOT EXISTS powerx_entitlements_user_idx ON powerx_entitlements(user_id, entitlement, active, expires_at)")
            await conn.execute("CREATE INDEX IF NOT EXISTS powerx_entitlement_audit_created_idx ON powerx_entitlement_audit(created_at DESC)")
        _schema_ready = True


def utc_today() -> date:
    return datetime.now(timezone.utc).date()


def next_utc_midnight(today: date) -> datetime:
    return datetime.combine(today + timedelta(days=1), time.min, tzinfo=timezone.utc)


def parse_daily_quota(raw: Any) -> int:
    """Stored setting -> allowance. Anything missing or out of range falls back to the default."""
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return DEFAULT_DAILY_FREE_CREDITS
    if value < 0 or value > MAX_DAILY_FREE_CREDITS:
        return DEFAULT_DAILY_FREE_CREDITS
    return value


def free_credits_left(quota: int, day: date | None, used: int, today: date) -> int:
    """Free credits still spendable today. The counter only counts when it was stamped today."""
    spent = used if day == today else 0
    return max(0, quota - spent)


async def _daily_quota(conn: Any) -> int:
    raw = await conn.fetchval("SELECT value FROM app_settings WHERE key = $1", DAILY_FREE_SETTING_KEY)
    return parse_daily_quota(raw)


async def daily_free_quota() -> int:
    await ensure_schema()
    pool = await db.get_pool()
    if pool is None:
        raise RuntimeError("Account database is not configured")
    async with pool.acquire() as conn:
        return await _daily_quota(conn)


async def set_daily_free_quota(credits: int, admin_id: str) -> int:
    if credits < 0 or credits > MAX_DAILY_FREE_CREDITS:
        raise ValueError("Daily free credits must be between 0 and 1000000.")
    await ensure_schema()
    pool = await db.get_pool()
    if pool is None:
        raise RuntimeError("Account database is not configured")
    await pool.execute(
        """INSERT INTO app_settings(key, value, updated_at) VALUES($1, $2, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()""",
        DAILY_FREE_SETTING_KEY,
        str(credits),
    )
    return credits


async def balance(user_id: str) -> int:
    """Paid credits only. Use wallet() for the full picture the UI shows."""
    return (await wallet(user_id))["credits"]


async def wallet(user_id: str) -> dict[str, Any]:
    await ensure_schema()
    pool = await db.get_pool()
    if pool is None:
        raise RuntimeError("Account database is not configured")
    today = utc_today()
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            """SELECT u.credits, u.powerx_daily_day, u.powerx_daily_used,
                      (SELECT e.expires_at FROM powerx_entitlements e
                       WHERE e.user_id = u.id AND e.entitlement = $2 AND e.active
                         AND e.expires_at > now()
                       LIMIT 1) AS esp32_compile_expires_at,
                      (SELECT e.expires_at FROM powerx_entitlements e
                       WHERE e.user_id = u.id AND e.entitlement = $3 AND e.active
                         AND e.expires_at > now()
                       LIMIT 1) AS server_task_expires_at
               FROM users u WHERE u.id = $1::uuid""",
            user_id,
            ESP32_ENTITLEMENT,
            SERVER_TASK_ENTITLEMENT,
        )
        if not row:
            raise LookupError("User not found")
        quota = await _daily_quota(conn)
    free = free_credits_left(quota, row["powerx_daily_day"], int(row["powerx_daily_used"] or 0), today)
    esp32_expires = row["esp32_compile_expires_at"]
    server_task_expires = row["server_task_expires_at"]
    return {
        "credits": int(row["credits"] or 0),
        "freeCredits": free,
        "dailyFreeCredits": quota,
        "freeCreditsResetAt": next_utc_midnight(today).isoformat(),
        "esp32CompileAccess": esp32_expires is not None,
        "esp32CompileExpiresAt": esp32_expires.isoformat() if esp32_expires else None,
        # A server-side task (unattended agent job) needs this. Bundled with the
        # ₦15,000 plan, and grantable on its own from the admin panel.
        "serverTaskAccess": server_task_expires is not None,
        "serverTaskExpiresAt": server_task_expires.isoformat() if server_task_expires else None,
    }


async def has_entitlement(user_id: str, entitlement: str = ESP32_ENTITLEMENT) -> bool:
    await ensure_schema()
    pool = await db.get_pool()
    if pool is None:
        raise RuntimeError("Account database is not configured")
    return bool(await pool.fetchval(
        "SELECT EXISTS(SELECT 1 FROM powerx_entitlements WHERE user_id = $1::uuid AND entitlement = $2 AND active AND expires_at > now())",
        user_id,
        entitlement,
    ))


async def entitlement_status(user_id: str, entitlement: str = ESP32_ENTITLEMENT) -> dict[str, Any]:
    await ensure_schema()
    pool = await db.get_pool()
    if pool is None:
        raise RuntimeError("Account database is not configured")
    row = await pool.fetchrow(
        "SELECT expires_at FROM powerx_entitlements WHERE user_id = $1::uuid AND entitlement = $2 AND active",
        user_id,
        entitlement,
    )
    expires_at = row["expires_at"] if row else None
    return {
        "active": bool(expires_at and expires_at > datetime.now(timezone.utc)),
        "expiresAt": expires_at.isoformat() if expires_at else None,
    }


async def _grant_entitlement_conn(
    conn: Any,
    user_id: str,
    *,
    source: str,
    entitlement: str = ESP32_ENTITLEMENT,
    actor_id: str | None = None,
    payment_transaction_id: str | None = None,
    note: str = "",
) -> bool:
    existing = await conn.fetchrow(
        "SELECT active, payment_transaction_id, expires_at FROM powerx_entitlements WHERE user_id = $1::uuid AND entitlement = $2 FOR UPDATE",
        user_id,
        entitlement,
    )
    if existing and existing["active"] and (
        existing["payment_transaction_id"] == payment_transaction_id
        or (
            not payment_transaction_id
            and existing["expires_at"]
            and existing["expires_at"] > datetime.now(timezone.utc)
        )
    ):
        return False
    now = datetime.now(timezone.utc)
    current_expiry = existing["expires_at"] if existing else None
    expires_at = (
        current_expiry + ESP32_ACCESS_DURATION
        if existing and existing["active"] and current_expiry and current_expiry > now
        else now + ESP32_ACCESS_DURATION
    )
    await conn.execute(
        """INSERT INTO powerx_entitlements(user_id, entitlement, source, payment_transaction_id, granted_by, active, expires_at, note)
           VALUES($1::uuid, $2, $3, $4, $5::uuid, TRUE, $6, $7)
           ON CONFLICT (user_id, entitlement) DO UPDATE SET source = EXCLUDED.source,
             payment_transaction_id = COALESCE(EXCLUDED.payment_transaction_id, powerx_entitlements.payment_transaction_id),
             granted_by = EXCLUDED.granted_by, active = TRUE, expires_at = EXCLUDED.expires_at,
             note = EXCLUDED.note, updated_at = now()""",
        user_id, entitlement, source, payment_transaction_id, actor_id, expires_at, note[:240],
    )
    await conn.execute(
        """INSERT INTO powerx_entitlement_audit(user_id, entitlement, action, source, actor_id, payment_transaction_id, note)
           VALUES($1::uuid, $2, 'grant', $3, $4::uuid, $5, $6)""",
        user_id, entitlement, source, actor_id, payment_transaction_id, note[:240],
    )
    return True


async def grant_entitlement(
    user_id: str,
    entitlement: str,
    admin_id: str,
    note: str = "Admin grant",
) -> bool:
    """Grant ANY grantable entitlement for free, from the admin panel.

    One transaction: either the grant and its audit row both land, or neither
    does. Unknown entitlements are rejected here rather than silently written,
    so a typo in a request cannot create an entitlement nothing checks.
    """
    if entitlement not in GRANTABLE_ENTITLEMENTS:
        raise ValueError(f"Unknown entitlement: {entitlement}")
    await ensure_schema()
    pool = await db.get_pool()
    if pool is None:
        raise RuntimeError("Account database is not configured")
    async with pool.acquire() as conn:
        async with conn.transaction():
            if not await conn.fetchval("SELECT 1 FROM users WHERE id = $1::uuid", user_id):
                raise LookupError("User not found")
            return await _grant_entitlement_conn(
                conn, user_id, source="admin", entitlement=entitlement,
                actor_id=admin_id, note=note,
            )


async def revoke_entitlement(
    user_id: str,
    entitlement: str,
    admin_id: str,
    note: str = "Admin revoke",
) -> bool:
    if entitlement not in GRANTABLE_ENTITLEMENTS:
        raise ValueError(f"Unknown entitlement: {entitlement}")
    await ensure_schema()
    pool = await db.get_pool()
    if pool is None:
        raise RuntimeError("Account database is not configured")
    async with pool.acquire() as conn:
        async with conn.transaction():
            if not await conn.fetchval("SELECT 1 FROM users WHERE id = $1::uuid", user_id):
                raise LookupError("User not found")
            changed = await conn.fetchval(
                "UPDATE powerx_entitlements SET active = FALSE, updated_at = now() WHERE user_id = $1::uuid AND entitlement = $2 AND active RETURNING 1",
                user_id, entitlement,
            )
            if changed:
                await conn.execute(
                    "INSERT INTO powerx_entitlement_audit(user_id, entitlement, action, source, actor_id, note) VALUES($1::uuid, $2, 'revoke', 'admin', $3::uuid, $4)",
                    user_id, entitlement, admin_id, note[:240],
                )
            return bool(changed)


async def grant_esp32_access(user_id: str, admin_id: str, note: str = "Admin grant") -> bool:
    return await grant_entitlement(user_id, ESP32_ENTITLEMENT, admin_id, note)


async def revoke_esp32_access(user_id: str, admin_id: str, note: str = "Admin revoke") -> bool:
    return await revoke_entitlement(user_id, ESP32_ENTITLEMENT, admin_id, note)


async def entitlements_for(user_id: str) -> dict[str, dict[str, Any]]:
    """Every grantable entitlement and whether it is active right now."""
    await ensure_schema()
    pool = await db.get_pool()
    if pool is None:
        raise RuntimeError("Account database is not configured")
    rows = await pool.fetch(
        "SELECT entitlement, expires_at, source FROM powerx_entitlements WHERE user_id = $1::uuid AND active",
        user_id,
    )
    now = datetime.now(timezone.utc)
    by_name = {r["entitlement"]: r for r in rows}
    out: dict[str, dict[str, Any]] = {}
    for name in GRANTABLE_ENTITLEMENTS:
        row = by_name.get(name)
        expires = row["expires_at"] if row else None
        active = bool(expires and expires > now)
        out[name] = {
            "active": active,
            "expiresAt": expires.isoformat() if expires else None,
            "source": row["source"] if row else None,
        }
    return out


async def charge_ai_call(user_id: str) -> tuple[str, int]:
    """Reserve one credit before an AI request; return ledger ref and total credits left.

    Today's free allowance is spent first. Paid credits are only touched once the
    free allowance for the current UTC day is gone. The user row is locked for the
    whole transaction so concurrent requests cannot overspend either pool.
    """
    await ensure_schema()
    reference = "ai:" + uuid.uuid4().hex
    today = utc_today()
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            row = await conn.fetchrow(
                "SELECT credits, powerx_daily_day, powerx_daily_used FROM users WHERE id = $1::uuid FOR UPDATE",
                user_id,
            )
            if not row:
                raise LookupError("User not found")
            quota = await _daily_quota(conn)
            paid = int(row["credits"] or 0)
            free = free_credits_left(quota, row["powerx_daily_day"], int(row["powerx_daily_used"] or 0), today)
            if free > 0:
                used_today = int(row["powerx_daily_used"] or 0) if row["powerx_daily_day"] == today else 0
                await conn.execute(
                    "UPDATE users SET powerx_daily_day = $2, powerx_daily_used = $3 WHERE id = $1::uuid",
                    user_id,
                    today,
                    used_today + 1,
                )
                source = SOURCE_DAILY
                note = "AI assistant request (daily free credit)"
                remaining = free - 1 + paid
            elif paid > 0:
                await conn.execute("UPDATE users SET credits = credits - 1 WHERE id = $1::uuid", user_id)
                source = SOURCE_PAID
                note = "AI assistant request"
                remaining = paid - 1
            else:
                raise ValueError(
                    "No credits remaining. Your free daily credits reset at midnight UTC, or buy a credit pack."
                )
            await conn.execute(
                "INSERT INTO credit_ledger(user_id, delta, kind, reference, note, source) VALUES($1::uuid, -1, 'ai_use', $2, $3, $4)",
                user_id,
                reference,
                note,
                source,
            )
            return reference, remaining


async def refund_ai_call(user_id: str, reference: str) -> None:
    """Give back the credit a failed AI request reserved, to the pool it came from."""
    await ensure_schema()
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.fetchrow("SELECT id FROM users WHERE id = $1::uuid FOR UPDATE", user_id)
            existing = await conn.fetchval(
                "SELECT 1 FROM credit_ledger WHERE reference = $1 AND kind = 'refund'", "refund:" + reference
            )
            if existing:
                return
            original = await conn.fetchrow(
                "SELECT source, created_at FROM credit_ledger WHERE reference = $1 AND kind = 'ai_use' AND user_id = $2::uuid",
                reference,
                user_id,
            )
            if original and original["source"] == SOURCE_DAILY:
                charged_day = original["created_at"].astimezone(timezone.utc).date()
                # Only give the free credit back if the counter is still on the day it was spent.
                await conn.execute(
                    "UPDATE users SET powerx_daily_used = GREATEST(powerx_daily_used - 1, 0) WHERE id = $1::uuid AND powerx_daily_day = $2",
                    user_id,
                    charged_day,
                )
                source = SOURCE_DAILY
                note = "Refund for failed AI request (daily free credit)"
            else:
                await conn.execute("UPDATE users SET credits = credits + 1 WHERE id = $1::uuid", user_id)
                source = SOURCE_PAID
                note = "Refund for failed AI request"
            await conn.execute(
                "INSERT INTO credit_ledger(user_id, delta, kind, reference, note, source) VALUES($1::uuid, 1, 'refund', $2, $3, $4)",
                user_id,
                "refund:" + reference,
                note,
                source,
            )


async def grant(user_id: str, credits: int, note: str, admin_id: str) -> int:
    await ensure_schema()
    reference = "admin:" + uuid.uuid4().hex
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            row = await conn.fetchrow("UPDATE users SET credits = credits + $2 WHERE id = $1::uuid RETURNING credits", user_id, credits)
            if not row:
                raise LookupError("User not found")
            await conn.execute(
                "INSERT INTO credit_ledger(user_id, delta, kind, reference, note) VALUES($1::uuid, $2, 'admin_grant', $3, $4)",
                user_id,
                credits,
                reference,
                f"Granted by {admin_id}: {note[:240]}" if note else f"Granted by {admin_id}",
            )
            return int(row["credits"])


def package_for_amount(amount: Any) -> dict[str, int] | None:
    try:
        value = Decimal(str(amount))
    except (InvalidOperation, ValueError):
        return None
    for pack in PACKS.values():
        if value == Decimal(pack["amount_ngn"]):
            return pack
    return None


async def verify_flutterwave(transaction_id: str) -> dict[str, Any]:
    secret = os.environ.get("FLW_SECRET_KEY", "").strip()
    if not secret:
        raise RuntimeError("Flutterwave verification is not configured")
    async with httpx.AsyncClient(timeout=15.0) as client:
        response = await client.get(
            f"https://api.flutterwave.com/v3/transactions/{transaction_id}/verify",
            headers={"Authorization": f"Bearer {secret}"},
        )
    response.raise_for_status()
    body = response.json()
    data = body.get("data") if body.get("status") == "success" else None
    if not isinstance(data, dict):
        raise ValueError("Flutterwave did not return a transaction")
    return data


def check_webhook_signature(signature: str | None) -> bool:
    expected = os.environ.get("FLW_SECRET_HASH", "").strip()
    if not expected or not signature:
        return False
    return hmac.compare_digest(signature, expected)


async def credit_verified_transaction(
    tx: dict[str, Any], expected_user_id: str | None = None
) -> dict[str, Any]:
    """Apply one verified transaction exactly once.

    Existing exact credit packs add AI credits. An exact NGN 15,000 payment
    grants the ESP32 compile entitlement. Both paths are provider-verified and
    idempotent by transaction id.
    """
    await ensure_schema()
    tx_id = str(tx.get("id") or "").strip()
    tx_ref = str(tx.get("tx_ref") or "").strip() or None
    email = str((tx.get("customer") or {}).get("email") or "").strip().lower()
    if not tx_id:
        return {"status": "rejected", "reason": "transaction_id_required"}
    provider_status = str(tx.get("status") or "").lower()
    if provider_status != "successful":
        return {
            "status": provider_status if provider_status in {"pending", "failed"} else "rejected",
            "reason": "transaction_not_successful",
        }
    if str(tx.get("currency", "")).upper() != "NGN":
        return {"status": "rejected", "reason": "currency_must_be_ngn"}
    pack = package_for_amount(tx.get("amount"))
    try:
        is_esp32_plan = Decimal(str(tx.get("amount"))) == Decimal(ESP32_COMPILE_PRICE_NGN)
    except (InvalidOperation, ValueError):
        is_esp32_plan = False
    if not email or (not pack and not is_esp32_plan):
        return {"status": "rejected", "reason": "email_or_exact_plan_price_required"}

    pool = await db.get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            if tx_ref:
                await conn.fetchval("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", tx_ref)
            duplicate = await conn.fetchrow(
                "SELECT status, user_id, payer_email FROM flutterwave_payments WHERE transaction_id = $1 FOR UPDATE", tx_id
            )
            if duplicate:
                if expected_user_id and str(duplicate["user_id"] or "") != str(expected_user_id):
                    if not (
                        duplicate["status"] == "unmatched"
                        and await conn.fetchval(
                            "SELECT 1 FROM users WHERE id = $1::uuid AND lower(email) = $2",
                            expected_user_id,
                            duplicate["payer_email"],
                        )
                    ):
                        return {"status": "wrong_user", "reason": "payment_belongs_to_another_account"}
                    await conn.execute("DELETE FROM flutterwave_payments WHERE transaction_id = $1", tx_id)
                else:
                    return {"status": duplicate["status"], "duplicate": True}
            if tx_ref:
                reference_duplicate = await conn.fetchrow(
                    "SELECT status, user_id FROM flutterwave_payments WHERE tx_ref = $1 LIMIT 1 FOR UPDATE",
                    tx_ref,
                )
                if reference_duplicate:
                    if expected_user_id and str(reference_duplicate["user_id"] or "") != str(expected_user_id):
                        return {"status": "wrong_user", "reason": "payment_reference_belongs_to_another_account"}
                    return {"status": reference_duplicate["status"], "duplicate": True}
            user = await conn.fetchrow("SELECT id FROM users WHERE lower(email) = $1 LIMIT 1", email)
            user_id = user["id"] if user else None
            if expected_user_id and (user_id is None or str(user_id) != str(expected_user_id)):
                return {"status": "wrong_user", "reason": "payment_email_does_not_match_account"}
            if user_id is None:
                await conn.execute(
                    "INSERT INTO flutterwave_payments(transaction_id, tx_ref, user_id, payer_email, amount_ngn, credits, status) VALUES($1, $2, NULL, $3, $4, 0, 'unmatched')",
                    tx_id, tx_ref, email, int(ESP32_COMPILE_PRICE_NGN if is_esp32_plan else pack["amount_ngn"]),
                )
                return {"status": "unmatched", "email": email}
            credits = pack["credits"] if pack else 0
            await conn.execute(
                "INSERT INTO flutterwave_payments(transaction_id, tx_ref, user_id, payer_email, amount_ngn, credits, status) VALUES($1, $2, $3, $4, $5, $6, 'credited')",
                tx_id, tx_ref, user_id, email, int(ESP32_COMPILE_PRICE_NGN if is_esp32_plan else pack["amount_ngn"]), credits,
            )
            if is_esp32_plan:
                # One payment, one product, both capabilities. Granted in the
                # same transaction as the payment row so a failure cannot leave
                # a paid user with half of what they bought.
                granted: list[str] = []
                for entitlement in ESP32_PLAN_ENTITLEMENTS:
                    if await _grant_entitlement_conn(
                        conn,
                        str(user_id),
                        source="payment",
                        entitlement=entitlement,
                        payment_transaction_id=f"{tx_id}:{entitlement}",
                        note=f"Flutterwave NGN {ESP32_COMPILE_PRICE_NGN} ESP32 + server task plan",
                    ):
                        granted.append(entitlement)
                return {
                    "status": "credited",
                    "entitlement": ESP32_ENTITLEMENT,
                    "entitlements": granted,
                    "granted": bool(granted),
                    "email": email,
                }
            await conn.execute("UPDATE users SET credits = credits + $2 WHERE id = $1", user_id, credits)
            await conn.execute(
                "INSERT INTO credit_ledger(user_id, delta, kind, reference, note) VALUES($1, $2, 'purchase', $3, $4)",
                user_id, credits, "flutterwave:" + tx_id, f"Flutterwave NGN {pack['amount_ngn']} pack ({credits} credits)",
            )
            return {"status": "credited", "credits": credits, "email": email}


async def admin_payments(limit: int = 100) -> list[dict[str, Any]]:
    await ensure_schema()
    return await db.fetch_all(
        """SELECT p.transaction_id, p.tx_ref, p.payer_email, p.amount_ngn, p.credits,
                  p.status, p.created_at, u.name AS user_name
           FROM flutterwave_payments p LEFT JOIN users u ON u.id = p.user_id
           ORDER BY p.created_at DESC LIMIT $1""",
        limit,
    )


async def admin_users_with_credits(search: str = "", limit: int = 200) -> list[dict[str, Any]]:
    await ensure_schema()
    if search:
        return await db.fetch_all(
            """SELECT id, email, credits FROM users
               WHERE email ILIKE $1 OR name ILIKE $1 OR phone ILIKE $1
               ORDER BY created_at DESC LIMIT $2""",
            f"%{search}%", limit,
        )
    return await db.fetch_all("SELECT id, email, credits FROM users ORDER BY created_at DESC LIMIT $1", limit)
