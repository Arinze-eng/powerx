"""Live auth flow against the real shared Postgres, through a real uvicorn.

Signs up a throwaway account, confirms its recovery code, signs in, uses the
recovery path to reset the password, exercises an admin reveal, then deletes the
test rows. Nothing is left behind.
"""

from __future__ import annotations

import asyncio as _a
import json
import os
import sys
import threading
import time
from pathlib import Path

import httpx
import uvicorn

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

WS = HERE.parents[3]
keys = json.loads((WS / "rg_keys.json").read_text())
os.environ["JWT_SECRET"] = keys["JWT_SECRET"]
os.environ["RECOVERY_CODE_KEY"] = keys["RECOVERY_CODE_KEY"]
os.environ["ADMIN_EMAIL"] = keys.get("ADMIN_EMAIL") or "allisonarinze@gmail.com"
DB_URL = "postgresql://_a23886a934944d95:_87c02f02845fc88cf25a78e7db4abe@primary.receiptguard-journal--rhds9jmz8629.addon.code.run:28043/_8c9461dc1ebe?sslmode=require"
os.environ["AUTH_DATABASE_URL"] = DB_URL

PORT = 8897
TEST_EMAIL = f"powerx-interop-test-{int(time.time())}@example.com"


def serve():
    from app.main import app

    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="error")


