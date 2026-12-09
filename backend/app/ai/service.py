"""Assistant completion service: route rotation, retries, and error mapping.

A route is a (model, key) pair. All routes share one round-robin pool, so a
model added in the admin joins the same rotation as the keys. A 429 or a dead
key cools that one pair.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any

import httpx

from app.ai import client as client_mod
from app.ai.pool import KeyPool
from app.ai.store import AIStore, Route, load_fernet

logger = logging.getLogger(__name__)


class AIUnavailable(Exception):
    """No usable model right now. `retry_after` is seconds, or None if it is a config gap.

    `status` is the HTTP status the route should answer with: 503 for a gap in
    the config or a cooling pool, 422 when the request asks for something no
    enabled model can do (images on a text-only set).
    """

    def __init__(self, message: str, retry_after: float | None = None, status: int = 503) -> None:
        super().__init__(message)
        self.message = message
        self.retry_after = retry_after
        self.status = status


class AIUpstreamRejected(Exception):
    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail


def has_images(messages: list[dict[str, Any]]) -> bool:
    for m in messages:
        content = m.get("content")
        if isinstance(content, list) and any(isinstance(p, dict) and p.get("type") == "image_url" for p in content):
            return True
    return False


class AIService:
    def __init__(self, store: AIStore, pool: KeyPool | None = None, http: httpx.AsyncClient | None = None) -> None:
        self.store = store
        self.pool = pool or KeyPool()
        self.http = http

    def routes(self) -> list[Route]:
        return self.store.active_routes()

    def check_routes(self, *, needs_vision: bool) -> list[Route]:
        """Routes that can serve this request, or AIUnavailable with the reason."""
        if not self.store.effective_models():
            raise AIUnavailable("The assistant has no model configured yet.")
        candidates = self.routes()
        if not candidates:
            raise AIUnavailable("The assistant has no API keys configured yet.")
        if needs_vision:
            candidates = [r for r in candidates if r.vision]
            if not candidates:
                raise AIUnavailable(
                    "Images need a vision-capable model, and none is enabled. "
                    "Ask the admin to flag one as vision-capable, or remove the image.",
                    status=422,
                )
        return candidates

    async def complete(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
    ) -> dict[str, Any]:
        """One completion through the rotation. Reasoning-flagged routes get reasoning_effort=high."""
        needs_vision = has_images(messages)
        candidates = self.check_routes(needs_vision=needs_vision)

        tried: set[Any] = set()
        request_rejection: client_mod.UpstreamRequestError | None = None
        # Every active route is finite and tried at most once. A single
        # provider/model-specific rejection must not prevent another key or
        # endpoint from answering the same assistant turn.
        for _ in range(len(candidates)):
            route = self.pool.pick(candidates, exclude=tried)
            if route is None:
                break
            tried.add(route.key_id)
            ref = route.key
            try:
                data = await client_mod.chat_completion(
                    ref,
                    route.model_id,
                    messages,
                    tools,
                    http=self.http,
                    reasoning=route.reasoning,
                )
            except client_mod.UpstreamRequestError as exc:
                # Request-shape errors are not evidence that the key is bad,
                # so do not cool it. Other routes may use a different model
                # or provider and accept the same task.
                request_rejection = exc
                logger.warning(
                    "ai route %s on %s rejected the request (%s): %s",
                    route.model_id, ref.endpoint_name, exc.status, exc.detail,
                )
                continue
            except client_mod.UpstreamError as exc:
                self.pool.cooldown(route.key_id, exc.cooldown_s, exc.reason)
                # Log the key label and endpoint, never the secret.
                logger.warning(
                    "ai route %s on key %s (%s) cooling %.0fs: %s",
                    route.model_id, ref.label or ref.last4, ref.endpoint_name, exc.cooldown_s, exc.reason,
                )
                continue
            self.pool.report_ok(route.key_id)
            return data

        if request_rejection is not None:
            raise AIUpstreamRejected(request_rejection.status, request_rejection.detail)

        # Every route failed for this request or is cooling down.
        wait = self.pool.soonest_available_in(candidates)
        raise AIUnavailable(
            "The assistant could not reach the model. Try again shortly.",
            retry_after=max(wait, 1.0),
        )


_service: AIService | None = None


def data_dir() -> Path:
    env = os.environ.get("DATA_DIR", "").strip()
    if env:
        return Path(env)
    # backend/app/ai/service.py -> backend/data (== /app/data in the image)
    return Path(__file__).resolve().parents[2] / "data"


def get_service() -> AIService:
    """Process-wide service. Created on first use so importing the app stays cheap."""
    global _service
    if _service is None:
        base = data_dir()
        fernet = load_fernet(base)
        _service = AIService(AIStore(base / "ai.db", fernet))
    return _service


def set_service(service: AIService | None) -> None:
    """Test seam: install or clear the process-wide service."""
    global _service
    _service = service
