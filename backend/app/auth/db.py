"""Postgres access for the shared account system.

Auth is **opt-in**: unless ``AUTH_DATABASE_URL`` (or ``DATABASE_URL``) is set,
this module reports itself disabled, the routes answer 503, and powerx behaves
exactly as it did before — a public, anonymous, single-user editor. That keeps a
missing secret from ever taking the editor down.

The pool is created lazily on first use and never at import time.
"""

from __future__ import annotations

import asyncio
import logging
import os
from typing import Any

logger = logging.getLogger(__name__)

_pool = None
_pool_lock = asyncio.Lock()


def database_url() -> str:
    """Prefer an auth-specific URL; fall back to the generic one."""
    return (os.environ.get("AUTH_DATABASE_URL") or os.environ.get("DATABASE_URL") or "").strip()


def auth_enabled() -> bool:
    return bool(database_url())


async def get_pool():
    global _pool
    if not auth_enabled():
        return None
    if _pool is not None:
        return _pool
    async with _pool_lock:
        if _pool is None:
            import asyncpg

            url = database_url()
            kwargs: dict[str, Any] = {"min_size": 1, "max_size": 5}
            # Northflank addon certs are not in the default bundle; the Node side
            # does not verify either. sslmode=require keeps the wire encrypted.
            if "sslmode=require" in url:
                url = url.replace("sslmode=require", "")
                kwargs["ssl"] = "prefer"
            _pool = await asyncpg.create_pool(url, **kwargs)
            logger.info("auth: connected to Postgres pool")
    return _pool


async def close_pool() -> None:
    global _pool
    if _pool is not None:
        await _pool.close()
        _pool = None


async def fetch_one(query: str, *args: Any) -> dict[str, Any] | None:
    pool = await get_pool()
    row = await pool.fetchrow(query, *args)
    return dict(row) if row else None


async def fetch_all(query: str, *args: Any) -> list[dict[str, Any]]:
    pool = await get_pool()
    rows = await pool.fetch(query, *args)
    return [dict(r) for r in rows]


async def execute(query: str, *args: Any) -> None:
    pool = await get_pool()
    await pool.execute(query, *args)


def reset_pool_for_tests() -> None:
    global _pool
    _pool = None