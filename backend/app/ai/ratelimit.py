"""In-memory sliding-window rate limiter keyed by client IP."""

from __future__ import annotations

import threading
import time
from collections import deque
from collections.abc import Callable

from fastapi import Request

_MAX_TRACKED_IPS = 20_000


class SlidingWindowLimiter:
    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._hits: dict[str, deque[float]] = {}

    def check(self, key: str, limit: int, window_s: float) -> float | None:
        """Record a hit. Returns None if allowed, else seconds until the next slot."""
        if limit <= 0:
            return None
        now = self._clock()
        with self._lock:
            if len(self._hits) > _MAX_TRACKED_IPS:
                self._evict(now, window_s)
            hits = self._hits.setdefault(key, deque())
            while hits and now - hits[0] >= window_s:
                hits.popleft()
            if len(hits) >= limit:
                return max(0.0, window_s - (now - hits[0]))
            hits.append(now)
            return None

    def _evict(self, now: float, window_s: float) -> None:
        for key in [k for k, v in self._hits.items() if not v or now - v[-1] >= window_s]:
            del self._hits[key]


def client_ip(request: Request) -> str:
    """Best-effort client address.

    The app sits behind nginx, which appends the address it received to
    X-Forwarded-For, so the last entry is the nearest hop's view of the client.
    Earlier entries are client-supplied and not trusted.
    """
    xff = request.headers.get("x-forwarded-for", "")
    if xff:
        last = xff.split(",")[-1].strip()
        if last:
            return last
    return request.client.host if request.client else "unknown"
