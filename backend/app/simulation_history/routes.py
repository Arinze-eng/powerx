"""Authenticated API endpoints for saved simulation history."""
from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator

from app.auth.routes import require_auth_enabled, require_user
from app.simulation_history import service

router = APIRouter()


class CreateHistoryBody(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    board_type: str = Field(min_length=1, max_length=80)
    snapshot: dict[str, Any]

    @field_validator("name", "board_type")
    @classmethod
    def _trim_label(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("A non-empty label is required")
        return value


@router.post("/simulation-history", dependencies=[Depends(require_auth_enabled)])
async def create_history(
    body: CreateHistoryBody,
    user: dict[str, Any] = Depends(require_user),
) -> dict[str, Any]:
    try:
        return await service.create(user["id"], body.name.strip(), body.board_type.strip(), body.snapshot)
    except ValueError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from exc


@router.get("/simulation-history", dependencies=[Depends(require_auth_enabled)])
async def list_history(
    limit: int = Query(default=30, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    user: dict[str, Any] = Depends(require_user),
) -> dict[str, Any]:
    items, has_more = await service.list_for_user(user["id"], limit, offset)
    return {"items": items, "hasMore": has_more}


@router.get("/simulation-history/{entry_id}", dependencies=[Depends(require_auth_enabled)])
async def get_history(
    entry_id: UUID,
    user: dict[str, Any] = Depends(require_user),
) -> dict[str, Any]:
    entry = await service.get_for_user(user["id"], entry_id)
    if not entry:
        raise HTTPException(status_code=404, detail="Simulation history item not found")
    return entry


@router.delete("/simulation-history/{entry_id}", dependencies=[Depends(require_auth_enabled)])
async def delete_history(
    entry_id: UUID,
    user: dict[str, Any] = Depends(require_user),
) -> dict[str, bool]:
    deleted = await service.delete_for_user(user["id"], entry_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Simulation history item not found")
    return {"deleted": True}
