"""Round-robin key pool with per-key cooldowns.

Candidates are picked in turn. A candidate is a (model, key) pair, the same
key can serve several models, and each pair cools on its own, so a 429 on one
model does not park the key for the others. A pair that the upstream
rejects (429, 5xx, 401/403, 404, network error) is parked for a cooldown and
skipped until it expires. Cooldown state lives in memory: a restart clears it,
which is fine because a restart also re-tests every key on its next use.

Assumes one server process. The Dockerfile runs a single uvicorn worker, so
the round-robin cursor and cooldowns are shared. Multiple workers would each
keep their own copy.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Hashable, Iterable
from typing import Any

COOLDOWN_RATE_LIMIT_S = 60.0
COOLDOWN_SERVER_S = 30.0
COOLDOWN_AUTH_S = 600.0
COOLDOWN_NOT_FOUND_S = 300.0
COOLDOWN_NETWORK_S = 15.0
MAX_COOLDOWN_S = 900.0


def key_of(pool_id: Hashable) -> Hashable:
    """The API-key id inside a pool id. Pool ids are (model_row_id, key_id) pairs."""
    if isinstance(pool_id, tuple) and len(pool_id) == 2:
        return pool_id[1]
    return pool_id


class KeyPool:
    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._cursor = 0
        self._cooldown_until: dict[Hashable, float] = {}
        self._last_error: dict[Hashable, str] = {}

    def pick(self, candidates: Iterable[Any], exclude: set[Hashable] | frozenset[Hashable] = frozenset()) -> Any | None:
        """Next candidate in round-robin order that is not cooling and not excluded.

        Candidates expose `key_id`, the pool identity (a bare key id, or a
        (model_row_id, key_id) pair for assistant routes).
        """
        items = list(candidates)
        if not items:
            return None
        with self._lock:
            now = self._clock()
            n = len(items)
            for offset in range(n):
                idx = (self._cursor + offset) % n
                ref = items[idx]
                if ref.key_id in exclude:
                    continue
                if self._cooldown_until.get(ref.key_id, 0.0) > now:
                    continue
                self._cursor = (idx + 1) % n
                return ref
            return None

    def cooldown(self, key_id: Hashable, seconds: float, reason: str) -> None:
        seconds = min(max(seconds, 1.0), MAX_COOLDOWN_S)
        with self._lock:
            self._cooldown_until[key_id] = self._clock() + seconds
            self._last_error[key_id] = reason

    def report_ok(self, key_id: Hashable) -> None:
        with self._lock:
            self._cooldown_until.pop(key_id, None)
            self._last_error.pop(key_id, None)

    def cooldown_remaining(self, key_id: Hashable) -> float:
        with self._lock:
            return max(0.0, self._cooldown_until.get(key_id, 0.0) - self._clock())

    def last_error(self, key_id: Hashable) -> str | None:
        with self._lock:
            return self._last_error.get(key_id)

    def soonest_available_in(self, candidates: Iterable[Any]) -> float:
        """Seconds until the first candidate leaves cooldown (0 if one is free now)."""
        waits = [self.cooldown_remaining(ref.key_id) for ref in candidates]
        return min(waits) if waits else 0.0

    def forget(self, key_ids: Iterable[Hashable]) -> None:
        """Drop state for keys deleted or disabled in the admin, on every model pair."""
        wanted = set(key_ids)
        with self._lock:
            for table in (self._cooldown_until, self._last_error):
                for pid in [p for p in table if key_of(p) in wanted]:
                    table.pop(pid, None)

    def forget_model(self, model_row_id: int) -> None:
        """Drop state for every pair that uses a deleted or disabled model row."""
        with self._lock:
            for table in (self._cooldown_until, self._last_error):
                for pid in [p for p in table if isinstance(p, tuple) and p[0] == model_row_id]:
                    table.pop(pid, None)
