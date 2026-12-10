"""Password, recovery-code and token primitives.

This module is the compatibility contract with the existing ReceiptGuard
account system (`Arinze-eng/fakerecieptdetector`, packages/web/src/api/auth.ts
and recoveryCode.ts). powerx shares the same ``users`` table, so anything it
writes must be readable by that app and vice versa. Do not "improve" a
parameter here without changing the other side too:

- passwords: ``scrypt:16384:8:1:<16-byte salt hex>:<64-byte key hex>``
- recovery codes: 16 symbols from a 32-character unambiguous alphabet, sealed as
  ``v1.<iv b64>.<auth-tag b64>.<ciphertext b64>`` with AES-256-GCM
- sessions: compact HMAC-SHA256 JWT, 14-day expiry, claims ``sub``/``email``/``role``

Keys come from the environment (``JWT_SECRET``, ``RECOVERY_CODE_KEY``) exactly
as the Node side reads them, including its HKDF fallback.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import time
from typing import Any

# ── passwords: scrypt ──────────────────────────────────────────────────────

# Mirror of the Node SCRYPT constants. N=16384 keeps a hash near 60 ms.
SCRYPT_N = 16384
SCRYPT_R = 8
SCRYPT_P = 1
SCRYPT_MAXMEM = 64 * 1024 * 1024
KEYLEN = 64
SALT_BYTES = 16


def hash_password(password: str) -> str:
    """`scrypt:N:r:p:salt:key` — parameters are stored so they can rotate later."""
    salt = secrets.token_bytes(SALT_BYTES)
    key = hashlib.scrypt(
        password.encode(), salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, dklen=KEYLEN, maxmem=SCRYPT_MAXMEM
    )
    return f"scrypt:{SCRYPT_N}:{SCRYPT_R}:{SCRYPT_P}:{salt.hex()}:{key.hex()}"


def check_password(password: str, stored: str) -> bool:
    """Constant-time verify. Malformed or foreign-format stored values return False."""
    parts = (stored or "").split(":")
    if len(parts) != 6 or parts[0] != "scrypt":
        return False
    try:
        n, r, p, salt_hex, key_hex = (int(parts[1]), int(parts[2]), int(parts[3]), parts[4], parts[5])
        expected = bytes.fromhex(key_hex)
        salt = bytes.fromhex(salt_hex)
    except ValueError:
        return False
    if len(expected) > KEYLEN * 2 or n <= 0 or r <= 0 or p <= 0:
        return False
    try:
        actual = hashlib.scrypt(
            password.encode(), salt=salt, n=n, r=r, p=p, dklen=len(expected), maxmem=SCRYPT_MAXMEM
        )
    except (ValueError, MemoryError):
        return False
    return hmac.compare_digest(actual, expected)


# ── recovery codes ─────────────────────────────────────────────────────────

# 32 symbols with no I, O, 0 or 1 so a code read aloud is unambiguous.
RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
RECOVERY_LENGTH = 16
RECOVERY_MAX_FAILURES = 5
RECOVERY_LOCK_MINUTES = 15


def generate_recovery_code() -> str:
    """16 symbols, 5 bits each (80 bits). A byte masked to 5 bits is uniform."""
    return "".join(RECOVERY_ALPHABET[b & 31] for b in secrets.token_bytes(RECOVERY_LENGTH))


def format_recovery_code(code: str) -> str:
    """Four groups of four, so it can be copied in pieces and checked by eye."""
    return "-".join(code[i : i + 4] for i in range(0, len(code), 4))


def normalise_recovery_code(text: str) -> str:
    return "".join(ch for ch in (text or "").upper() if ch.isalnum())


def is_well_formed_code(normalised: str) -> bool:
    return len(normalised) == RECOVERY_LENGTH and all(ch in RECOVERY_ALPHABET for ch in normalised)


def _env_bytes(name: str) -> bytes | None:
    """Read a 32-byte key that may be stored as hex or base64, as Node does."""
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return None
    if len(raw) == 64 and all(c in "0123456789abcdefABCDEF" for c in raw):
        candidate = bytes.fromhex(raw)
    else:
        try:
            candidate = base64.b64decode(raw, validate=True)
        except Exception:  # noqa: BLE001 - not base64, fall through to the derived key
            return None
    return candidate if len(candidate) == 32 else None


_cached_key: bytes | None = None


def _recovery_key() -> bytes:
    """RECOVERY_CODE_KEY, or the JWT_SECRET-derived fallback the Node app uses.

    The fallback must stay identical on both sides or codes sealed by one app
    cannot be opened by the other.
    """
    global _cached_key
    if _cached_key is not None:
        return _cached_key
    key = _env_bytes("RECOVERY_CODE_KEY")
    if key is not None:
        _cached_key = key
        return _cached_key
    secret = (os.environ.get("JWT_SECRET") or "dev-only-insecure-secret").encode()
    # HKDF-SHA256(secret, salt="receiptguard", info="recovery-code-v1", 32)
    _cached_key = _hkdf_sha256(secret, b"receiptguard", b"recovery-code-v1", 32)
    return _cached_key


def _hkdf_sha256(secret: bytes, salt: bytes, info: bytes, length: int) -> bytes:
    prk = hmac.new(salt, secret, hashlib.sha256).digest()
    out, block, counter = b"", b"", 1
    while len(out) < length:
        block = hmac.new(prk, block + info + bytes([counter]), hashlib.sha256).digest()
        out += block
        counter += 1
    return out[:length]


def seal_recovery_code(code: str) -> str:
    """AES-256-GCM as `v1.<iv>.<tag>.<ciphertext>`, all standard base64."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    iv = secrets.token_bytes(12)
    data = AESGCM(_recovery_key()).encrypt(iv, code.encode(), None)
    # AESGCM appends the 16-byte tag to the ciphertext.
    ciphertext, tag = data[:-16], data[-16:]
    b64 = lambda b: base64.b64encode(b).decode()  # noqa: E731
    return f"v1.{b64(iv)}.{b64(tag)}.{b64(ciphertext)}"


