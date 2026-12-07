"""HTTP routes: admin config (/api/admin) and the assistant (/api/assistant)."""

from __future__ import annotations

import json
from typing import Any, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationError

from app.ai import auth, client as client_mod, context as context_mod, limits
from app.ai.pool import KeyPool
from app.ai.ratelimit import SlidingWindowLimiter, client_ip
from app.ai.service import AIUnavailable, AIUpstreamRejected, get_service
from app.ai.tools import tools_for_mode

admin_router = APIRouter()
assistant_router = APIRouter()

_login_limiter = SlidingWindowLimiter()
_assistant_limiter = SlidingWindowLimiter()
_LOGIN_LIMIT = 10
_LOGIN_WINDOW_S = 600.0


# ── admin ──────────────────────────────────────────────────────────────────


def require_admin(authorization: str | None = Header(default=None)) -> None:
    if not auth.admin_configured():
        raise HTTPException(
            status_code=503,
            detail="Admin is not configured on this server (ADMIN_PASSWORD is unset).",
        )
    token = ""
    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
    if not auth.verify_token(token):
        raise HTTPException(status_code=401, detail="Admin sign-in required.")


class LoginBody(BaseModel):
    password: str = Field(max_length=500)


class SettingsBody(BaseModel):
    model: str | None = Field(default=None, max_length=200)
    system_prompt: str | None = Field(default=None, max_length=8000)
    rate_limit_per_minute: int | None = Field(default=None, ge=1, le=10_000)


class EndpointCreate(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    base_url: str = Field(min_length=8, max_length=300)


class EndpointPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=80)
    base_url: str | None = Field(default=None, min_length=8, max_length=300)
    enabled: bool | None = None


class KeyCreate(BaseModel):
    key: str = Field(min_length=8, max_length=500)
    label: str = Field(default="", max_length=80)


class KeyPatch(BaseModel):
    label: str | None = Field(default=None, max_length=80)
    enabled: bool | None = None


def _normalise_base_url(url: str) -> str:
    url = url.strip().rstrip("/")
    if not (url.startswith("https://") or url.startswith("http://")):
        raise HTTPException(status_code=422, detail="Base URL must start with https:// or http://")
    return url


def _config_view(service) -> dict[str, Any]:
    pool: KeyPool = service.pool
    endpoints = service.store.list_endpoints()
    for ep in endpoints:
        for key in ep["keys"]:
            remaining = pool.cooldown_remaining(key["id"])
            key["cooldown_s"] = round(remaining, 1)
            key["last_error"] = pool.last_error(key["id"]) if remaining > 0 else None
    return {
        "settings": service.store.get_settings(),
        "endpoints": endpoints,
        "context_sources": context_mod.registered_sources(),
    }


@admin_router.post("/login")
async def admin_login(body: LoginBody, request: Request) -> dict[str, Any]:
    if not auth.admin_configured():
        raise HTTPException(status_code=503, detail="Admin is not configured on this server (ADMIN_PASSWORD is unset).")
    ip = client_ip(request)
    wait = _login_limiter.check(ip, _LOGIN_LIMIT, _LOGIN_WINDOW_S)
    if wait is not None:
        raise HTTPException(status_code=429, detail="Too many sign-in attempts. Try again later.")
    if not auth.check_password(body.password):
        raise HTTPException(status_code=401, detail="Wrong password.")
    return {"token": auth.issue_token(), "expires_in": auth.TOKEN_TTL_S}


@admin_router.get("/session", dependencies=[Depends(require_admin)])
async def admin_session() -> dict[str, bool]:
    return {"ok": True}


@admin_router.get("/config", dependencies=[Depends(require_admin)])
async def admin_config() -> dict[str, Any]:
    return _config_view(get_service())


@admin_router.put("/settings", dependencies=[Depends(require_admin)])
async def admin_settings(body: SettingsBody) -> dict[str, Any]:
    service = get_service()
    values = {k: v for k, v in body.model_dump().items() if v is not None}
    if "model" in values:
        values["model"] = values["model"].strip()
    service.store.update_settings(values)
    return _config_view(service)


@admin_router.post("/endpoints", dependencies=[Depends(require_admin)])
async def admin_create_endpoint(body: EndpointCreate) -> dict[str, Any]:
    service = get_service()
    service.store.create_endpoint(body.name.strip(), _normalise_base_url(body.base_url))
    return _config_view(service)


