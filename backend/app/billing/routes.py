"""Credit balance and Flutterwave webhook routes."""
from __future__ import annotations

import logging
from typing import Any

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel, Field

from app.auth.routes import (require_admin, require_auth_enabled, require_user,
                             require_secure_jwt_secret, require_secure_jwt_for_esp32)
from app.billing import service

router = APIRouter()
logger = logging.getLogger(__name__)


class GrantBody(BaseModel):
    credits: int = Field(gt=0, le=1_000_000)
    note: str = Field(default="", max_length=240)


class DailyFreeBody(BaseModel):
    credits: int = Field(ge=0, le=service.MAX_DAILY_FREE_CREDITS)


class PaymentRequeryBody(BaseModel):
    transaction_id: str = Field(min_length=1, max_length=120, alias="transactionId")

    model_config = {"populate_by_name": True}


class EntitlementBody(BaseModel):
    note: str = Field(default="", max_length=240)


@router.get("/credits/packs")
async def credit_packs() -> dict[str, Any]:
    return {
        "currency": "NGN",
        "paymentUrl": service.PAYMENT_URL,
        "packs": [
            {"id": pack_id, **pack}
            for pack_id, pack in service.PACKS.items()
        ],
        "plans": [{
            "id": service.ESP32_PLAN_ID,
            "label": "ESP32 compilation (30 days)",
            "amount_ngn": service.ESP32_COMPILE_PRICE_NGN,
            "paymentUrl": service.PAYMENT_URL,
            "entitlements": [service.ESP32_ENTITLEMENT],
        }],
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


@router.post("/payments/flutterwave/requery", dependencies=[Depends(require_auth_enabled)])
async def requery_flutterwave_payment(
    body: PaymentRequeryBody,
    user: dict[str, Any] = Depends(require_user),
) -> dict[str, Any]:
    """Re-verify a provider transaction and apply it for this account only."""
    try:
        verified = await service.verify_flutterwave(body.transaction_id.strip())
        # Requery uses the bearer identity; webhook processing is separately
        # authenticated by its provider signature and remains independent.
        if service.is_esp32_plan_amount(verified.get("amount")):
            require_secure_jwt_secret()
        return await service.credit_verified_transaction(verified, expected_user_id=user["id"])
    except (httpx.HTTPError, ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=503, detail="Payment verification temporarily unavailable") from exc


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


@router.post("/admin/entitlements/esp32/all", dependencies=[Depends(require_secure_jwt_secret), Depends(require_auth_enabled)])
async def admin_grant_all_esp32(admin: dict[str, Any] = Depends(require_admin)) -> dict[str, int]:
    try:
        return {"changed": await service.set_all_esp32_access(True, admin["id"])}
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="Entitlements are not available.") from exc


@router.delete("/admin/entitlements/esp32/all", dependencies=[Depends(require_secure_jwt_secret), Depends(require_auth_enabled)])
async def admin_revoke_all_esp32(admin: dict[str, Any] = Depends(require_admin)) -> dict[str, int]:
    try:
        return {"changed": await service.set_all_esp32_access(False, admin["id"])}
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="Entitlements are not available.") from exc


@router.post("/admin/entitlements/users/{user_id}/esp32", dependencies=[Depends(require_secure_jwt_secret), Depends(require_auth_enabled)])
async def admin_grant_esp32(
    user_id: str,
    body: EntitlementBody,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool | str | None]:
    try:
        await service.grant_esp32_access(user_id, admin["id"], body.note.strip() or "Admin ESP32 access grant")
        status = await service.entitlement_status(user_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="User not found.") from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="Entitlements are not available.") from exc
    return {
        "esp32CompileAccess": status["active"],
        "esp32CompileExpiresAt": status["expiresAt"],
    }


@router.delete("/admin/entitlements/users/{user_id}/esp32", dependencies=[Depends(require_secure_jwt_secret), Depends(require_auth_enabled)])
async def admin_revoke_esp32(
    user_id: str,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool | str | None]:
    try:
        await service.revoke_esp32_access(user_id, admin["id"])
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="User not found.") from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="Entitlements are not available.") from exc
    return {"esp32CompileAccess": False, "esp32CompileExpiresAt": None}


# ── Generic entitlements ───────────────────────────────────────────────────
# The ESP32 routes above predate the second capability. These take the
# entitlement name in the path so a new one (server_task today, whatever comes
# next) needs no new route, no new frontend client method, and no new tests.


class EntitlementView(BaseModel):
    active: bool
    expiresAt: str | None = None
    source: str | None = None


def _check_entitlement_name(entitlement: str) -> None:
    if entitlement not in service.GRANTABLE_ENTITLEMENTS:
        raise HTTPException(
            status_code=404,
            detail=f"Unknown entitlement '{entitlement}'. Grantable: {', '.join(service.GRANTABLE_ENTITLEMENTS)}.",
        )


@router.get("/admin/entitlements/users/{user_id}", dependencies=[Depends(require_auth_enabled)])
async def admin_user_entitlements(
    user_id: str,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    try:
        return {"entitlements": await service.entitlements_for(user_id)}
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="Entitlements are not available.") from exc


@router.post("/admin/entitlements/users/{user_id}/{entitlement}", dependencies=[Depends(require_secure_jwt_for_esp32), Depends(require_auth_enabled)])
async def admin_grant_entitlement(
    user_id: str,
    entitlement: str,
    body: EntitlementBody,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Grant an entitlement for free — no payment, no credits.

    This is the admin entitlement grant switch (ESP32, or a legacy server-task grant). It
    grants a fresh 30-day window when access is inactive or expired. Repeated
    grants while access is active are no-ops. Changes are audited.
    """
    _check_entitlement_name(entitlement)
    try:
        await service.grant_entitlement(
            user_id, entitlement, admin["id"], body.note.strip() or f"Admin free grant: {entitlement}"
        )
        entitlements = await service.entitlements_for(user_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="User not found.") from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="Entitlements are not available.") from exc
    return {"entitlements": entitlements}


@router.delete("/admin/entitlements/users/{user_id}/{entitlement}", dependencies=[Depends(require_secure_jwt_for_esp32), Depends(require_auth_enabled)])
async def admin_revoke_entitlement(
    user_id: str,
    entitlement: str,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    _check_entitlement_name(entitlement)
    try:
        await service.revoke_entitlement(user_id, entitlement, admin["id"])
        entitlements = await service.entitlements_for(user_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="User not found.") from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="Entitlements are not available.") from exc
    return {"entitlements": entitlements}