def open_recovery_code(sealed: str | None) -> str | None:
    """The stored code, or None if the value is not ours or the key changed."""
    if not sealed:
        return None
    parts = sealed.split(".")
    if len(parts) != 4 or parts[0] != "v1":
        return None
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    try:
        iv = base64.b64decode(parts[1], validate=True)
        tag = base64.b64decode(parts[2], validate=True)
        ciphertext = base64.b64decode(parts[3], validate=True)
        return AESGCM(_recovery_key()).decrypt(iv, ciphertext + tag, None).decode()
    except Exception:  # noqa: BLE001 - a foreign/rotated value is simply not ours
        return None


# ── sessions: HMAC-SHA256 JWT ──────────────────────────────────────────────

TOKEN_TTL_SECONDS = 60 * 60 * 24 * 14  # 14 days


def jwt_secret_configured() -> bool:
    """Whether sensitive new features may trust the built-in JWT identity."""
    secret = os.environ.get("JWT_SECRET", "")
    return bool(secret.strip()) and secret != "dev-only-insecure-secret"


def _jwt_secret() -> bytes:
    return (os.environ.get("JWT_SECRET") or "dev-only-insecure-secret").encode()


def _b64url(raw: bytes) -> str:
    return base64.b64encode(raw).decode().replace("+", "-").replace("/", "_").rstrip("=")


def _from_b64url(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.b64decode(text.replace("-", "+").replace("_", "/") + padding)


def sign_token(user_id: str, email: str, role: str) -> str:
    import json

    header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    now = int(time.time())
    body = _b64url(
        json.dumps(
            {"sub": user_id, "email": email, "role": role, "iat": now, "exp": now + TOKEN_TTL_SECONDS},
            separators=(",", ":"),
        ).encode()
    )
    sig = _b64url(hmac.new(_jwt_secret(), f"{header}.{body}".encode(), hashlib.sha256).digest())
    return f"{header}.{body}.{sig}"


def verify_token(token: str) -> dict[str, Any] | None:
    """Claims, or None for a bad signature or an expired token."""
    import json

    if not token:
        return None
    parts = token.split(".")
    if len(parts) != 3:
        return None
    header, body, sig = parts
    expected = _b64url(hmac.new(_jwt_secret(), f"{header}.{body}".encode(), hashlib.sha256).digest())
    if not hmac.compare_digest(expected.encode(), sig.encode()):
        return None
    try:
        payload = json.loads(_from_b64url(body))
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(payload, dict):
        return None
    exp = payload.get("exp")
    if not isinstance(exp, (int, float)) or exp < time.time():
        return None
    return payload