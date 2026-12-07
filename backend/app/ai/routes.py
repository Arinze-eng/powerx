"""HTTP routes: admin config (/api/admin) and the assistant (/api/assistant)."""

from __future__ import annotations

import json
import time
from typing import Any, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationError

from app.ai import auth, client as client_mod, context as context_mod, limits
from app.ai.pool import KeyPool
from app.ai.ratelimit import SlidingWindowLimiter, client_ip
from app.ai.service import AIUnavailable, AIUpstreamRejected, get_service
from app.ai.tools import tools_for_mode
from app.auth.routes import require_auth_enabled, require_user
from app.billing import service as billing_service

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


class KeyTestBody(BaseModel):
    """Optional knobs for a test call. All default to a tiny smoke test."""

    prompt: str | None = Field(default=None, max_length=2000)
    max_tokens: int | None = Field(default=None, ge=1, le=2048)


def _test_prompt(body: KeyTestBody | None) -> tuple[str, int]:
    prompt = (body.prompt or "").strip() if body else ""
    if not prompt:
        prompt = "Reply with the single word: ok"
    max_tokens = (body.max_tokens if body and body.max_tokens else None) or 32
    return prompt, max_tokens


async def _run_test(service, ref, model: str, prompt: str, max_tokens: int) -> dict[str, Any]:
    """One completion on one key. Returns a result dict; never raises upstream errors."""
    started = time.perf_counter()
    try:
        data = await client_mod.chat_completion(
            ref,
            model,
            [{"role": "user", "content": prompt}],
            None,
            http=service.http,
            max_tokens=max_tokens,
        )
    except client_mod.UpstreamRequestError as exc:
        return {"ok": False, "status": exc.status, "detail": exc.detail, "latency_ms": _ms(started)}
    except client_mod.UpstreamError as exc:
        return {"ok": False, "status": exc.status or 0, "detail": exc.reason, "latency_ms": _ms(started)}
    reply = ""
    try:
        reply = str((data["choices"][0].get("message") or {}).get("content") or "")
    except (KeyError, IndexError, TypeError, AttributeError):
        reply = ""
    return {
        "ok": True,
        "status": 200,
        "detail": "Key accepted.",
        "reply": reply[:500],
        "model": model,
        "endpoint": ref.endpoint_name,
        "latency_ms": _ms(started),
    }


def _ms(started: float) -> int:
    return int((time.perf_counter() - started) * 1000)


@admin_router.post("/keys/{key_id}/test", dependencies=[Depends(require_admin)])
async def admin_test_key(key_id: int, body: KeyTestBody | None = None) -> dict[str, Any]:
    """Send one tiny request through this key. Does not touch the pool."""
    service = get_service()
    settings = service.store.get_settings()
    model = str(settings.get("model") or "").strip()
    if not model:
        raise HTTPException(status_code=422, detail="Set a model id first.")
    ref = next((r for r in service.store.active_keys() if r.key_id == key_id), None)
    if ref is None:
        raise HTTPException(status_code=404, detail="Key not found or disabled.")
    prompt, max_tokens = _test_prompt(body)
    return await _run_test(service, ref, model, prompt, max_tokens)


@admin_router.post("/test", dependencies=[Depends(require_admin)])
async def admin_test_model(body: KeyTestBody | None = None) -> dict[str, Any]:
    """Test the whole configuration end to end: model id + the first usable key.

    A green result here means the assistant will answer, because it takes the
    same path `/api/assistant/complete` takes. Reports the model, endpoint,
    latency and reply text so the operator can tell a wrong model id from a
    dead key at a glance.
    """
    service = get_service()
    settings = service.store.get_settings()
    model = str(settings.get("model") or "").strip()
    if not model:
        return {"ok": False, "status": 422, "detail": "No model id configured. Save a model first.", "latency_ms": 0}
    candidates = service.store.active_keys()
    if not candidates:
        return {"ok": False, "status": 422, "detail": "No enabled API keys. Add a key to an endpoint first.", "latency_ms": 0}
    if len(candidates) > 1:
        return await _test_every_key(service, settings, model, body, candidates)
    prompt, max_tokens = _test_prompt(body)
    ref = service.pool.pick(candidates) or candidates[0]
    return await _run_test(service, ref, model, prompt, max_tokens)