@admin_router.patch("/endpoints/{endpoint_id}", dependencies=[Depends(require_admin)])
async def admin_patch_endpoint(endpoint_id: int, body: EndpointPatch) -> dict[str, Any]:
    service = get_service()
    fields = body.model_dump(exclude_unset=True)
    if "base_url" in fields and fields["base_url"] is not None:
        fields["base_url"] = _normalise_base_url(fields["base_url"])
    if "name" in fields and fields["name"] is not None:
        fields["name"] = fields["name"].strip()
    if not service.store.update_endpoint(endpoint_id, fields):
        raise HTTPException(status_code=404, detail="Endpoint not found.")
    return _config_view(service)


@admin_router.delete("/endpoints/{endpoint_id}", dependencies=[Depends(require_admin)])
async def admin_delete_endpoint(endpoint_id: int) -> dict[str, Any]:
    service = get_service()
    key_ids = [k["id"] for ep in service.store.list_endpoints() if ep["id"] == endpoint_id for k in ep["keys"]]
    if not service.store.delete_endpoint(endpoint_id):
        raise HTTPException(status_code=404, detail="Endpoint not found.")
    service.pool.forget(key_ids)
    return _config_view(service)


@admin_router.post("/endpoints/{endpoint_id}/keys", dependencies=[Depends(require_admin)])
async def admin_create_key(endpoint_id: int, body: KeyCreate) -> dict[str, Any]:
    service = get_service()
    if not service.store.endpoint_exists(endpoint_id):
        raise HTTPException(status_code=404, detail="Endpoint not found.")
    service.store.create_key(endpoint_id, body.key.strip(), body.label.strip())
    return _config_view(service)


@admin_router.patch("/keys/{key_id}", dependencies=[Depends(require_admin)])
async def admin_patch_key(key_id: int, body: KeyPatch) -> dict[str, Any]:
    service = get_service()
    fields = body.model_dump(exclude_unset=True)
    if "label" in fields and fields["label"] is not None:
        fields["label"] = fields["label"].strip()
    if not service.store.update_key(key_id, fields):
        raise HTTPException(status_code=404, detail="Key not found.")
    if fields.get("enabled") is False:
        service.pool.forget([key_id])
    return _config_view(service)


@admin_router.delete("/keys/{key_id}", dependencies=[Depends(require_admin)])
async def admin_delete_key(key_id: int) -> dict[str, Any]:
    service = get_service()
    if not service.store.delete_key(key_id):
        raise HTTPException(status_code=404, detail="Key not found.")
    service.pool.forget([key_id])
    return _config_view(service)


@admin_router.post("/keys/{key_id}/test", dependencies=[Depends(require_admin)])
async def admin_test_key(key_id: int) -> dict[str, Any]:
    """Send one tiny request through this key. Does not touch the pool."""
    service = get_service()
    settings = service.store.get_settings()
    model = str(settings.get("model") or "").strip()
    if not model:
        raise HTTPException(status_code=422, detail="Set a model id first.")
    ref = next((r for r in service.store.active_keys() if r.key_id == key_id), None)
    if ref is None:
        raise HTTPException(status_code=404, detail="Key not found or disabled.")
    try:
        await client_mod.chat_completion(
            ref,
            model,
            [{"role": "user", "content": "Reply with the word ok."}],
            None,
            http=service.http,
            max_tokens=8,
        )
    except client_mod.UpstreamRequestError as exc:
        return {"ok": False, "status": exc.status, "detail": exc.detail}
    except client_mod.UpstreamError as exc:
        return {"ok": False, "status": exc.status, "detail": exc.reason}
    return {"ok": True, "status": 200, "detail": "Key accepted."}


# ── assistant ──────────────────────────────────────────────────────────────

_ROLES = {"user", "assistant", "tool"}

_MODE_INSTRUCTIONS = {
    "act": (
        "You can change the project and drive the simulator with the provided tools. "
        "Read a file before you edit it. Make changes in small steps, check results "
        "(compile errors, serial output), and then tell the user what you changed."
    ),
    "suggest": (
        "Do not call tools. Answer in text. When you propose a complete file, put the "
        "file path on the line directly above a fenced code block, in the form "
        "`File: <path>`, so the user can apply it."
    ),
}


