"""HTTP routes: admin config (/api/admin) and the assistant (/api/assistant)."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
import time
import uuid
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationError, field_validator

from app.ai import auth, client as client_mod, compiler_settings, context as context_mod, execution_settings, limits
from app.ai.audit_budget import compact_legacy_audits, split_large_assistant_text
from app.ai.pool import KeyPool
from app.ai.ratelimit import SlidingWindowLimiter, client_ip
from app.ai.service import AIUnavailable, AIUpstreamRejected, get_service, has_images
from app.ai.store import KeyRef
from app.ai.tools import SKILL_TOOL_NAME, TOOL_NAMES, skill_read, tools_for_mode
from app.auth.routes import require_auth_enabled, require_user
from app.services import github_actions_compile
from app.services.raspberry_pi_compiler import raspberry_pi_compiler
from app.billing import service as billing_service

admin_router = APIRouter()
assistant_router = APIRouter()

logger = logging.getLogger(__name__)

_login_limiter = SlidingWindowLimiter()
_assistant_limiter = SlidingWindowLimiter()
_LOGIN_LIMIT = 10
_LOGIN_WINDOW_S = 600.0

SKILL_PATH = Path(__file__).resolve().parent / "skills" / "component_skill.txt"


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
    # Legacy single model id. Used only while no models are listed in the admin.
    model: str | None = Field(default=None, max_length=200)
    system_prompt: str | None = Field(default=None, max_length=8000)
    rate_limit_per_minute: int | None = Field(default=None, ge=1, le=10_000)
    execution_location: execution_settings.ExecutionLocation | None = None

    @field_validator("execution_location", mode="before")
    @classmethod
    def execution_location_must_not_be_null(cls, value: Any) -> Any:
        if value is None:
            raise ValueError("execution_location must be browser, server, or intermediary")
        return value


class CompilerSettingsBody(BaseModel):
    compiler_location: Literal["server", "browser"]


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


class ModelCreate(BaseModel):
    model_id: str = Field(min_length=1, max_length=200)
    # None means the model is offered on every endpoint.
    endpoint_id: int | None = None
    vision: bool = False
    reasoning: bool = False
    enabled: bool = True


class ModelPatch(BaseModel):
    # Send endpoint_id: null to make the model apply to every endpoint.
    model_id: str | None = Field(default=None, min_length=1, max_length=200)
    endpoint_id: int | None = None
    vision: bool | None = None
    reasoning: bool | None = None
    enabled: bool | None = None


def _normalise_base_url(url: str) -> str:
    url = url.strip().rstrip("/")
    if not (url.startswith("https://") or url.startswith("http://")):
        raise HTTPException(status_code=422, detail="Base URL must start with https:// or http://")
    return url


def _clean_model_id(value: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise HTTPException(status_code=422, detail="Model id is empty.")
    return cleaned


def _check_endpoint(service, endpoint_id: int | None) -> None:
    if endpoint_id is not None and not service.store.endpoint_exists(endpoint_id):
        raise HTTPException(status_code=422, detail="Endpoint not found.")


def _key_cooldown(service, key_id: int, model_ids: list[int]) -> tuple[float, str | None]:
    """A key is free as soon as one of its routes is free, so report the shortest wait."""
    if not model_ids:
        return 0.0, None
    pool: KeyPool = service.pool
    best = min(model_ids, key=lambda mid: pool.cooldown_remaining((mid, key_id)))
    remaining = pool.cooldown_remaining((best, key_id))
    return remaining, (pool.last_error((best, key_id)) if remaining > 0 else None)


async def _config_view(service) -> dict[str, Any]:
    location = await execution_settings.get_execution_location()
    store = service.store
    endpoints = store.list_endpoints()
    models = store.list_models()
    effective = store.effective_models()
    for ep in endpoints:
        model_ids = [m.id for m in effective if m.endpoint_id is None or m.endpoint_id == ep["id"]]
        for key in ep["keys"]:
            remaining, error = _key_cooldown(service, key["id"], model_ids)
            key["cooldown_s"] = round(remaining, 1)
            key["last_error"] = error
    legacy = store.legacy_model()
    return {
        "settings": {**store.get_settings(), "execution_location": location},
        "endpoints": endpoints,
        "models": models,
        # The single model id from before the models list. It serves requests only while the list is empty.
        "legacy_model": {"model_id": legacy, "in_use": bool(legacy) and not models},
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
    return await _config_view(get_service())


@admin_router.put("/settings", dependencies=[Depends(require_admin)])
async def admin_settings(body: SettingsBody) -> dict[str, Any]:
    service = get_service()
    values = {k: v for k, v in body.model_dump().items() if v is not None}
    if "model" in values:
        values["model"] = values["model"].strip()
    location = values.pop("execution_location", None)
    # Check or write PostgreSQL before changing unrelated SQLite settings.
    if location is None:
        await execution_settings.get_execution_location()
    else:
        await execution_settings.set_execution_location(location)
    service.store.update_settings(values)
    return await _config_view(service)


@admin_router.get("/compiler-settings", dependencies=[Depends(require_admin)])
async def admin_get_compiler_settings() -> dict[str, Any]:
    return {"compiler_location": await compiler_settings.get_compiler_location(),
            # Compatibility field: this setting controls remote Actions, not the downloadable bundle.
            "browser_available": github_actions_compile.enabled(),
            "raspberry_pi_actions_configured": raspberry_pi_compiler.configured}


@admin_router.put("/compiler-settings", dependencies=[Depends(require_admin)])
async def admin_put_compiler_settings(body: CompilerSettingsBody) -> dict[str, Any]:
    await compiler_settings.set_compiler_location(body.compiler_location)
    return await admin_get_compiler_settings()


@admin_router.post("/endpoints", dependencies=[Depends(require_admin)])
async def admin_create_endpoint(body: EndpointCreate) -> dict[str, Any]:
    await execution_settings.get_execution_location()
    service = get_service()
    service.store.create_endpoint(body.name.strip(), _normalise_base_url(body.base_url))
    return await _config_view(service)


@admin_router.get("/endpoints/{endpoint_id}/models", dependencies=[Depends(require_admin)])
async def admin_list_endpoint_models(endpoint_id: int) -> dict[str, list[str]]:
    """Load model IDs from one configured OpenAI-compatible endpoint."""
    service = get_service()
    if not service.store.endpoint_exists(endpoint_id):
        raise HTTPException(status_code=404, detail="Endpoint not found.")
    refs = [key for key in service.store.active_keys() if key.endpoint_id == endpoint_id]
    if not refs:
        raise HTTPException(status_code=422, detail="Add an enabled API key to this endpoint first.")

    failures: list[str] = []
    for ref in refs:
        try:
            models = await client_mod.list_models(ref, http=service.http)
            return {"models": models}
        except client_mod.UpstreamRequestError as exc:
            failures.append(f"HTTP {exc.status}: {exc.detail}")
        except client_mod.UpstreamError as exc:
            failures.append(exc.reason)
    detail = failures[-1] if failures else "The endpoint did not return a model list."
    raise HTTPException(
        status_code=502,
        detail=f"Model discovery failed. You can still enter a model ID manually. {detail}",
    )


@admin_router.patch("/endpoints/{endpoint_id}", dependencies=[Depends(require_admin)])
async def admin_patch_endpoint(endpoint_id: int, body: EndpointPatch) -> dict[str, Any]:
    await execution_settings.get_execution_location()
    service = get_service()
    fields = body.model_dump(exclude_unset=True)
    if "base_url" in fields and fields["base_url"] is not None:
        fields["base_url"] = _normalise_base_url(fields["base_url"])
    if "name" in fields and fields["name"] is not None:
        fields["name"] = fields["name"].strip()
    if not service.store.update_endpoint(endpoint_id, fields):
        raise HTTPException(status_code=404, detail="Endpoint not found.")
    return await _config_view(service)


@admin_router.delete("/endpoints/{endpoint_id}", dependencies=[Depends(require_admin)])
async def admin_delete_endpoint(endpoint_id: int) -> dict[str, Any]:
    await execution_settings.get_execution_location()
    service = get_service()
    key_ids = [k["id"] for ep in service.store.list_endpoints() if ep["id"] == endpoint_id for k in ep["keys"]]
    model_ids = [m["id"] for m in service.store.list_models() if m["endpoint_id"] == endpoint_id]
    if not service.store.delete_endpoint(endpoint_id):
        raise HTTPException(status_code=404, detail="Endpoint not found.")
    service.pool.forget(key_ids)
    for model_id in model_ids:
        service.pool.forget_model(model_id)
    return await _config_view(service)


@admin_router.post("/endpoints/{endpoint_id}/keys", dependencies=[Depends(require_admin)])
async def admin_create_key(endpoint_id: int, body: KeyCreate) -> dict[str, Any]:
    await execution_settings.get_execution_location()
    service = get_service()
    if not service.store.endpoint_exists(endpoint_id):
        raise HTTPException(status_code=404, detail="Endpoint not found.")
    service.store.create_key(endpoint_id, body.key.strip(), body.label.strip())
    return await _config_view(service)


@admin_router.patch("/keys/{key_id}", dependencies=[Depends(require_admin)])
async def admin_patch_key(key_id: int, body: KeyPatch) -> dict[str, Any]:
    await execution_settings.get_execution_location()
    service = get_service()
    fields = body.model_dump(exclude_unset=True)
    if "label" in fields and fields["label"] is not None:
        fields["label"] = fields["label"].strip()
    if not service.store.update_key(key_id, fields):
        raise HTTPException(status_code=404, detail="Key not found.")
    if fields.get("enabled") is False:
        service.pool.forget([key_id])
    return await _config_view(service)


@admin_router.delete("/keys/{key_id}", dependencies=[Depends(require_admin)])
async def admin_delete_key(key_id: int) -> dict[str, Any]:
    await execution_settings.get_execution_location()
    service = get_service()
    if not service.store.delete_key(key_id):
        raise HTTPException(status_code=404, detail="Key not found.")
    service.pool.forget([key_id])
    return await _config_view(service)


@admin_router.post("/models", dependencies=[Depends(require_admin)])
async def admin_create_model(body: ModelCreate) -> dict[str, Any]:
    await execution_settings.get_execution_location()
    service = get_service()
    _check_endpoint(service, body.endpoint_id)
    service.store.create_model(
        _clean_model_id(body.model_id),
        body.endpoint_id,
        body.vision,
        body.reasoning,
        body.enabled,
    )
    return await _config_view(service)


@admin_router.patch("/models/{model_row_id}", dependencies=[Depends(require_admin)])
async def admin_patch_model(model_row_id: int, body: ModelPatch) -> dict[str, Any]:
    await execution_settings.get_execution_location()
    service = get_service()
    fields = body.model_dump(exclude_unset=True)
    if "model_id" in fields and fields["model_id"] is not None:
        fields["model_id"] = _clean_model_id(fields["model_id"])
    if fields.get("endpoint_id") is not None:
        _check_endpoint(service, fields["endpoint_id"])
    if not service.store.model_exists(model_row_id):
        raise HTTPException(status_code=404, detail="Model not found.")
    service.store.update_model(model_row_id, fields)
    # Cooldowns on this model's routes belong to the old settings. Start them clean.
    service.pool.forget_model(model_row_id)
    return await _config_view(service)


@admin_router.delete("/models/{model_row_id}", dependencies=[Depends(require_admin)])
async def admin_delete_model(model_row_id: int) -> dict[str, Any]:
    await execution_settings.get_execution_location()
    service = get_service()
    if not service.store.delete_model(model_row_id):
        raise HTTPException(status_code=404, detail="Model not found.")
    service.pool.forget_model(model_row_id)
    return await _config_view(service)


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


async def _run_test(
    service,
    ref: KeyRef,
    model: str,
    prompt: str,
    max_tokens: int,
    *,
    reasoning: bool = False,
) -> dict[str, Any]:
    """One completion on one key. Returns a result dict; never raises upstream errors.

    `reasoning` mirrors the live path: a reasoning-flagged model is tested with
    the same reasoning_effort the assistant sends.
    """
    started = time.perf_counter()
    base = {"model": model, "endpoint": ref.endpoint_name}
    try:
        data = await client_mod.chat_completion(
            ref,
            model,
            [{"role": "user", "content": prompt}],
            None,
            http=service.http,
            max_tokens=max_tokens,
            reasoning=reasoning,
        )
    except client_mod.UpstreamRequestError as exc:
        return {**base, "ok": False, "status": exc.status, "detail": exc.detail, "latency_ms": _ms(started)}
    except client_mod.UpstreamError as exc:
        return {**base, "ok": False, "status": exc.status or 0, "detail": exc.reason, "latency_ms": _ms(started)}
    reply = ""
    try:
        reply = str((data["choices"][0].get("message") or {}).get("content") or "")
    except (KeyError, IndexError, TypeError, AttributeError):
        reply = ""
    return {
        **base,
        "ok": True,
        "status": 200,
        "detail": "Key accepted.",
        "reply": reply[:500],
        "latency_ms": _ms(started),
    }


def _ms(started: float) -> int:
    return int((time.perf_counter() - started) * 1000)


async def _test_many(service, targets: list[tuple[KeyRef, str, bool]], body) -> dict[str, Any]:
    """Test each (key, model, reasoning) target. One target gives its result; several give a breakdown."""
    prompt, max_tokens = _test_prompt(body)
    results = await asyncio.gather(
        *(
            _run_test(service, ref, model, prompt, max_tokens, reasoning=reasoning)
            for ref, model, reasoning in targets
        )
    )
    if len(results) == 1:
        return dict(results[0])
    working = [r for r in results if r.get("ok")]
    out = dict(working[0] if working else results[0])
    out["ok"] = bool(working)
    out["detail"] = (
        f"{len(working)}/{len(results)} routes answered."
        if working
        else f"None of the {len(results)} routes answered."
    )
    out["keys"] = [
        {
            "endpoint": r.get("endpoint", ""),
            "model": r.get("model", ""),
            "ok": bool(r.get("ok")),
            "status": r.get("status"),
            "detail": r.get("detail"),
            "latency_ms": r.get("latency_ms"),
        }
        for r in results
    ]
    return out


@admin_router.post("/keys/{key_id}/test", dependencies=[Depends(require_admin)])
async def admin_test_key(key_id: int, body: KeyTestBody | None = None) -> dict[str, Any]:
    """Send one tiny request through this key, on the first enabled model that can use it. Does not touch the pool."""
    service = get_service()
    ref = next((k for k in service.store.active_keys() if k.key_id == key_id), None)
    if ref is None:
        raise HTTPException(status_code=404, detail="Key not found or disabled.")
    routes = [r for r in service.routes() if r.key.key_id == key_id]
    if not routes:
        raise HTTPException(status_code=422, detail="No enabled model can use this key. Add a model first.")
    route = routes[0]
    return await _test_many(service, [(route.key, route.model_id, route.reasoning)], body)


@admin_router.post("/test", dependencies=[Depends(require_admin)])
async def admin_test_model(body: KeyTestBody | None = None) -> dict[str, Any]:
    """Test every route the assistant can take: each enabled model through each usable key.

    A green result here means the assistant will answer, because each route is
    sent the same request `/api/assistant/complete` sends.
    """
    service = get_service()
    if not service.store.effective_models():
        return {"ok": False, "status": 422, "detail": "No model configured. Add a model first.", "latency_ms": 0}
    routes = service.routes()
    if not routes:
        return {"ok": False, "status": 422, "detail": "No enabled API keys reach a model. Add a key to an endpoint first.", "latency_ms": 0}
    return await _test_many(service, [(r.key, r.model_id, r.reasoning) for r in routes], body)


@admin_router.post("/models/{model_row_id}/test", dependencies=[Depends(require_admin)])
async def admin_test_one_model(model_row_id: int, body: KeyTestBody | None = None) -> dict[str, Any]:
    """Test one model through every enabled key on its endpoint (or every key, if it applies to any endpoint)."""
    service = get_service()
    row = next((m for m in service.store.list_models() if m["id"] == model_row_id), None)
    if row is None:
        raise HTTPException(status_code=404, detail="Model not found.")
    keys = [k for k in service.store.active_keys() if row["endpoint_id"] is None or k.endpoint_id == row["endpoint_id"]]
    if not keys:
        return {"ok": False, "status": 422, "detail": "No enabled key reaches this model's endpoint.", "latency_ms": 0}
    targets = [(k, row["model_id"], bool(row["reasoning"])) for k in keys]
    return await _test_many(service, targets, body)


# ── assistant ──────────────────────────────────────────────────────────────

_ROLES = {"user", "assistant", "tool"}

_MODE_INSTRUCTIONS = {
    "act": (
        "You can change the project and drive the simulator with the provided tools. "
        "Before any other tool, call read_component_skill once in this chat. It is the "
        "reference for every part's pins and properties and for how boards, wires, compile "
        "and the simulator work. The other tools are not offered until it has been read. "
        "Read a file before you edit it. Make changes in small steps, check results "
        "(compile errors, serial output), and then tell the user what you changed. "
        "When asked to build a circuit, inspect list_boards and list_parts first. "
        "If the requested board is not already present, place it with add_board and "
        "make it active with set_active_board. Place parts with add_component, connect "
        "the actual board/component pins with add_wire, then call audit_wiring before "
        "finishing. Resolve every audit blocker, including invalid endpoints, duplicate wires, "
        "missing required power/ground/return or signal pins, and power-path gaps; rerun the "
        "audit after every hardware mutation. Use optional/unwired-pin warnings to review the "
        "design, but do not connect unused GPIOs, NC pins or deliberately spare pins just to "
        "make every pin appear wired. A clean audit does not establish ratings, isolation, "
        "thermal adequacy, protection, or high-power inverter safety. "
        "For any later turn that adds, removes, or changes a part or wire, run audit_wiring "
        "again before claiming the updated circuit is complete. "
        "When the user wants a circuit that works or is demonstrated, write the active "
        "board's sketch with write_file, call compile, then start_simulation, then check "
        "read_serial. If compile or startup fails, report the real failure rather than "
        "claiming it works. Use move_board, remove_board and set_active_board to manage "
        "board instances. While a sketch is running, use control_button to press or release "
        "a pushbutton and read_serial to inspect the firmware response. "
        "When the sketch needs a library the project does not have, use search_libraries and "
        "then install_library: it installs the library and declares it on the active board so "
        "the next compile includes it. Use list_libraries to see what is already declared. "
        "Do not hand-write a driver that a library provides. "
        "When available, use probe_voltage for a targeted two-point measurement and inspect_waveform "
        "for a time-windowed analog capture, such as startup, peaks or ripple. They are browser-only "
        "read-only snapshot measurements, not live GPIO traces or evidence of hardware safety. "
        "Use read_live_measurements instead when available for a placed part’s latest live reading. "
        "Circuit design against a spec: when the user states what the circuit must do (a voltage, "
        "a current, a power limit), call set_spec with measurable targets. Build the circuit, "
        "then call electrical_check. Fix every ERROR and every spec miss by changing values or "
        "wiring, and check again until both are clear or explain the limitation. Review each WARNING, "
        "including unsupported models, and explain unresolved findings. A clear check is not proof "
        "of electrical safety or a complete worst-case analysis. Give every resistor a power rating that covers its dissipation "
        "(describe_part lists the property). If the user asks to keep the design as is, change no "
        "parts, values or wires; report the readings and what you would change instead. The user "
        "sets and clears that lock, not you."
    ),
    "suggest": (
        "Do not call tools. Answer in text. When you propose a complete file, put the "
        "file path on the line directly above a fenced code block, in the form "
        "`File: <path>`, so the user can apply it."
    ),
}

_DATA_URL_PREFIX = re.compile(r"data:image/(png|jpeg|webp|gif);base64,")
_BASE64_BODY = re.compile(r"[A-Za-z0-9+/]+={0,2}")


class _Message(BaseModel):
    # "system" is accepted here only so it can be dropped: the server owns the system prompt.
    role: Literal["system", "user", "assistant", "tool"]
    # Plain text, or a list of parts when a user message carries images.
    content: str | list[dict[str, Any]] | None = None
    tool_calls: list[dict[str, Any]] | None = None
    tool_call_id: str | None = None
    name: str | None = None


class AssistantBody(BaseModel):
    mode: Literal["act", "suggest"] = "suggest"
    messages: list[_Message] = Field(min_length=1, max_length=limits.MAX_MESSAGES)
    context: dict[str, Any] = Field(default_factory=dict)


def _image_ok(url: str) -> bool:
    match = _DATA_URL_PREFIX.match(url)
    if not match:
        return False
    body = url[match.end():]
    return bool(body) and _BASE64_BODY.fullmatch(body) is not None


def _content_parts(m: _Message, images: list[str]) -> str | list[dict[str, Any]]:
    """Validate one message's content. Images are collected into `images` to cap them per request."""
    content = m.content
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    parts: list[dict[str, Any]] = []
    for part in content:
        ptype = part.get("type")
        if ptype == "text":
            text = part.get("text")
            if not isinstance(text, str):
                raise HTTPException(status_code=422, detail="Text parts need a text value.")
            parts.append({"type": "text", "text": text})
        elif ptype == "image_url":
            if m.role != "user":
                raise HTTPException(status_code=422, detail="Only user messages can carry images.")
            image = part.get("image_url")
            url = image.get("url") if isinstance(image, dict) else None
            if not isinstance(url, str) or not _image_ok(url):
                raise HTTPException(
                    status_code=422,
                    detail="Images must be PNG, JPEG, WebP or GIF, sent as base64 data URLs.",
                )
            if len(url) > limits.MAX_IMAGE_CHARS:
                raise HTTPException(status_code=413, detail="An image is too large. Attach a smaller one.")
            images.append(url)
            if len(images) > limits.MAX_IMAGES_PER_REQUEST:
                raise HTTPException(status_code=413, detail="Too many images in one request.")
            parts.append({"type": "image_url", "image_url": {"url": url}})
        else:
            raise HTTPException(status_code=422, detail="Unsupported message part.")
    if not any(p["type"] == "image_url" for p in parts):
        # Text-only lists are sent as plain text, the same as before images existed.
        return "\n".join(p["text"] for p in parts)
    return parts


