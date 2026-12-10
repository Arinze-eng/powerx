"""Durable ESP32 compiler selection. The legacy `browser` value means GitHub Actions."""
from __future__ import annotations

import asyncio

from fastapi import HTTPException

from app.auth import db
from app.services import github_actions_compile

_schema_ready = False
_schema_lock = asyncio.Lock()


async def _create_schema(conn) -> None:
    await conn.execute("SELECT pg_advisory_xact_lock(hashtext('powerx_compiler_location_schema_v1'))")
    if await conn.fetchval("SELECT to_regclass('powerx_compiler_location_v1') IS NULL"):
        await conn.execute("""CREATE TABLE powerx_compiler_location_v1 (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            compiler_location text NOT NULL CHECK (compiler_location IN ('server', 'browser'))
        )""")


async def ensure_schema() -> None:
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


async def get_compiler_location() -> str:
    try:
        await ensure_schema()
        pool = await db.get_pool()
        if pool is None:
            raise RuntimeError('PostgreSQL is not configured')
        async with pool.acquire() as conn:
            value = await conn.fetchval(
                'SELECT compiler_location FROM powerx_compiler_location_v1 WHERE singleton = true'
            )
        if value is None:
            return 'server'
        if value not in ('server', 'browser'):
            raise HTTPException(503, 'Stored compiler setting is not available in this build.')
        # Do not silently fall back to local builds when a configured remote
        # route becomes unavailable. Admission returns a configuration error.
        return value
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503, 'Compiler settings database is unavailable.') from exc


async def esp32_compile_location() -> str:
    """The location that governs ESP32 compile admission. Fails closed.

    Without PostgreSQL (auth disabled) no setting can be stored, so the
    server path applies. Any other failure to read the setting is a 503.
    """
    try:
        pool = await db.get_pool()
    except Exception as exc:
        raise HTTPException(503, 'Compiler settings database is unavailable.') from exc
    if pool is None:
        return 'server'
    return await get_compiler_location()


async def set_compiler_location(value: str) -> None:
    if value == 'browser':
        if not github_actions_compile.enabled():
            raise HTTPException(409, 'ESP32 GitHub Actions compilation is not configured on this server.')
    elif value != 'server':
        raise ValueError('Invalid compiler location')
    try:
        await ensure_schema()
        pool = await db.get_pool()
        if pool is None:
            raise RuntimeError('PostgreSQL is not configured')
        async with pool.acquire() as conn:
            async with conn.transaction():
                await conn.execute("""INSERT INTO powerx_compiler_location_v1
                    (singleton, compiler_location) VALUES (true, $1)
                    ON CONFLICT (singleton) DO UPDATE
                    SET compiler_location = EXCLUDED.compiler_location""", value)
    except Exception as exc:
        raise HTTPException(503, 'Compiler settings database is unavailable.') from exc
