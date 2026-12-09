"""Durable store for the assistant execution location, and nothing else.

The singleton is intentionally not seeded from SQLite: an ephemeral or stale
replica must never silently turn server execution back on. No row means browser.
"""
from __future__ import annotations

import asyncio

from fastapi import HTTPException

from app.auth import db

_schema_ready = False
_schema_lock = asyncio.Lock()


async def _create_schema(conn) -> None:
    # Serialize first-time CREATE across replicas, including PostgreSQL's
    # concurrent CREATE TABLE IF NOT EXISTS catalog race.
    await conn.execute("SELECT pg_advisory_xact_lock(hashtext('powerx_ai_execution_location_schema_v1'))")
    if await conn.fetchval("SELECT to_regclass('powerx_ai_execution_location_v1') IS NULL"):
        await conn.execute("""CREATE TABLE powerx_ai_execution_location_v1 (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            execution_location text NOT NULL CHECK (execution_location IN ('browser', 'server'))
        )""")


async def ensure_schema() -> None:
    """Create only this new table once per process, caching only after commit.

    First boot requires schema CREATE, or an operator must pre-provision the
    table. Runtime needs SELECT/INSERT/UPDATE on it. Initialization fails closed.
    """
    global _schema_ready
    if _schema_ready:
        return
    async with _schema_lock:
        if _schema_ready:
            return
        pool = await db.get_pool()
        if pool is None:
            raise RuntimeError('PostgreSQL is not configured')
        async with pool.acquire() as conn:
            async with conn.transaction():
                await _create_schema(conn)
        _schema_ready = True


async def _read(conn) -> str:
    value = await conn.fetchval(
        'SELECT execution_location FROM powerx_ai_execution_location_v1 WHERE singleton = true'
    )
    if value is None:
        return 'browser'
    if value not in ('browser', 'server'):
        raise ValueError('Invalid stored execution location')
    return value


async def get_execution_location(conn=None) -> str:
    """Read PostgreSQL every time; optionally use the caller's transaction."""
    try:
        if conn is not None:
            # The caller may already hold its only pool connection and can roll
            # back. Do not cache DDL done inside its transaction; a subsequent
            # standalone read/write will initialize and cache after commit.
            if not _schema_ready:
                await _create_schema(conn)
            return await _read(conn)
        await ensure_schema()
        pool = await db.get_pool()
        if pool is None:
            raise RuntimeError('PostgreSQL is not configured')
        async with pool.acquire() as acquired:
            async with acquired.transaction():
                return await _read(acquired)
    except Exception as exc:
        raise HTTPException(503, 'Execution settings database is unavailable.') from exc


async def set_execution_location(value: str) -> None:
    """Persist only this setting. Never include credentials or other AI settings."""
    if value not in ('browser', 'server'):
        raise ValueError('Invalid execution location')
    try:
        await ensure_schema()
        pool = await db.get_pool()
        if pool is None:
            raise RuntimeError('PostgreSQL is not configured')
        async with pool.acquire() as conn:
            async with conn.transaction():
                await conn.execute("""INSERT INTO powerx_ai_execution_location_v1
                    (singleton, execution_location) VALUES (true, $1)
                    ON CONFLICT (singleton) DO UPDATE
                    SET execution_location = EXCLUDED.execution_location""", value)
    except Exception as exc:
        raise HTTPException(503, 'Execution settings database is unavailable.') from exc