def _text_chars(content: str | list[dict[str, Any]]) -> int:
    if isinstance(content, str):
        return len(content)
    return sum(len(p["text"]) for p in content if p["type"] == "text")


def _sanitise_messages(messages: list[_Message]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    total = 0
    images: list[str] = []
    for m in messages:
        if m.role == "system":
            continue
        content = _content_parts(m, images)
        chars = _text_chars(content)
        message_limit = limits.MAX_TOOL_MESSAGE_CHARS if m.role == "tool" else limits.MAX_MESSAGE_CHARS
        if chars > message_limit and m.role == 'user':
            logger.warning('assistant_message_too_long role=%s chars=%d limit=%d', m.role, chars, message_limit)
            raise HTTPException(status_code=413, detail=f"A {m.role} message is too long ({chars} characters; limit {message_limit}).")
        total += chars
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
    out = split_large_assistant_text(compact_legacy_audits(out))
    if len(out) > limits.MAX_MESSAGES:
        raise HTTPException(status_code=413, detail="The conversation has too many messages.")
    for item in out:
        if item['role'] == 'tool' and _text_chars(item['content']) > limits.MAX_TOOL_MESSAGE_CHARS:
            chars = _text_chars(item['content'])
            logger.warning('assistant_message_too_long role=tool chars=%d limit=%d', chars, limits.MAX_TOOL_MESSAGE_CHARS)
            raise HTTPException(status_code=413, detail=f"A tool result is too long ({chars} characters; limit {limits.MAX_TOOL_MESSAGE_CHARS}).")
    return out


def _build_system(settings: dict[str, Any], mode: str, context: dict[str, Any]) -> str:
    parts = [
        str(settings.get("system_prompt") or "").strip(),
        _MODE_INSTRUCTIONS[mode],
        (
            "SIMULATION SCOPE AND HIGH-VOLTAGE REQUESTS: Do not refuse a request for a supported "
            "inverter or other high-voltage circuit simulation solely because its voltage is high. "
            "In Act mode, inspect the available parts and use the simulator/electrical tools; in "
            "Suggest mode, give a supported model or a clearly bounded analytical alternative. "
            "Never invent tool support or simulation results: state when switching, transient, "
            "isolation, parasitic, thermal, or breakdown behavior is outside the available model. "
            "A simulation, wiring audit, or electrical check is not validation or safety "
            "certification of physical hardware. ESP32 Arduino projects have a required "
            "entrypoint named powerx-sketch.ino: create and edit powerx-sketch.ino, "
            "never sketch.ino. If ESP32 serial output shows a reboot loop or "
            "coredump flash-config error, treat it as a current firmware/simulator "
            "failure; do not call it pre-existing without evidence, claim setup() "
            "or GPIO ran, or substitute electrical-only validation for the requested "
            "firmware simulation. Inspect the compile artifact/lifecycle, retry or "
            "restart the ESP32 path when supported, and report exactly what was "
            "verified. Treat real high-voltage construction and live "
            "testing as potentially lethal; do not direct an unqualified user to energize or probe "
            "it, and recommend qualified review and appropriate isolation, protection, enclosure, "
            "and discharge procedures for physical work."
        ),
    ]
    rendered = context_mod.render_context(context)
    if rendered:
        parts.append("Context (what the user currently has open):\n\n" + rendered)
    return "\n\n".join(p for p in parts if p)


def _allowed_tool_names(mode: str, gate_open: bool) -> frozenset[str]:
    """Tool calls the server passes back to the browser. Suggest has none; act has the skill until it is read."""
    if mode != "act":
        return frozenset()
    return TOOL_NAMES if gate_open else frozenset({SKILL_TOOL_NAME})


def _clean_message(msg: dict[str, Any], allowed: frozenset[str]) -> dict[str, Any]:
    """The assistant message the browser stores. Drops tool calls outside `allowed`."""
    out: dict[str, Any] = {"role": "assistant", "content": msg.get("content")}
    reasoning = msg.get("reasoning_content") or msg.get("reasoning")
    if isinstance(reasoning, str) and reasoning.strip():
        out["reasoning"] = reasoning
    calls = [
        c
        for c in (msg.get("tool_calls") or [])
        if isinstance(c, dict) and (c.get("function") or {}).get("name") in allowed
    ]
    if calls:
        out["tool_calls"] = calls[: limits.MAX_TOOL_CALLS_PER_TURN]
    return out


@lru_cache(maxsize=1)
def _full_skill_text() -> str | None:
    try:
        return SKILL_PATH.read_text(encoding="utf-8")
    except OSError:
        return None


@lru_cache(maxsize=1)
def _skill_text() -> str | None:
    text = _full_skill_text()
    if text is None:
        return None
    # Keep every board and component name, description, and exact pin. Omit
    # repeated property lists only in PARTS: describe_part supplies these on demand.
    preamble, marker, catalogue = text.partition('PARTS (')
    if not marker:
        return text  # unknown reference layout: never strip unrecognized text
    lines = catalogue.splitlines()
    compact = [line for line in lines if line != '  properties:' and not line.startswith('    - ')]
    return preamble + marker + '\n'.join(compact) + (
        '\n\nProperty lists were omitted from this compact reference. '
        'Call describe_part for exact property names, types, defaults, options, ranges and ratings before use.\n'
    )


@assistant_router.get("/skill", dependencies=[Depends(require_auth_enabled)])
async def assistant_skill(user: dict[str, Any] = Depends(require_user)) -> dict[str, str]:
    text = _skill_text()
    if text is None:
        raise HTTPException(status_code=503, detail="The component skill is missing on this server.")
    return {"content": text}


@assistant_router.get("/capabilities", dependencies=[Depends(require_auth_enabled)])
async def assistant_capabilities(user: dict[str, Any] = Depends(require_user)) -> dict[str, Any]:
    """What the browser may offer, including the effective task execution location."""
    service = get_service()
    return {
        "vision": any(r.vision for r in service.routes()),
        "execution_location": await execution_settings.get_execution_location(),
    }


@assistant_router.post("/complete", dependencies=[Depends(require_auth_enabled)])
async def assistant_complete(
    request: Request,
    user: dict[str, Any] = Depends(require_user),
) -> JSONResponse:
    # Older tabs can mistake Intermediary for Browser and call this endpoint.
    # Check the durable setting on every request; jobs call service.complete directly.
    if await execution_settings.get_execution_location() == "intermediary":
        raise HTTPException(
            status_code=409,
            detail="Assistant execution mode changed to Intermediary. Reload the page to continue.",
        )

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

    return await _complete_body(body, user, service)


def _validated_messages(body: AssistantBody) -> list[dict[str, Any]]:
    messages = _sanitise_messages(body.messages)
    if not messages:
        raise HTTPException(status_code=422, detail="No user messages.")
    if messages[-1]["role"] == "assistant":
        raise HTTPException(status_code=422, detail="Last message must be from the user or a tool.")
    return messages


# A slot is reserved *before* charging and held until any detached billing
# work ends. Even cancellation-resistant database operations cannot create an
# unbounded number of retained tasks. Exhaustion fails closed before charging.
_billing_slots: set[object] = set()
_billing_slots_lock = threading.Lock()
_refund_tasks: set[asyncio.Task] = set()
MAX_BILLING_TASKS = 64
CHARGE_WAIT_SECONDS = 30
REFUND_WAIT_SECONDS = 5
REFUND_OPERATION_SECONDS = 5
REFUND_RETRY_DELAY = 1
REFUND_ATTEMPTS = 3


def _reserve_billing_slot() -> object | None:
    with _billing_slots_lock:
        if len(_billing_slots) >= MAX_BILLING_TASKS:
            return None
        slot = object()
        _billing_slots.add(slot)
        return slot


def _release_billing_slot(slot):
    with _billing_slots_lock:
        _billing_slots.discard(slot)


def _retain_billing(coro, slot):
    task = asyncio.create_task(coro)
    _refund_tasks.add(task)
    def finished(done):
        _refund_tasks.discard(done)
        _release_billing_slot(slot)
        if not done.cancelled():
            done.exception()
    task.add_done_callback(finished)
    return task


async def _reconcile_refund(user_id: str, reference: str) -> None:
    # A timeout cancels each database operation itself, not merely its caller.
    # Never overlap retries: an earlier transaction may still be committing.
    # If a dependency suppresses cancellation, keep the slot until it settles;
    # admission control bounds even these exceptional retained operations.
    for attempt in range(REFUND_ATTEMPTS):
        operation = asyncio.create_task(billing_service.refund_ai_call(user_id, reference))
        try:
            done, _ = await asyncio.wait({operation}, timeout=REFUND_OPERATION_SECONDS)
            if not done:
                operation.cancel()
                logger.warning("AI refund operation timed out for user %s charge %s", user_id, reference)
                try:
                    await operation
                except asyncio.CancelledError:
                    pass
                except Exception:
                    pass
                raise TimeoutError("refund operation timed out")
            operation.result()
            return
        except Exception:
            if attempt + 1 == REFUND_ATTEMPTS:
                logger.error("AI credit refund reconciliation failed for user %s charge %s; manual review may be needed", user_id, reference)
                return
            await asyncio.sleep(REFUND_RETRY_DELAY)


async def _refund_failed_call(user_id: str, reference: str, slot=None) -> None:
    if slot is None:
        slot = _reserve_billing_slot()
        if slot is None:
            logger.error("AI refund capacity exhausted for user %s charge %s; manual review needed", user_id, reference)
            return
    task = _retain_billing(_reconcile_refund(user_id, reference), slot)
    try:
        done, _ = await asyncio.wait({task}, timeout=REFUND_WAIT_SECONDS)
        if not done:
            logger.warning("AI credit refund remains pending for user %s charge %s", user_id, reference)
    except asyncio.CancelledError:
        logger.warning("AI credit refund continues after cancellation for user %s charge %s", user_id, reference)
        raise


async def _reconcile_charge(user_id: str, reference: str, charge: asyncio.Task) -> None:
    # Do not ask whether the charge exists until the charge task has stopped:
    # its transaction could still be committing. Bound the grace period, cancel
    # the underlying operation, and retain the slot if it resists cancellation.
    done, _ = await asyncio.wait({charge}, timeout=CHARGE_WAIT_SECONDS)
    if not done:
        charge.cancel()
        logger.warning("AI charge operation timed out for user %s charge %s", user_id, reference)
    try:
        await charge
    except asyncio.CancelledError:
        pass
    except Exception:
        pass  # even an exception can mean a committed transaction with lost ack
    await _reconcile_refund(user_id, reference)


async def _complete_body(body: AssistantBody, user: dict[str, Any], service) -> JSONResponse:
    # Shared with recoverable browser completions: exactly the same accounting,
    # route checks, sanitisation, tool gating, provider call and output cleaning.
    messages = _validated_messages(body)

    # Refuse before any credit is charged: no model, no key, or images without a vision model.
    needs_vision = has_images(messages)
    try:
        service.check_routes(needs_vision=needs_vision)
    except AIUnavailable as exc:
        return JSONResponse(status_code=exc.status, content={"detail": exc.message})

    gate_open = skill_read(messages)
    tools = tools_for_mode(body.mode, gate_open)
    settings = service.store.get_settings()
    system = {"role": "system", "content": _build_system(settings, body.mode, body.context)}

    slot = _reserve_billing_slot()
    if slot is None:
        return JSONResponse(status_code=503, content={"detail": "Credits are not available."})
    charge_reference = "ai:" + uuid.uuid4().hex
    charge = asyncio.create_task(billing_service.charge_ai_call(user["id"], reference=charge_reference))
    try:
        done, _ = await asyncio.wait({charge}, timeout=CHARGE_WAIT_SECONDS)
        if not done:
            _retain_billing(_reconcile_charge(user["id"], charge_reference, charge), slot)
            return JSONResponse(status_code=503, content={"detail": "Credits are not available."})
        charge_reference, _balance_after_charge = charge.result()
    except asyncio.CancelledError:
        _retain_billing(_reconcile_charge(user["id"], charge_reference, charge), slot)
        raise
    except ValueError as exc:
        # A normal credit rejection is rolled back, but still reconcile by the
        # pre-known reference in case an acknowledgement failed ambiguously.
        _retain_billing(_reconcile_charge(user["id"], charge_reference, charge), slot)
        return JSONResponse(status_code=402, content={"detail": str(exc)})
    except Exception as exc:
        _retain_billing(_reconcile_charge(user["id"], charge_reference, charge), slot)
        if isinstance(exc, RuntimeError):
            return JSONResponse(status_code=503, content={"detail": "Credits are not available."})
        raise

    try:
        data = await service.complete([system, *messages], tools)
    except asyncio.CancelledError:
        await _refund_failed_call(user["id"], charge_reference, slot)
        raise
    except AIUnavailable as exc:
        await _refund_failed_call(user["id"], charge_reference, slot)
        headers = {"Retry-After": str(int(exc.retry_after) + 1)} if exc.retry_after else None
        return JSONResponse(status_code=exc.status, content={"detail": exc.message}, headers=headers)
    except AIUpstreamRejected as exc:
        await _refund_failed_call(user["id"], charge_reference, slot)
        return JSONResponse(
            status_code=502,
            content={"detail": f"The model rejected the request ({exc.status}): {exc.detail}"},
        )
    except Exception:
        await _refund_failed_call(user["id"], charge_reference, slot)
        raise

    _release_billing_slot(slot)
    choice = data["choices"][0]
    message = _clean_message(choice.get("message") or {}, _allowed_tool_names(body.mode, gate_open))
    finish_reason = choice.get("finish_reason")
    if finish_reason == "tool_calls" and not message.get("tool_calls"):
        # Every tool call was withheld by the gate or the mode, so the turn ends as plain text.
        finish_reason = "stop"
    return JSONResponse(
        content={
            "message": message,
            "finish_reason": finish_reason,
            "mode": body.mode,
        }
    )