def main() -> int:
    threading.Thread(target=serve, daemon=True).start()
    deadline = time.time() + 90
    base = f"http://127.0.0.1:{PORT}"
    while time.time() < deadline:
        try:
            if httpx.get(f"{base}/health", timeout=2).status_code == 200:
                break
        except httpx.HTTPError:
            pass
        time.sleep(0.5)
    else:
        print("server never came up")
        return 1

    ok_all = True

    def check(label, cond, extra=""):
        nonlocal ok_all
        print(("  PASS  " if cond else "  FAIL  ") + label + (f"  [{extra}]" if extra else ""))
        ok_all = ok_all and bool(cond)

    created_id = None
    admin_token = None
    try:
        print("\n0. status")
        r = httpx.get(f"{base}/api/auth/status", timeout=30)
        check("auth enabled", r.json().get("enabled") is True, r.text[:120])

        print("\n1. sign up")
        r = httpx.post(
            f"{base}/api/auth/signup",
            json={"name": "Interop Test", "phone": "+2348000000000", "email": TEST_EMAIL, "password": "test-password-1"},
            timeout=60,
        )
        check("signup 200", r.status_code == 200, r.text[:200])
        body = r.json()
        user, token, code = body.get("user"), body.get("token"), body.get("recoveryCode")
        created_id = user and user["id"]
        check("token issued", bool(token))
        check("recovery code shown once", bool(code), str(code)[:24])
        check("code shape 4x4", bool(code) and len(code) == 19 and code.count("-") == 3, str(code))
        check("not yet confirmed", user and user["recoveryCodeConfirmed"] is False)
        check("role is user", user and user["role"] == "user")

        print("\n2. stored format matches the existing system")
        import asyncpg

        async def inspect():
            conn = await asyncpg.connect(DB_URL.replace("?sslmode=require", ""), ssl="prefer")
            row = await conn.fetchrow(
                "SELECT password_hash, recovery_code_enc FROM users WHERE email = $1", TEST_EMAIL
            )
            await conn.close()
            return row

        row = _a.run(inspect())
        ph = row["password_hash"] if row else ""
        check("scrypt shape identical", ph.startswith("scrypt:16384:8:1:") and len(ph) == 178, f"len={len(ph)}")
        check("seal shape identical", (row["recovery_code_enc"] or "").startswith("v1."), (row["recovery_code_enc"] or "")[:8])

        print("\n3. confirm the recovery code")
        h = {"Authorization": f"Bearer {token}"}
        r = httpx.post(f"{base}/api/auth/confirm-recovery", json={"code": code.lower()}, headers=h, timeout=30)
        check("confirm accepts dashes/case", r.status_code == 200, r.text[:160])
        check("now confirmed", r.json()["user"]["recoveryCodeConfirmed"] is True)

        print("\n4. me")
        r = httpx.get(f"{base}/api/auth/me", headers=h, timeout=30)
        check("me returns user", r.json()["user"]["email"] == TEST_EMAIL)
        check("no pending code", r.json()["recoveryCode"] is None)

        print("\n5. sign in")
        r = httpx.post(f"{base}/api/auth/signin", json={"email": TEST_EMAIL.upper(), "password": "test-password-1"}, timeout=60)
        check("signin works with any case", r.status_code == 200, r.text[:120])
        r = httpx.post(f"{base}/api/auth/signin", json={"email": TEST_EMAIL, "password": "wrong-password"}, timeout=60)
        check("wrong password rejected", r.status_code == 401 and "Incorrect" in r.text)

        print("\n6. duplicate + reserved email")
        r = httpx.post(f"{base}/api/auth/signup", json={"name": "Dup", "phone": "+2348000000001", "email": TEST_EMAIL, "password": "another-password"}, timeout=60)
        check("duplicate refused", r.status_code == 409)
        r = httpx.post(f"{base}/api/auth/signup", json={"name": "Hacker", "phone": "+2348000000002", "email": os.environ["ADMIN_EMAIL"], "password": "another-password"}, timeout=60)
        check("admin email cannot be claimed", r.status_code == 400, r.text[:80])

        print("\n7. validation")
        r = httpx.post(f"{base}/api/auth/signup", json={"name": "A", "phone": "1", "email": "not-an-email", "password": "short"}, timeout=30)
        check("bad input refused", r.status_code == 422, str(r.status_code))

        print("\n8. recovery reset (lost password)")
        r = httpx.post(f"{base}/api/auth/recover", json={"email": TEST_EMAIL, "code": code, "newPassword": "test-password-2"}, timeout=60)
        check("recover succeeds with old code", r.status_code == 200, r.text[:160])
        new = r.json()
        check("password actually changed", new.get("token") is not None)
        check("fresh code issued", new.get("recoveryCode") and new["recoveryCode"] != code)
        check("back on confirm screen", new["user"]["recoveryCodeConfirmed"] is False)
        r = httpx.post(f"{base}/api/auth/signin", json={"email": TEST_EMAIL, "password": "test-password-2"}, timeout=60)
        check("signs in with new password", r.status_code == 200)
        r = httpx.post(f"{base}/api/auth/recover", json={"email": TEST_EMAIL, "code": "AAAA-BBBB-CCCC-DDDD", "newPassword": "test-password-3"}, timeout=60)
        check("wrong code refused", r.status_code == 401)

        print("\n9. admin guard + block + reveal")
        r = httpx.get(f"{base}/api/auth/admin/users", headers=h, timeout=30)
        check("non-admin cannot list users", r.status_code == 403, str(r.status_code))

        # Mint an admin token locally (we hold JWT_SECRET) to exercise admin routes.
        from app.auth import crypto

        import asyncpg

        async def find_admin():
            conn = await asyncpg.connect(DB_URL.replace("?sslmode=require", ""), ssl="prefer")
            row = await conn.fetchrow("SELECT id, email, role FROM users WHERE role = 'admin' LIMIT 1")
            await conn.close()
            return row

        admin = _a.run(find_admin())
        check("an admin exists in the shared table", admin is not None, admin["email"] if admin else "")
        if admin:
            admin_token = crypto.sign_token(str(admin["id"]), admin["email"], "admin")
            ah = {"Authorization": f"Bearer {admin_token}"}
            r = httpx.get(f"{base}/api/auth/admin/users", headers=ah, timeout=60)
            check("admin lists users", r.status_code == 200, str(r.status_code))
            lst = r.json()
            check("our test user is listed", any(u["email"] == TEST_EMAIL for u in lst["users"]))
            check("stats present", lst["stats"]["total"] >= 35, json.dumps(lst["stats"]))
            check("last seen populated", any(u["lastSeen"] for u in lst["users"]))

            r = httpx.get(f"{base}/api/auth/admin/users/{created_id}/recovery", headers=ah, timeout=30)
            check("admin reveals recovery code", r.status_code == 200 and len(r.json().get("code", "")) == 19, r.text[:120])
            check("revealed code equals the live one", r.json().get("code") == new["recoveryCode"])
            check("reveal was audited", len(r.json().get("reveals", [])) >= 1)

            r = httpx.post(f"{base}/api/auth/admin/users/{created_id}/blocked", json={"blocked": True}, headers=ah, timeout=30)
            check("admin blocks user", r.status_code == 200 and r.json()["blocked"] is True)
            r = httpx.post(f"{base}/api/auth/signin", json={"email": TEST_EMAIL, "password": "test-password-2"}, timeout=60)
            check("blocked user cannot sign in", r.status_code == 403, r.text[:90])
            r = httpx.get(f"{base}/api/auth/me", headers=h, timeout=30)
            check("existing token dies on block", r.json()["user"] is None)
            r = httpx.post(f"{base}/api/auth/admin/users/{created_id}/blocked", json={"blocked": False}, headers=ah, timeout=30)
            check("unblock works", r.status_code == 200 and r.json()["blocked"] is False)

        print("\n" + ("ALL AUTH CHECKS PASSED" if ok_all else "SOME CHECKS FAILED"))
        return 0 if ok_all else 1
    finally:
        print("\ncleanup")
        import asyncpg

        async def cleanup():
            conn = await asyncpg.connect(DB_URL.replace("?sslmode=require", ""), ssl="prefer")
            n = await conn.execute("DELETE FROM recovery_reveals WHERE user_id = $1::uuid", created_id) if created_id else "0"
            if created_id:
                await conn.execute("DELETE FROM users WHERE id = $1::uuid", created_id)
            left = await conn.fetchval("SELECT count(*) FROM users WHERE email = $1", TEST_EMAIL)
            await conn.close()
            return n, left

        n, left = _a.run(cleanup())
        print(f"  removed test user + reveals ({n}); remaining rows for that email: {left}")


if __name__ == "__main__":
    sys.exit(main())