"""Persistent per-user snapshots created when a simulation is run."""
from __future__ import annotations

import asyncio
import json
import uuid
from typing import Any

from app.auth import db

MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024
_schema_ready = False
_schema_lock = asyncio.Lock()


def encode_snapshot(snapshot: dict[str, Any]) -> str:
    """Serialize a JSON-safe snapshot and enforce the per-entry storage limit."""
    encoded = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":"))
    if len(encoded.encode("utf-8")) > MAX_SNAPSHOT_BYTES:
        raise ValueError("This workspace is too large to save in simulation history (5 MB limit).")
    return encoded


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
            async with conn.transaction():
                await conn.execute("SELECT pg_advisory_xact_lock(hashtext('powerx_simulation_history_schema_v1'))")
                # Existing, pre-provisioned tables must work for a runtime role
                # without CREATE on the schema; never alter an existing table.
                if await conn.fetchval("SELECT to_regclass('simulation_history') IS NULL"):
                    await conn.execute("""
                        CREATE TABLE simulation_history (
                            id UUID PRIMARY KEY,
                            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                            name TEXT NOT NULL,
                            board_type TEXT NOT NULL,
                            snapshot JSONB NOT NULL,
                            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                        )
                    """)
                    await conn.execute(
                        "CREATE INDEX simulation_history_user_created_idx "
                        "ON simulation_history(user_id, created_at DESC)"
                    )
        _schema_ready = True


async def create(user_id: str, name: str, board_type: str, snapshot: dict[str, Any]) -> dict[str, Any]:
    await ensure_schema()
    snapshot_json = encode_snapshot(snapshot)
    entry_id = uuid.uuid4()
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            """
            INSERT INTO simulation_history(id, user_id, name, board_type, snapshot)
            VALUES($1::uuid, $2::uuid, $3, $4, $5::jsonb)
            RETURNING id, name, board_type, created_at
            """,
            entry_id,
            user_id,
            name,
            board_type,
            snapshot_json,
        )
    return {
        "id": str(row["id"]),
        "name": row["name"],
        "boardType": row["board_type"],
        "createdAt": row["created_at"].isoformat(),
    }


async def list_for_user(user_id: str, limit: int, offset: int) -> tuple[list[dict[str, Any]], bool]:
    await ensure_schema()
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            """
            SELECT id, name, board_type, created_at
            FROM simulation_history
            WHERE user_id = $1::uuid
            ORDER BY created_at DESC, id DESC
            LIMIT $2 OFFSET $3
            """,
            user_id,
            limit + 1,
            offset,
        )
    has_more = len(rows) > limit
    return [
        {
            "id": str(row["id"]),
            "name": row["name"],
            "boardType": row["board_type"],
            "createdAt": row["created_at"].isoformat(),
        }
        for row in rows[:limit]
    ], has_more


async def get_for_user(user_id: str, entry_id: uuid.UUID) -> dict[str, Any] | None:
    await ensure_schema()
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            """
            SELECT id, name, board_type, snapshot, created_at
            FROM simulation_history
            WHERE id = $1::uuid AND user_id = $2::uuid
            """,
            entry_id,
            user_id,
        )
    if not row:
        return None
    snapshot = row["snapshot"]
    if isinstance(snapshot, str):
        snapshot = json.loads(snapshot)
    return {
        "id": str(row["id"]),
        "name": row["name"],
        "boardType": row["board_type"],
        "createdAt": row["created_at"].isoformat(),
        "snapshot": snapshot,
    }


async def delete_for_user(user_id: str, entry_id: uuid.UUID) -> bool:
    await ensure_schema()
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        result = await conn.execute(
            "DELETE FROM simulation_history WHERE id = $1::uuid AND user_id = $2::uuid",
            entry_id,
            user_id,
        )
    return result.endswith(" 1")
