"""SQLite persistence for the admin-managed AI model config.

Holds three things: upstream endpoints (base URL), the API keys that belong
to each endpoint, and a small key/value settings table (the upstream model
id, the system prompt, the per-IP rate limit).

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

DEFAULT_SYSTEM_PROMPT = (
    "You are the built-in assistant of the Velxio/powerx circuit simulator. "
    "You help the user with their Arduino sketch, their circuit (parts and "
    "wires), compiling, and running the simulation. Be concise and concrete."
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
"""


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
            cur = self._conn.execute("DELETE FROM ai_endpoints WHERE id = ?", (endpoint_id,))
            self._conn.commit()
            return cur.rowcount > 0

    def endpoint_exists(self, endpoint_id: int) -> bool:
        with self._lock:
            return self._exists("ai_endpoints", endpoint_id)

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


def _key_view(row: sqlite3.Row) -> dict[str, Any]:
    """Admin-facing view of a key. The secret itself is never included."""
    return {
        "id": row["id"],
        "label": row["label"],
        "masked": f"••••{row['last4']}" if row["last4"] else "••••",
        "enabled": bool(row["enabled"]),
    }