async def _test_every_key(service, settings, model: str, body, candidates) -> dict[str, Any]:
    """Several keys: test them all and report a per-key breakdown."""
    prompt, max_tokens = _test_prompt(body)
    results = [await _run_test(service, ref, model, prompt, max_tokens) for ref in candidates]
    working = [r for r in results if r.get("ok")]
    first = working[0] if working else results[0]
    out = dict(first)
    out["ok"] = bool(working)
    out["detail"] = (
        f"{len(working)}/{len(results)} keys answered."
        if working
        else f"None of the {len(results)} keys answered."
    )
    out["keys"] = [
        {
            "endpoint": r.get("endpoint", ""),
            "ok": bool(r.get("ok")),
            "status": r.get("status"),
            "detail": r.get("detail"),
            "latency_ms": r.get("latency_ms"),
        }
        for r in results
    ]
    return out


# ── assistant ──────────────────────────────────────────────────────────────

_ROLES = {"user", "assistant", "tool"}

_MODE_INSTRUCTIONS = {
    "act": (
        "You can change the project and drive the simulator with the provided tools. "
        "Read a file before you edit it. Make changes in small steps, check results "
        "(compile errors, serial output), and then tell the user what you changed. "
        "When asked to build a circuit, inspect list_boards and list_parts first. "
        "If the requested board is not already present, place it with add_board and "
        "make it active with set_active_board. Place parts with add_component, connect "
        "the actual board/component pins with add_wire, then compile and run when asked. "
        "Use move_board, remove_board and set_active_board to manage board instances. "
        "While a sketch is running, use control_button to press or release a pushbutton "
        "and read_serial to inspect the firmware response."
    ),
    "draw": (
        "Build the requested circuit on the canvas and, when it is meant to work or be "
        "demonstrated, run it in the simulator. Call list_boards and list_parts to confirm "
        "available ids. Add a missing board with add_board, make it active with "
        "set_active_board, place parts with add_component and connect the actual pins with "
        "add_wire. For a working/demo request, write or update the active board's sketch "
        "with write_file so it produces the requested behavior (for example, blink an LED "
        "or drive a motor output), then call compile and start_simulation in that order. "
        "Check compile errors and read_serial when useful; leave a successful simulation "
        "running so the user can see the result. If compile or startup fails, diagnose and "
        "report the real failure rather than claiming the circuit works. For a request to "
        "draw only, do not invent firmware or start a simulation."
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
    mode: Literal["act", "suggest", "draw"] = "suggest"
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


@assistant_router.post("/complete", dependencies=[Depends(require_auth_enabled)])
async def assistant_complete(
    request: Request,
    user: dict[str, Any] = Depends(require_user),
) -> JSONResponse:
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
        charge_reference, _balance_after_charge = await billing_service.charge_ai_call(user["id"])
    except ValueError as exc:
        return JSONResponse(status_code=402, content={"detail": str(exc)})
    except RuntimeError as exc:
        return JSONResponse(status_code=503, content={"detail": "Credits are not available."})

    try:
        data = await service.complete([system, *messages], tools_for_mode(body.mode))
    except AIUnavailable as exc:
        await billing_service.refund_ai_call(user["id"], charge_reference)
        headers = {"Retry-After": str(int(exc.retry_after) + 1)} if exc.retry_after else None
        return JSONResponse(status_code=503, content={"detail": exc.message}, headers=headers)
    except AIUpstreamRejected as exc:
        await billing_service.refund_ai_call(user["id"], charge_reference)
        return JSONResponse(
            status_code=502,
            content={"detail": f"The model rejected the request ({exc.status}): {exc.detail}"},
        )
    except Exception:
        await billing_service.refund_ai_call(user["id"], charge_reference)
        raise

    choice = data["choices"][0]
    message = _clean_message(choice.get("message") or {})
    return JSONResponse(
        content={
            "message": message,
            "finish_reason": choice.get("finish_reason"),
            "mode": body.mode,
        }
    )
