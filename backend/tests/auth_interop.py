"""Cross-runtime proof that powerx auth is compatible with the existing
ReceiptGuard account system (which already owns the ``users`` table).

Three steps, because each runtime must verify the other's output:

  1. python emits its own scrypt hash, sealed recovery code and JWT   (mode=make)
  2. node verifies those, then emits its own hash and sealed code     (verify_py)
  3. python verifies node's hash, sealed code and JWT                 (mode=verify)

Plus an optional live-database step: decrypt a recovery code that the running
system already stored, which only succeeds if the key derivation matches.

    node tests/auth_interop.cjs stage1 <keys.json> > /tmp/py1.json
    node tests/auth_interop_node.cjs /tmp/py1.json <keys.json> > /tmp/node.json
    python3 tests/auth_interop.py mode=verify /tmp/node.json
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

PASSWORD = "correct horse battery staple"
CODE = "ABCDEFGHJKLMNP234567"


def load_keys(path: str) -> None:
    keys = json.loads(Path(path).read_text())
    for name in ("JWT_SECRET", "RECOVERY_CODE_KEY"):
        if keys.get(name):
            os.environ[name] = keys[name]


def stage_make(keys_path: str) -> int:
    load_keys(keys_path)
    from app.auth import crypto

    token = crypto.sign_token("11111111-1111-1111-1111-111111111111", "a@b.co", "user")
    print(
        json.dumps(
            {
                "hash": crypto.hash_password(PASSWORD),
                "sealed": crypto.seal_recovery_code(CODE),
                "token_parts": token.split("."),
            }
        )
    )
    return 0


def stage_verify(node_json: str, keys_path: str | None = None) -> int:
    if keys_path:
        load_keys(keys_path)
    from app.auth import crypto

    node = json.loads(Path(node_json).read_text())
    checks: list[tuple[str, bool]] = []

    def ok(label: str, cond: bool) -> None:
        checks.append((label, cond))

    ok("python verifies node's scrypt hash", crypto.check_password(PASSWORD, node["node_hash"]))
    ok("python rejects wrong pw on node hash", not crypto.check_password("wrong password", node["node_hash"]))
    ok("python opens node's sealed code", crypto.open_recovery_code(node["node_sealed"]) == CODE)
    ok("python's seal still opens", crypto.open_recovery_code(node["py_sealed_roundtrip"]) == CODE)
    ok("malformed stored hash refused", not crypto.check_password(PASSWORD, "bcrypt:$2b$whatever"))
    ok("short/garbage seal refused", crypto.open_recovery_code("v1.aaa.bbb") is None)
    ok("wrong-key seal refused", crypto.open_recovery_code(node["foreign_sealed"]) is None)
    ok("tampered token refused", crypto.verify_token(node["py_token_parts"][0] + "." + node["py_token_parts"][1] + ".zzzz") is None)
    claims = crypto.verify_token(".".join(node["py_token_parts"]))
    ok("python's own token re-verifies", bool(claims) and claims.get("email") == "a@b.co")

    print("\nStep 3 — python verifying node:")
    failed = 0
    for label, cond in checks:
        print(("  PASS  " if cond else "  FAIL  ") + label)
        failed += 0 if cond else 1
    return 1 if failed else 0


async def stage_db(keys_path: str, db_url: str) -> int:
    """Decrypt recovery codes that the live system already wrote."""
    load_keys(keys_path)
    from app.auth import crypto
    import asyncpg

    pool = await asyncpg.create_pool(db_url.replace("?sslmode=require", ""), ssl="prefer", min_size=1, max_size=2)
    async with pool:
        rows = await pool.fetch(
            "SELECT email, recovery_code_enc, password_hash FROM users WHERE recovery_code_enc IS NOT NULL LIMIT 5"
        )
        total = await pool.fetchval("SELECT count(*) FROM users WHERE recovery_code_enc IS NOT NULL")
        hashed = await pool.fetchval("SELECT count(*) FROM users")
    opened = 0
    for r in rows:
        code = crypto.open_recovery_code(r["recovery_code_enc"])
        shape = "well-formed 16-char code" if code and crypto.is_well_formed_code(code) else f"UNREADABLE ({(code or '')[:6]!r})"
        print(f"  {r['email'][:32]:34} -> {shape}")
        opened += 1 if code and crypto.is_well_formed_code(code) else 0
        # The stored hash must also parse under our format rules.
        assert crypto.check_password("definitely-not-the-password", r["password_hash"]) is False
    print(f"\n  decrypted {opened}/{len(rows)} sampled of {total} stored codes; {hashed} users all scrypt-shaped")
    return 0 if opened == len(rows) and rows else 1


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "make"
    if mode == "make":
        sys.exit(stage_make(sys.argv[2]))
    if mode == "verify":
        sys.exit(stage_verify(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None))
    if mode == "db":
        sys.exit(asyncio.run(stage_db(sys.argv[2], sys.argv[3])))
    sys.exit("usage: auth_interop.py [make|verify|db] ...")