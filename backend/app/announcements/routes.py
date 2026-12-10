"""Persistent instance announcements, independent of the upstream news feed."""
from __future__ import annotations

import asyncio
import time
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field, field_validator

from app.auth import db
from app.auth.routes import require_admin, require_auth_enabled, require_secure_jwt_secret

router = APIRouter()
_schema_ready = False
_schema_lock = asyncio.Lock()
_cache_lock = asyncio.Lock()
_cache: dict[str, Any] = {"until": 0.0, "posts": [], "generation": 0}
_CACHE_SECONDS = 15
_FAILURE_SECONDS = 15


def postgres_configured() -> bool:
    try:
        return urlsplit(db.database_url()).scheme.lower() in ("postgres", "postgresql")
    except ValueError:
        return False


def require_postgres() -> None:
    if not postgres_configured():
        raise HTTPException(status_code=503, detail="Announcements are unavailable.")


def invalidate_cache() -> None:
    _cache["until"] = 0.0
    _cache["generation"] += 1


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
                await conn.execute("SELECT pg_advisory_xact_lock(hashtext('powerx_announcements_schema_v1'))")
                if await conn.fetchval("SELECT to_regclass('powerx_announcements') IS NULL"):
                    await conn.execute("""
                        CREATE TABLE powerx_announcements (
                            id BIGSERIAL PRIMARY KEY,
                            title VARCHAR(200) NOT NULL,
                            body TEXT NOT NULL,
                            author_id UUID NOT NULL,
                            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                        )
                    """)
                if await conn.fetchval("SELECT to_regclass('powerx_announcement_retractions') IS NULL"):
                    await conn.execute("""
                        CREATE TABLE powerx_announcement_retractions (
                            announcement_id BIGINT PRIMARY KEY REFERENCES powerx_announcements(id),
                            retracted_by UUID NOT NULL,
                            retracted_at TIMESTAMPTZ NOT NULL DEFAULT now()
                        )
                    """)
        _schema_ready = True


class AnnouncementBody(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    body: str = Field(min_length=1, max_length=10000)

    @field_validator("title", "body", mode="before")
    @classmethod
    def trim(cls, value: Any) -> Any:
        return value.strip() if isinstance(value, str) else value


def public_post(row: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(row["id"]), "title": row["title"], "body": row["body"],
            "created_at": row["created_at"].isoformat()}


@router.get("")
async def list_announcements() -> list[dict[str, Any]]:
    # The optional public feed must never break the editor or expose DB errors.
    if not postgres_configured():
        return []
    if time.monotonic() < _cache["until"]:
        return _cache["posts"]
    async with _cache_lock:
        if time.monotonic() < _cache["until"]:
            return _cache["posts"]
        # Retry one invalidated read; if writes keep racing us, fail closed
        # rather than return a snapshot that may contain a retracted post.
        for _ in range(2):
            generation = _cache["generation"]
            try:
                await ensure_schema()
                rows = await db.fetch_all(
                    "SELECT a.id, a.title, LEFT(a.body, 10000) AS body, a.created_at "
                    "FROM powerx_announcements a WHERE NOT EXISTS "
                    "(SELECT 1 FROM powerx_announcement_retractions r WHERE r.announcement_id = a.id) "
                    "ORDER BY a.id DESC LIMIT 20"
                )
                posts = [public_post(row) for row in rows]
            except Exception:
                # Negative cache prevents anonymous traffic hammering an unavailable DB.
                if generation == _cache["generation"]:
                    _cache.update(posts=[], until=time.monotonic() + _FAILURE_SECONDS)
                return []
            if generation == _cache["generation"]:
                _cache.update(posts=posts, until=time.monotonic() + _CACHE_SECONDS)
                return posts
        return []


@router.post("", status_code=201, dependencies=[Depends(require_secure_jwt_secret), Depends(require_auth_enabled), Depends(require_postgres)])
async def post_announcement(
    body: AnnouncementBody, admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    try:
        await ensure_schema()
        row = await db.fetch_one(
            "INSERT INTO powerx_announcements (title, body, author_id) VALUES ($1, $2, $3::uuid) "
            "RETURNING id, title, body, created_at", body.title, body.body, admin["id"],
        )
    except Exception:
        raise HTTPException(status_code=503, detail="Announcements are unavailable.") from None
    invalidate_cache()
    return public_post(row)


@router.delete("/{announcement_id}", status_code=204, response_class=Response,
               dependencies=[Depends(require_secure_jwt_secret), Depends(require_auth_enabled), Depends(require_postgres)])
async def retract_announcement(announcement_id: int, admin: dict[str, Any] = Depends(require_admin)) -> Response:
    try:
        await ensure_schema()
        row = await db.fetch_one(
            "INSERT INTO powerx_announcement_retractions (announcement_id, retracted_by) "
            "SELECT id, $2::uuid FROM powerx_announcements WHERE id = $1 "
            "ON CONFLICT DO NOTHING RETURNING announcement_id", announcement_id, admin["id"],
        )
    except Exception:
        raise HTTPException(status_code=503, detail="Announcements are unavailable.") from None
    if not row:
        raise HTTPException(status_code=404, detail="Announcement not found or already retracted.")
    invalidate_cache()
    return Response(status_code=204)
