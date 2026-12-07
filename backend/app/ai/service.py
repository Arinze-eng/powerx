"""Assistant completion service: key rotation, retries, and error mapping."""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any

import httpx

from app.ai import client as client_mod
from app.ai.pool import KeyPool
from app.ai.store import AIStore, load_fernet

MAX_ATTEMPTS = 4

logger = logging.getLogger(__name__)


class AIUnavailable(Exception):
    """No usable model right now. `retry_after` is seconds, or None if it is a config gap."""

    def __init__(self, message: str, retry_after: float | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.retry_after = retry_after


class AIUpstreamRejected(Exception):
    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail


class AIService:
    def __init__(self, store: AIStore, pool: KeyPool | None = None, http: httpx.AsyncClient | None = None) -> None:
        self.store = store
        self.pool = pool or KeyPool()
        self.http = http

    async def complete(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
    ) -> dict[str, Any]:
        settings = self.store.get_settings()
        model = str(settings.get("model") or "").strip()
        if not model:
            raise AIUnavailable("The assistant has no model configured yet.")
        candidates = self.store.active_keys()
        if not candidates:
            raise AIUnavailable("The assistant has no API keys configured yet.")

        tried: set[int] = set()
        for _ in range(min(MAX_ATTEMPTS, len(candidates))):
            ref = self.pool.pick(candidates, exclude=tried)
            if ref is None:
                break
            tried.add(ref.key_id)
            try:
                data = await client_mod.chat_completion(
                    ref, model, messages, tools, http=self.http
                )
            except client_mod.UpstreamRequestError as exc:
                raise AIUpstreamRejected(exc.status, exc.detail) from exc
            except client_mod.UpstreamError as exc:
                self.pool.cooldown(ref.key_id, exc.cooldown_s, exc.reason)
                # Log the key label and endpoint, never the secret.
                logger.warning(
                    "ai key %s (%s) cooling %.0fs: %s", ref.label or ref.last4, ref.endpoint_name, exc.cooldown_s, exc.reason,
                )
                continue
            self.pool.report_ok(ref.key_id)
            return data

        # Every key failed for this request or is cooling down.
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
