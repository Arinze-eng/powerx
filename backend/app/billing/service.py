"""Postgres-backed credit balances and verified Flutterwave top-ups.

Credits share the existing users database. Each ledger reference is unique so
webhook retries and AI retry paths cannot duplicate balance changes.
"""
from __future__ import annotations

import asyncio
import hmac
import os
import uuid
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


async def balance(user_id: str) -> int:
    await ensure_schema()
    row = await db.fetch_one("SELECT credits FROM users WHERE id = $1::uuid", user_id)
    if not row:
        raise LookupError("User not found")
    return int(row["credits"] or 0)


async def charge_ai_call(user_id: str) -> tuple[str, int]:
    """Atomically reserve one credit before an AI request; return ledger ref/balance."""
    await ensure_schema()
    reference = "ai:" + uuid.uuid4().hex
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            row = await conn.fetchrow(
                "UPDATE users SET credits = credits - 1 WHERE id = $1::uuid AND credits > 0 RETURNING credits",
                user_id,
            )
            if not row:
                exists = await conn.fetchval("SELECT 1 FROM users WHERE id = $1::uuid", user_id)
                if not exists:
                    raise LookupError("User not found")
                raise ValueError("No credits remaining. Buy a credit pack to use the AI assistant.")
            await conn.execute(
                "INSERT INTO credit_ledger(user_id, delta, kind, reference, note) VALUES($1::uuid, -1, 'ai_use', $2, 'AI assistant request')",
                user_id,
                reference,
            )
            return reference, int(row["credits"])


async def refund_ai_call(user_id: str, reference: str) -> None:
    await ensure_schema()
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            existing = await conn.fetchval(
                "SELECT 1 FROM credit_ledger WHERE reference = $1 AND kind = 'refund'", "refund:" + reference
            )
            if existing:
                return
            await conn.execute("UPDATE users SET credits = credits + 1 WHERE id = $1::uuid", user_id)
            await conn.execute(
                "INSERT INTO credit_ledger(user_id, delta, kind, reference, note) VALUES($1::uuid, 1, 'refund', $2, 'Refund for failed AI request')",
                user_id,
                "refund:" + reference,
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
