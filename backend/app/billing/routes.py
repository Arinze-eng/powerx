"""Credit balance and Flutterwave webhook routes."""
from __future__ import annotations

import logging
from typing import Any

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel, Field

from app.auth.routes import require_admin, require_auth_enabled, require_user
from app.billing import service

router = APIRouter()
logger = logging.getLogger(__name__)


class GrantBody(BaseModel):
    credits: int = Field(gt=0, le=1_000_000)
    note: str = Field(default="", max_length=240)


class DailyFreeBody(BaseModel):
    credits: int = Field(ge=0, le=service.MAX_DAILY_FREE_CREDITS)


@router.get("/credits/packs")
async def credit_packs() -> dict[str, Any]:
    return {
        "currency": "NGN",
        "paymentUrl": service.PAYMENT_URL,
        "packs": [
            {"id": pack_id, **pack}
            for pack_id, pack in service.PACKS.items()
        ],
    }


@router.get("/credits/me", dependencies=[Depends(require_auth_enabled)])
async def my_credits(user: dict[str, Any] = Depends(require_user)) -> dict[str, Any]:
    try:
        return await service.wallet(user["id"])
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="Credits are not available.") from exc
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="Account not found.") from exc


@router.post("/payments/flutterwave/webhook")
async def flutterwave_webhook(
    request: Request,
    signature: str | None = Header(default=None, alias="verif-hash"),
) -> dict[str, bool]:
    if not service.check_webhook_signature(signature):
        raise HTTPException(status_code=401, detail="Invalid webhook signature")
    try:
        event = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid webhook payload") from exc
    if not isinstance(event, dict) or event.get("event") != "charge.completed":
        return {"ok": True}
    data = event.get("data")
    if not isinstance(data, dict) or not data.get("id"):
        return {"ok": True}
    try:
        verified = await service.verify_flutterwave(str(data["id"]))
        result = await service.credit_verified_transaction(verified)
        if result.get("status") == "rejected":
            logger.warning("Flutterwave transaction rejected by credit policy: %s", result.get("reason"))
    except (httpx.HTTPError, ValueError, RuntimeError) as exc:
        logger.exception("Flutterwave verification temporarily failed")
        raise HTTPException(status_code=503, detail="Payment verification temporarily unavailable") from exc
    except Exception as exc:
        logger.exception("Could not process verified Flutterwave payment")
        raise HTTPException(status_code=503, detail="Payment processing temporarily unavailable") from exc
    return {"ok": True}


@router.get("/admin/credits/payments", dependencies=[Depends(require_auth_enabled)])
async def admin_payments(_admin: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    rows = await service.admin_payments()
    return {"payments": [
        {
            "transactionId": row["transaction_id"],
            "reference": row["tx_ref"],
            "email": row["payer_email"],
            "name": row["user_name"],
            "amountNgn": int(row["amount_ngn"]),
            "credits": int(row["credits"]),
            "status": row["status"],
            "createdAt": row["created_at"].isoformat() if row["created_at"] else None,
        }
        for row in rows
    ]}


@router.get("/admin/credits/daily-free", dependencies=[Depends(require_auth_enabled)])
async def admin_get_daily_free(_admin: dict[str, Any] = Depends(require_admin)) -> dict[str, int]:
    try:
        return {"dailyFreeCredits": await service.daily_free_quota()}
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="Credits are not available.") from exc


@router.put("/admin/credits/daily-free", dependencies=[Depends(require_auth_enabled)])
async def admin_set_daily_free(
    body: DailyFreeBody,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, int]:
    try:
        credits = await service.set_daily_free_quota(body.credits, admin["id"])
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="Credits are not available.") from exc
    return {"dailyFreeCredits": credits}


@router.post("/admin/credits/users/{user_id}/grant", dependencies=[Depends(require_auth_enabled)])
async def admin_grant_credits(
    user_id: str,
    body: GrantBody,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, int]:
    try:
        credits = await service.grant(user_id, body.credits, body.note.strip(), admin["id"])
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="User not found.") from exc
    return {"credits": credits}
