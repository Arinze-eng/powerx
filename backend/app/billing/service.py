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
            "SELECT credits, powerx_daily_day, powerx_daily_used FROM users WHERE id = $1::uuid", user_id
        )
        if not row:
            raise LookupError("User not found")
        quota = await _daily_quota(conn)
    free = free_credits_left(quota, row["powerx_daily_day"], int(row["powerx_daily_used"] or 0), today)
    return {
        "credits": int(row["credits"] or 0),
        "freeCredits": free,
        "dailyFreeCredits": quota,
        "freeCreditsResetAt": next_utc_midnight(today).isoformat(),
    }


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


async def credit_verified_transaction(tx: dict[str, Any]) -> dict[str, Any]:
    """Match exact pack price and verified payer email; persist once by FLW id."""
    await ensure_schema()
    tx_id = str(tx.get("id") or "").strip()
    tx_ref = str(tx.get("tx_ref") or "").strip() or None
    email = str((tx.get("customer") or {}).get("email") or "").strip().lower()
    if not tx_id or tx.get("status") != "successful" or str(tx.get("currency", "")).upper() != "NGN":
        return {"status": "rejected", "reason": "transaction_status_or_currency"}
    pack = package_for_amount(tx.get("amount"))
    if not email or not pack:
        return {"status": "rejected", "reason": "email_or_exact_pack_price_required"}

    pool = await db.get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            duplicate = await conn.fetchrow("SELECT status FROM flutterwave_payments WHERE transaction_id = $1 FOR UPDATE", tx_id)
            if duplicate:
                return {"status": duplicate["status"], "duplicate": True}
            user = await conn.fetchrow("SELECT id FROM users WHERE lower(email) = $1 LIMIT 1", email)
            user_id = user["id"] if user else None
            if user_id is None:
                await conn.execute(
                    "INSERT INTO flutterwave_payments(transaction_id, tx_ref, user_id, payer_email, amount_ngn, credits, status) VALUES($1, $2, NULL, $3, $4, 0, 'unmatched')",
                    tx_id, tx_ref, email, pack["amount_ngn"],
                )
                return {"status": "unmatched", "email": email}
            await conn.execute(
                "INSERT INTO flutterwave_payments(transaction_id, tx_ref, user_id, payer_email, amount_ngn, credits, status) VALUES($1, $2, $3, $4, $5, $6, 'credited')",
                tx_id, tx_ref, user_id, email, pack["amount_ngn"], pack["credits"],
            )
            await conn.execute("UPDATE users SET credits = credits + $2 WHERE id = $1", user_id, pack["credits"])
            await conn.execute(
                "INSERT INTO credit_ledger(user_id, delta, kind, reference, note) VALUES($1, $2, 'purchase', $3, $4)",
                user_id, pack["credits"], "flutterwave:" + tx_id, f"Flutterwave NGN {pack['amount_ngn']} pack ({pack['credits']} credits)",
            )
            return {"status": "credited", "credits": pack["credits"], "email": email}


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
