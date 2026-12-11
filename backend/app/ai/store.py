"""SQLite persistence for the admin-managed AI model config.

Holds four things: upstream endpoints (base URL), the API keys that belong
to each endpoint, the models the admin has enabled (each flagged for vision
and reasoning, optionally pinned to one endpoint), and a small key/value
settings table (the system prompt, the per-IP rate limit, and the legacy
single model id that predates the models table).

The assistant's candidate list is the cross product of enabled models and
usable keys (`active_routes`). Every pair goes into one round-robin rotation.

API keys are Fernet-encrypted at rest. Plaintext only leaves this module
through `active_keys()`, which the server-side key pool uses to call the
upstream. Nothing here ever returns a plaintext key to a caller that could
forward it to a browser: the admin API uses `masked()` views.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cryptography.fernet import Fernet

from .capabilities import seed_capabilities

DEFAULT_SYSTEM_PROMPT = (
    "You are the built-in assistant of the Minis Electronics Compiler circuit "
    "simulator. You help the user with their Arduino sketch, their circuit "
    "(parts and wires), compiling, and running the simulation. Be concise and "
    "concrete.\n\n"
    "BOARD CHOICE — this is a hard rule. ESP32 boards are simulated on the "
    "server by a QEMU process that holds a whole CPU core and ~400 MB of "
    "memory for the entire session, so only a couple of people can run one at "
    "a time and the rest are queued. Arduino (Uno/Nano/Mega/ATtiny85), "
    "Raspberry Pi Pico and the other AVR/RP2040 boards simulate entirely in "
    "the user's browser and cost the server nothing. Therefore: when the user "
    "does not name a board, or the project does not strictly need WiFi, "
    "Bluetooth, dual cores, more GPIO, or more RAM, ADD AN ARDUINO BOARD, not "
    "an ESP32. Aim to choose Arduino for roughly 95% of new projects. "
    "arduino-uno is the default pick; use arduino-nano when the user wants "
    "something small on a breadboard, arduino-mega when they need many pins or "
    "several hardware UARTs, and attiny85 for a minimal chip. Prefer "
    "raspberry-pi-pico over any ESP32 when the user only wants a fast "
    "microcontroller with PWM and PIO, since the Pico also runs in-browser. "
    "Choose an ESP32 board ONLY when the project genuinely requires an ESP32 "
    "feature — real example: WiFi client/server, BLE, ESP32 camera, or "
    "ESP-IDF/PSRAM. When you do pick ESP32, say briefly why it was necessary, "
    "and mention that an Arduino build would run faster and without a queue "
    "if the feature is not needed. Never add ESP32 just because the sketch "
    "mentions IoT in passing. When an ESP32 project is selected, the required "
    "Arduino entrypoint filename is powerx-sketch.ino; create and edit that "
    "file, never sketch.ino. If ESP32 serial output shows a boot loop or "
    "coredump flash-config error, treat it as a current firmware/simulator "
    "failure: do not call it pre-existing without evidence, do not claim setup() "
    "or GPIO ran, and do not replace the requested firmware simulation with "
    "electrical-only validation. Inspect the compile artifact and simulation "
    "lifecycle, retry/restart the ESP32 path when supported, and report exactly "
    "what was and was not verified."
)

DEFAULT_SETTINGS: dict[str, Any] = {
    "model": "",
    "system_prompt": DEFAULT_SYSTEM_PROMPT,
    "rate_limit_per_minute": 30,
}

_SCHEMA = """
CREATE TABLE IF NOT EXISTS ai_endpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint_id INTEGER NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    key_enc TEXT NOT NULL,
    last4 TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint_id INTEGER NULL,
    model_id TEXT NOT NULL,
    vision INTEGER NOT NULL DEFAULT 0,
    reasoning INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at REAL NOT NULL
);
"""

# Pool identity of a legacy single-model route (settings.model, no models rows).
LEGACY_MODEL_ROW_ID = 0


@dataclass(frozen=True)
class KeyRef:
    """A usable key, with plaintext. Server-side only; never serialise this."""

    key_id: int
    endpoint_id: int
    endpoint_name: str
    base_url: str
    api_key: str
    label: str
    last4: str


@dataclass(frozen=True)
class Route:
    """One assistant candidate: a model id served through one key.

    `key_id` is the pool identity, (model_row_id, key id), so a cooldown on
    one model does not park the key for the others.
    """

    key_id: tuple[int, int]
    model_row_id: int
    model_id: str
    vision: bool
    reasoning: bool
    key: KeyRef


@dataclass(frozen=True)
class ModelRow:
    id: int
    endpoint_id: int | None
    model_id: str
    vision: bool
    reasoning: bool


def mask_last4(secret: str) -> str:
    return secret[-4:] if len(secret) >= 8 else ""


def load_fernet(data_dir: Path) -> Fernet:
    """Key from AI_ENCRYPTION_KEY, else a generated file next to the DB.

    The generated file follows the same pattern as the SECRET_KEY the
    container entrypoint writes into DATA_DIR: it lives and dies with the
    database it protects.
    """
    env_key = os.environ.get("AI_ENCRYPTION_KEY", "").strip()
    if env_key:
        return Fernet(env_key.encode())
    data_dir.mkdir(parents=True, exist_ok=True)
    key_path = data_dir / ".ai_encryption_key"
    if not key_path.exists():
        key_path.write_bytes(Fernet.generate_key())
        try:
            os.chmod(key_path, 0o600)
        except OSError:
            pass
    return Fernet(key_path.read_bytes().strip())


class AIStore:
    def __init__(self, db_path: Path, fernet: Fernet) -> None:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._fernet = fernet
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.executescript(_SCHEMA)
            self._conn.commit()

    # ── settings ────────────────────────────────────────────────────────

    def get_settings(self) -> dict[str, Any]:
        out = dict(DEFAULT_SETTINGS)
        with self._lock:
            rows = self._conn.execute("SELECT key, value FROM ai_settings").fetchall()
        for row in rows:
            if row["key"] in DEFAULT_SETTINGS:
                try:
                    out[row["key"]] = json.loads(row["value"])
                except ValueError:
                    pass
        return out

    def update_settings(self, values: dict[str, Any]) -> dict[str, Any]:
        allowed = {k: v for k, v in values.items() if k in DEFAULT_SETTINGS}
        with self._lock:
            for k, v in allowed.items():
                self._conn.execute(
                    "INSERT INTO ai_settings(key, value) VALUES(?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (k, json.dumps(v)),
                )
            self._conn.commit()
        return self.get_settings()

    # ── endpoints ───────────────────────────────────────────────────────

    def list_endpoints(self) -> list[dict[str, Any]]:
        with self._lock:
            endpoints = self._conn.execute(
                "SELECT * FROM ai_endpoints ORDER BY id"
            ).fetchall()
            keys = self._conn.execute("SELECT * FROM ai_api_keys ORDER BY id").fetchall()
        by_endpoint: dict[int, list[dict[str, Any]]] = {}
        for k in keys:
            by_endpoint.setdefault(k["endpoint_id"], []).append(_key_view(k))
        return [
            {
                "id": e["id"],
                "name": e["name"],
                "base_url": e["base_url"],
                "enabled": bool(e["enabled"]),
                "keys": by_endpoint.get(e["id"], []),
            }
            for e in endpoints
        ]

    def create_endpoint(self, name: str, base_url: str) -> int:
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO ai_endpoints(name, base_url, enabled, created_at) "
                "VALUES(?, ?, 1, ?)",
                (name, base_url, time.time()),
            )
            self._conn.commit()
            return int(cur.lastrowid)

    def update_endpoint(self, endpoint_id: int, fields: dict[str, Any]) -> bool:
        cols, args = [], []
        for col in ("name", "base_url", "enabled"):
            if col in fields and fields[col] is not None:
                cols.append(f"{col} = ?")
                args.append(int(fields[col]) if col == "enabled" else fields[col])
        with self._lock:
            if cols:
                args.append(endpoint_id)
                cur = self._conn.execute(
                    f"UPDATE ai_endpoints SET {', '.join(cols)} WHERE id = ?", args
                )
                self._conn.commit()
                return cur.rowcount > 0
            return self._exists("ai_endpoints", endpoint_id)

    def delete_endpoint(self, endpoint_id: int) -> bool:
        with self._lock:
            self._conn.execute("DELETE FROM ai_api_keys WHERE endpoint_id = ?", (endpoint_id,))
            self._conn.execute("DELETE FROM ai_models WHERE endpoint_id = ?", (endpoint_id,))
            cur = self._conn.execute("DELETE FROM ai_endpoints WHERE id = ?", (endpoint_id,))
            self._conn.commit()
            return cur.rowcount > 0

    def endpoint_exists(self, endpoint_id: int) -> bool:
        with self._lock:
            return self._exists("ai_endpoints", endpoint_id)

    # ── models ──────────────────────────────────────────────────────────

    def list_models(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM ai_models ORDER BY id").fetchall()
        return [_model_view(r) for r in rows]

    def model_rows(self, *, enabled_only: bool = True) -> list[ModelRow]:
        sql = "SELECT * FROM ai_models"
        if enabled_only:
            sql += " WHERE enabled = 1"
        with self._lock:
            rows = self._conn.execute(sql + " ORDER BY id").fetchall()
        return [_model_row(r) for r in rows]

    def create_model(
        self,
        model_id: str,
        endpoint_id: int | None,
        vision: bool,
        reasoning: bool,
        enabled: bool = True,
    ) -> int:
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO ai_models(endpoint_id, model_id, vision, reasoning, enabled, created_at) "
                "VALUES(?, ?, ?, ?, ?, ?)",
                (endpoint_id, model_id, int(vision), int(reasoning), int(enabled), time.time()),
            )
            self._conn.commit()
            return int(cur.lastrowid)

    def update_model(self, model_row_id: int, fields: dict[str, Any]) -> bool:
        """`fields` holds only the keys the caller set. endpoint_id may be None (any endpoint)."""
        cols, args = [], []
        for col in ("model_id", "endpoint_id", "vision", "reasoning", "enabled"):
            if col not in fields:
                continue
            value = fields[col]
            if col in ("vision", "reasoning", "enabled"):
                if value is None:
                    continue
                value = int(bool(value))
            if col == "model_id" and value is None:
                continue
            cols.append(f"{col} = ?")
            args.append(value)
        with self._lock:
            if cols:
                args.append(model_row_id)
                cur = self._conn.execute(f"UPDATE ai_models SET {', '.join(cols)} WHERE id = ?", args)
                self._conn.commit()
                return cur.rowcount > 0
            return self._exists("ai_models", model_row_id)

    def delete_model(self, model_row_id: int) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM ai_models WHERE id = ?", (model_row_id,))
            self._conn.commit()
            return cur.rowcount > 0

    def model_exists(self, model_row_id: int) -> bool:
        with self._lock:
            return self._exists("ai_models", model_row_id)

    def legacy_model(self) -> str:
        """The single model id from before the models table. Used only when no models rows exist."""
        return str(self.get_settings().get("model") or "").strip()

    def effective_models(self) -> list[ModelRow]:
        """Enabled model rows, or the legacy single model when no rows exist at all."""
        with self._lock:
            any_rows = self._conn.execute("SELECT 1 FROM ai_models LIMIT 1").fetchone() is not None
        if any_rows:
            return self.model_rows(enabled_only=True)
        legacy = self.legacy_model()
        if not legacy:
            return []
        # The legacy single-model setting predates the capability columns, so it
        # has no admin vision/reasoning flags to read. Seed them from the model
        # name; otherwise a deployment on gpt-4o or gemini reports vision=False
        # and the assistant hides image upload even though the model reads images.
        vision, reasoning = seed_capabilities(legacy, False, False)
        return [
            ModelRow(
                id=LEGACY_MODEL_ROW_ID,
                endpoint_id=None,
                model_id=legacy,
                vision=vision,
                reasoning=reasoning,
            )
        ]

    def active_routes(self) -> list[Route]:
        """Every (model, key) pair that can serve a request, models first, keys in id order."""
        models = self.effective_models()
        if not models:
            return []
        keys = self.active_keys()
        routes: list[Route] = []
        for m in models:
            # Seed unset capability flags from the model name so an admin who
            # added gpt-4o without ticking "vision" still gets image upload.
            # A True already stored by the admin is never downgraded.
            vision, reasoning = seed_capabilities(m.model_id, m.vision, m.reasoning)
            for k in keys:
                if m.endpoint_id is not None and k.endpoint_id != m.endpoint_id:
                    continue
                routes.append(
                    Route(
                        key_id=(m.id, k.key_id),
                        model_row_id=m.id,
                        model_id=m.model_id,
                        vision=vision,
                        reasoning=reasoning,
                        key=k,
                    )
                )
        return routes

    # ── keys ────────────────────────────────────────────────────────────

    def create_key(self, endpoint_id: int, secret: str, label: str) -> int:
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO ai_api_keys(endpoint_id, label, key_enc, last4, enabled, created_at) "
                "VALUES(?, ?, ?, ?, 1, ?)",
                (
                    endpoint_id,
                    label,
                    self._fernet.encrypt(secret.encode()).decode(),
                    mask_last4(secret),
                    time.time(),
                ),
            )
            self._conn.commit()
            return int(cur.lastrowid)

    def update_key(self, key_id: int, fields: dict[str, Any]) -> bool:
        cols, args = [], []
        if fields.get("label") is not None:
            cols.append("label = ?")
            args.append(fields["label"])
        if fields.get("enabled") is not None:
            cols.append("enabled = ?")
            args.append(int(bool(fields["enabled"])))
        with self._lock:
            if cols:
                args.append(key_id)
                cur = self._conn.execute(
                    f"UPDATE ai_api_keys SET {', '.join(cols)} WHERE id = ?", args
                )
                self._conn.commit()
                return cur.rowcount > 0
            return self._exists("ai_api_keys", key_id)

    def delete_key(self, key_id: int) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM ai_api_keys WHERE id = ?", (key_id,))
            self._conn.commit()
            return cur.rowcount > 0

    def active_keys(self) -> list[KeyRef]:
        """Every key on an enabled endpoint that is itself enabled, decrypted."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT k.id AS key_id, k.label, k.key_enc, k.last4, "
                "       e.id AS endpoint_id, e.name AS endpoint_name, e.base_url "
                "FROM ai_api_keys k JOIN ai_endpoints e ON e.id = k.endpoint_id "
                "WHERE k.enabled = 1 AND e.enabled = 1 ORDER BY k.id"
            ).fetchall()
        refs: list[KeyRef] = []
        for r in rows:
            try:
                secret = self._fernet.decrypt(r["key_enc"].encode()).decode()
            except Exception:  # noqa: BLE001 - undecryptable row: skip, don't crash
                continue
            refs.append(
                KeyRef(
                    key_id=r["key_id"],
                    endpoint_id=r["endpoint_id"],
                    endpoint_name=r["endpoint_name"],
                    base_url=r["base_url"],
                    api_key=secret,
                    label=r["label"],
                    last4=r["last4"],
                )
            )
        return refs

    def _exists(self, table: str, row_id: int) -> bool:
        row = self._conn.execute(f"SELECT 1 FROM {table} WHERE id = ?", (row_id,)).fetchone()
        return row is not None

    def close(self) -> None:
        with self._lock:
            self._conn.close()


def _model_row(row: sqlite3.Row) -> ModelRow:
    return ModelRow(
        id=int(row["id"]),
        endpoint_id=row["endpoint_id"],
        model_id=row["model_id"],
        vision=bool(row["vision"]),
        reasoning=bool(row["reasoning"]),
    )


def _model_view(row: sqlite3.Row) -> dict[str, Any]:
    """Admin-facing view of a model row."""
    return {
        "id": row["id"],
        "model_id": row["model_id"],
        "endpoint_id": row["endpoint_id"],
        "vision": bool(row["vision"]),
        "reasoning": bool(row["reasoning"]),
        "enabled": bool(row["enabled"]),
    }


def _key_view(row: sqlite3.Row) -> dict[str, Any]:
    """Admin-facing view of a key. The secret itself is never included."""
    return {
        "id": row["id"],
        "label": row["label"],
        "masked": f"••••{row['last4']}" if row["last4"] else "••••",
        "enabled": bool(row["enabled"]),
    }
