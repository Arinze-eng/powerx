"""Thin OpenAI-compatible /chat/completions client (non-streaming)."""

from __future__ import annotations

from typing import Any

import httpx

from app.ai import pool as pool_mod
from app.ai.store import KeyRef

REQUEST_TIMEOUT_S = 90.0
# Request-shape problems: the same request would fail on every key, so do not
# cool the key and do not retry.
_REQUEST_FAULT_STATUS = {400, 413, 422}


class UpstreamError(Exception):
    """The upstream failed in a way that is worth trying another key for."""

    def __init__(self, reason: str, cooldown_s: float, status: int | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.cooldown_s = cooldown_s
        self.status = status


class UpstreamRequestError(Exception):
    """The upstream rejected the request itself (not the key or endpoint)."""

    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail


def _trim(text: str, limit: int = 300) -> str:
    text = " ".join(text.split())
    return text if len(text) <= limit else text[:limit] + "…"


def _retry_after(resp: httpx.Response) -> float | None:
    raw = resp.headers.get("retry-after", "").strip()
    try:
        return float(raw)
    except ValueError:
        return None


def classify_status(resp: httpx.Response) -> UpstreamError | UpstreamRequestError:
    status = resp.status_code
    body = _trim(resp.text or "")
    if status in _REQUEST_FAULT_STATUS:
        return UpstreamRequestError(status, body or f"HTTP {status}")
    if status == 429:
        wait = _retry_after(resp) or pool_mod.COOLDOWN_RATE_LIMIT_S
        return UpstreamError(f"rate limited (429): {body}", wait, status)
    if status in (401, 403):
        return UpstreamError(f"auth rejected ({status}): {body}", pool_mod.COOLDOWN_AUTH_S, status)
    if status == 404:
        return UpstreamError(f"not found (404): {body}", pool_mod.COOLDOWN_NOT_FOUND_S, status)
    if status >= 500:
        return UpstreamError(f"server error ({status}): {body}", pool_mod.COOLDOWN_SERVER_S, status)
    return UpstreamError(f"HTTP {status}: {body}", pool_mod.COOLDOWN_SERVER_S, status)


async def chat_completion(
    ref: KeyRef,
    model: str,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    *,
    http: httpx.AsyncClient | None = None,
    max_tokens: int | None = None,
    reasoning: bool = False,
) -> dict[str, Any]:
    """POST one completion using `ref`. Raises UpstreamError or UpstreamRequestError.

    `reasoning=True` asks for high reasoning effort. It is sent only for models
    the admin flagged as reasoning-capable. An endpoint that rejects the field
    answers 400, which surfaces as UpstreamRequestError: it is not retried with
    the field dropped, so the admin sees the real fault.
    """
    url = ref.base_url.rstrip("/") + "/chat/completions"
    body: dict[str, Any] = {"model": model, "messages": messages}
    if tools:
        body["tools"] = tools
        body["tool_choice"] = "auto"
    if max_tokens is not None:
        body["max_tokens"] = max_tokens
    if reasoning:
        body["reasoning_effort"] = "high"
    headers = {"Authorization": f"Bearer {ref.api_key}", "Content-Type": "application/json"}
    try:
        if http is None:
            async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_S) as client:
                resp = await client.post(url, json=body, headers=headers)
        else:
            resp = await http.post(url, json=body, headers=headers, timeout=REQUEST_TIMEOUT_S)
    except httpx.HTTPError as exc:
        raise UpstreamError(f"network error: {type(exc).__name__}", pool_mod.COOLDOWN_NETWORK_S) from exc

    if resp.status_code >= 400:
        raise classify_status(resp)
    try:
        data = resp.json()
    except ValueError as exc:
        raise UpstreamError("non-JSON response", pool_mod.COOLDOWN_SERVER_S) from exc
    if not isinstance(data, dict) or not data.get("choices"):
        raise UpstreamError("response has no choices", pool_mod.COOLDOWN_SERVER_S)
    return data


async def list_models(
    ref: KeyRef,
    *,
    http: httpx.AsyncClient | None = None,
) -> list[str]:
    """Return model IDs from an OpenAI-compatible GET /models response.

    Providers that do not implement model discovery may reject this request;
    callers can then offer manual model-ID entry as a fallback.
    """
    url = ref.base_url.rstrip("/") + "/models"
    headers = {"Authorization": f"Bearer {ref.api_key}", "Content-Type": "application/json"}
    try:
        if http is None:
            async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_S) as client:
                resp = await client.get(url, headers=headers)
        else:
            resp = await http.get(url, headers=headers, timeout=REQUEST_TIMEOUT_S)
    except httpx.HTTPError as exc:
        raise UpstreamError(f"network error: {type(exc).__name__}", pool_mod.COOLDOWN_NETWORK_S) from exc

    if resp.status_code >= 400:
        raise classify_status(resp)
    try:
        data = resp.json()
    except ValueError as exc:
        raise UpstreamError("non-JSON response", pool_mod.COOLDOWN_SERVER_S) from exc
    if not isinstance(data, dict) or not isinstance(data.get("data"), list):
        raise UpstreamError("model list response has no data array", pool_mod.COOLDOWN_SERVER_S)

    model_ids = {
        item["id"].strip()
        for item in data["data"]
        if isinstance(item, dict)
        and isinstance(item.get("id"), str)
        and item["id"].strip()
        and len(item["id"].strip()) <= 200
    }
    return sorted(model_ids, key=str.casefold)