class _Message(BaseModel):
    # "system" is accepted here only so it can be dropped: the server owns the system prompt.
    role: Literal["system", "user", "assistant", "tool"]
    content: str | None = None
    tool_calls: list[dict[str, Any]] | None = None
    tool_call_id: str | None = None
    name: str | None = None


class AssistantBody(BaseModel):
    mode: Literal["act", "suggest"] = "suggest"
    messages: list[_Message] = Field(min_length=1, max_length=limits.MAX_MESSAGES)
    context: dict[str, Any] = Field(default_factory=dict)


def _sanitise_messages(messages: list[_Message]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    total = 0
    for m in messages:
        if m.role == "system":
            continue
        content = m.content or ""
        if len(content) > limits.MAX_MESSAGE_CHARS:
            raise HTTPException(status_code=413, detail="A message is too long.")
        total += len(content)
        item: dict[str, Any] = {"role": m.role, "content": content}
        if m.role == "assistant" and m.tool_calls:
            item["tool_calls"] = m.tool_calls[: limits.MAX_TOOL_CALLS_PER_TURN]
            if not content:
                item["content"] = None
        if m.role == "tool":
            if not m.tool_call_id:
                raise HTTPException(status_code=422, detail="Tool messages need tool_call_id.")
            item["tool_call_id"] = m.tool_call_id
        out.append(item)
    if total > limits.MAX_TOTAL_CHARS:
        raise HTTPException(status_code=413, detail="The conversation is too long. Start a new chat.")
    return out


def _build_system(settings: dict[str, Any], mode: str, context: dict[str, Any]) -> str:
    parts = [str(settings.get("system_prompt") or "").strip(), _MODE_INSTRUCTIONS[mode]]
    rendered = context_mod.render_context(context)
    if rendered:
        parts.append("Context (what the user currently has open):\n\n" + rendered)
    return "\n\n".join(p for p in parts if p)


def _clean_message(msg: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {"role": "assistant", "content": msg.get("content")}
    if msg.get("tool_calls"):
        out["tool_calls"] = msg["tool_calls"]
    return out


@assistant_router.post("/complete")
async def assistant_complete(request: Request) -> JSONResponse:
    raw = await request.body()
    if len(raw) > limits.MAX_BODY_BYTES:
        raise HTTPException(status_code=413, detail="Request is too large.")
    try:
        body = AssistantBody.model_validate(json.loads(raw or b"{}"))
    except (ValueError, ValidationError) as exc:
        raise HTTPException(status_code=422, detail=f"Invalid request: {exc.__class__.__name__}") from exc

    service = get_service()
    limit = int(service.store.get_settings().get("rate_limit_per_minute") or 0)
    wait = _assistant_limiter.check(client_ip(request), limit, 60.0)
    if wait is not None:
        return JSONResponse(
            status_code=429,
            content={"detail": "Too many assistant requests. Wait a moment and try again."},
            headers={"Retry-After": str(int(wait) + 1)},
        )

    settings = service.store.get_settings()
    if not str(settings.get("model") or "").strip():
        return JSONResponse(status_code=503, content={"detail": "The assistant has no model configured yet."})

    messages = _sanitise_messages(body.messages)
    if not messages:
        raise HTTPException(status_code=422, detail="No user messages.")
    if messages[-1]["role"] == "assistant":
        raise HTTPException(status_code=422, detail="Last message must be from the user or a tool.")
    system = {"role": "system", "content": _build_system(settings, body.mode, body.context)}

    try:
        data = await service.complete([system, *messages], tools_for_mode(body.mode))
    except AIUnavailable as exc:
        headers = {"Retry-After": str(int(exc.retry_after) + 1)} if exc.retry_after else None
        return JSONResponse(status_code=503, content={"detail": exc.message}, headers=headers)
    except AIUpstreamRejected as exc:
        return JSONResponse(
            status_code=502,
            content={"detail": f"The model rejected the request ({exc.status}): {exc.detail}"},
        )

    choice = data["choices"][0]
    message = _clean_message(choice.get("message") or {})
    return JSONResponse(
        content={
            "message": message,
            "finish_reason": choice.get("finish_reason"),
            "mode": body.mode,
        }
    )
