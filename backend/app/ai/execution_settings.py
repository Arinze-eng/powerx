"""Durable store for the assistant execution location, and nothing else.

The singleton is intentionally not seeded from SQLite: an ephemeral or stale
replica must never silently turn server execution back on. No row means browser.
"""
from __future__ import annotations

import asyncio
from typing import Literal, get_args

from fastapi import HTTPException

from app.auth import db

ExecutionLocation = Literal['browser', 'server', 'intermediary']
_EXECUTION_LOCATIONS = get_args(ExecutionLocation)
_LOCATION_CHECK = """CONSTRAINT powerx_ai_execution_location_v1_location_modes_check
    CHECK (execution_location IN ('browser', 'server', 'intermediary'))"""
_LEGACY_CHECK = 'powerx_ai_execution_location_v1_execution_location_check'
_LEGACY_CHECK_DEFINITION = "CHECK ((execution_location = ANY (ARRAY['browser'::text, 'server'::text])))"

_schema_ready = False
_schema_lock = asyncio.Lock()


async def _lock_schema(conn) -> None:
    await conn.execute("SELECT pg_advisory_xact_lock(hashtext('powerx_ai_execution_location_schema_v1'))")


async def _create_schema(conn) -> None:
    # Serialize first-time CREATE across replicas, including PostgreSQL's
    # concurrent CREATE TABLE IF NOT EXISTS catalog race.
    await _lock_schema(conn)
    if await conn.fetchval("SELECT to_regclass('powerx_ai_execution_location_v1') IS NULL"):
        await conn.execute(f"""CREATE TABLE powerx_ai_execution_location_v1 (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            execution_location text NOT NULL,
            {_LOCATION_CHECK}
        )""")


async def _upgrade_legacy_check(conn) -> None:
    # Delay ALTER until the first explicit Intermediary selection. Existing
    # deployments with a DML-only runtime role can keep using Browser/Server;
    # their table owner can apply this migration before enabling Intermediary.
    await _lock_schema(conn)
    legacy = await conn.fetchval("""SELECT pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint
        WHERE conrelid = 'powerx_ai_execution_location_v1'::regclass
          AND conname = $1 AND contype = 'c'""", _LEGACY_CHECK)
    if legacy == _LEGACY_CHECK_DEFINITION:
        # Only replace the original inline location check. Leave the singleton
        # check, the primary key, and operator-defined constraints untouched.
        await conn.execute(f"""ALTER TABLE powerx_ai_execution_location_v1
            DROP CONSTRAINT {_LEGACY_CHECK}, ADD {_LOCATION_CHECK}""")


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


async def _read(conn) -> ExecutionLocation:
    value = await conn.fetchval(
        'SELECT execution_location FROM powerx_ai_execution_location_v1 WHERE singleton = true'
    )
    if value is None:
        return 'browser'
    if value not in _EXECUTION_LOCATIONS:
        raise ValueError('Invalid stored execution location')
    return value


async def get_execution_location(conn=None) -> ExecutionLocation:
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
    if value not in _EXECUTION_LOCATIONS:
        raise ValueError('Invalid execution location')
    try:
        await ensure_schema()
        pool = await db.get_pool()
        if pool is None:
            raise RuntimeError('PostgreSQL is not configured')
        async with pool.acquire() as conn:
            async with conn.transaction():
                if value == 'intermediary':
                    await _upgrade_legacy_check(conn)
                await conn.execute("""INSERT INTO powerx_ai_execution_location_v1
                    (singleton, execution_location) VALUES (true, $1)
                    ON CONFLICT (singleton) DO UPDATE
                    SET execution_location = EXCLUDED.execution_location""", value)
    except Exception as exc:
        raise HTTPException(503, 'Execution settings database is unavailable.') from exc
