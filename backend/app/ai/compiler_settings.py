"""Independent durable compiler selection; this release only supports server.

Do not make browser availability an environment toggle. A future release must
first integrate and validate a browser compiler and add a build-time capability
shared by the backend and frontend before browser selection can be enabled.
"""
from __future__ import annotations

import asyncio

from fastapi import HTTPException

from app.auth import db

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
        if value != 'server':
            # Never report an unsupported persisted mode as active. This also
            # detects a row written by a newer/incompatible deployment.
            raise HTTPException(503, 'Stored browser compiler setting is not available in this build.')
        return value
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503, 'Compiler settings database is unavailable.') from exc


async def set_compiler_location(value: str) -> None:
    if value == 'browser':
        raise HTTPException(409, 'Browser compiler is not available in this build.')
    if value != 'server':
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
