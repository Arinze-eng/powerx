"""Daily free AI credits: pure rules plus a Postgres integration pass.

The integration tests use a temporary schema in a throwaway database. Point
POWERX_TEST_DATABASE_URL or TEST_AI_JOBS_DATABASE_URL at one. Without either,
the database tests are skipped.
"""

import asyncio
import os
import uuid
from datetime import date, datetime, timedelta, timezone

import pytest

from app.ai import jobs
from app.auth import db
from app.billing import service

TEST_URL = (os.environ.get("POWERX_TEST_DATABASE_URL") or os.environ.get("TEST_AI_JOBS_DATABASE_URL") or "").strip()
needs_db = pytest.mark.skipif(not TEST_URL, reason="No disposable PostgreSQL test URL configured")


# ---- pure rules -----------------------------------------------------------

def test_default_daily_allowance_is_300():
    assert service.DEFAULT_DAILY_FREE_CREDITS == 300
    assert service.parse_daily_quota(None) == 300
    assert service.parse_daily_quota("") == 300
    assert service.parse_daily_quota("not a number") == 300


def test_parse_daily_quota_accepts_admin_values_and_rejects_out_of_range():
    assert service.parse_daily_quota("0") == 0
    assert service.parse_daily_quota(" 750 ") == 750
    assert service.parse_daily_quota("-1") == 300
    assert service.parse_daily_quota(str(service.MAX_DAILY_FREE_CREDITS + 1)) == 300


def test_free_credits_reset_on_a_new_day():
    today = date(2026, 12, 7)
    assert service.free_credits_left(300, today, 300, today) == 0
    assert service.free_credits_left(300, today, 120, today) == 180
    # Yesterday's usage does not count today.
    assert service.free_credits_left(300, date(2026, 12, 6), 300, today) == 300
    # Never stamped (new user) is a full allowance.
    assert service.free_credits_left(300, None, 0, today) == 300


def test_lowering_the_allowance_below_usage_never_goes_negative():
    today = date(2026, 12, 7)
    assert service.free_credits_left(50, today, 300, today) == 0


def test_next_reset_is_utc_midnight():
    reset = service.next_utc_midnight(date(2026, 12, 7))
    assert reset == datetime(2026, 12, 8, tzinfo=timezone.utc)


# ---- Postgres integration -------------------------------------------------

async def _reset_database():
    pool = await db.get_pool()
    await pool.execute("""
        CREATE TABLE users (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            email TEXT NOT NULL DEFAULT '',
            name TEXT NOT NULL DEFAULT '',
            phone TEXT NOT NULL DEFAULT '',
            blocked BOOLEAN NOT NULL DEFAULT false,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
    """)
    await pool.execute("""
        CREATE TABLE app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL DEFAULT '',
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
    """)
    service._schema_ready = False


def _run(scenario, monkeypatch):
    """Isolate each scenario in its own schema, never dropping shared tables."""
    asyncpg = pytest.importorskip("asyncpg")

    async def wrapper():
        schema = "test_billing_" + uuid.uuid4().hex
        admin = await asyncpg.connect(TEST_URL)
        pool = None
        try:
            await admin.execute(f'CREATE SCHEMA "{schema}"')
            pool = await asyncpg.create_pool(TEST_URL, min_size=1, max_size=5,
                                             server_settings={"search_path": schema})

            async def get_pool():
                return pool

            monkeypatch.setattr(db, "get_pool", get_pool)
            monkeypatch.setattr(service, "_schema_ready", False)
            monkeypatch.setattr(service, "_schema_lock", asyncio.Lock())
            await _reset_database()
            return await scenario()
        finally:
            if pool is not None:
                await pool.close()
            await admin.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
            await admin.close()

    return asyncio.run(wrapper())


async def _new_user(credits: int = 0) -> str:
    await service.ensure_schema()
    pool = await db.get_pool()
    user_id = await pool.fetchval("INSERT INTO users(email) VALUES($1) RETURNING id", f"u{os.urandom(4).hex()}@x.test")
    if credits:
        await pool.execute("UPDATE users SET credits = $2 WHERE id = $1", user_id, credits)
    return str(user_id)


async def _user_row(user_id: str):
    pool = await db.get_pool()
    return await pool.fetchrow("SELECT credits, powerx_daily_day, powerx_daily_used FROM users WHERE id = $1::uuid", user_id)


async def _entitled(user_id: str) -> bool:
    return await service.has_entitlement(user_id)


@needs_db
def test_new_user_spends_free_credits_before_paid(monkeypatch):
    async def scenario():
        user = await _new_user(credits=5)
        ref, remaining = await service.charge_ai_call(user)
        row = await _user_row(user)
        assert row["credits"] == 5  # paid pool untouched
        assert row["powerx_daily_used"] == 1
        assert remaining == 299 + 5
        wallet = await service.wallet(user)
        assert wallet == {
            "credits": 5,
            "freeCredits": 299,
            "dailyFreeCredits": 300,
            "freeCreditsResetAt": wallet["freeCreditsResetAt"],
            "esp32CompileAccess": False,
            "esp32CompileExpiresAt": None,
            "serverTaskAccess": True,
            "serverTaskExpiresAt": None,
        }
        assert ref.startswith("ai:")

    _run(scenario, monkeypatch)


@needs_db
def test_paid_credits_are_used_once_daily_allowance_is_gone(monkeypatch):
    async def scenario():
        user = await _new_user(credits=2)
        pool = await db.get_pool()
        await pool.execute(
            "UPDATE users SET powerx_daily_day = $2, powerx_daily_used = 300 WHERE id = $1",
            user,
            service.utc_today(),
        )
        _, remaining = await service.charge_ai_call(user)
        row = await _user_row(user)
        assert row["credits"] == 1
        assert row["powerx_daily_used"] == 300
        assert remaining == 1
        source = await pool.fetchval("SELECT source FROM credit_ledger WHERE user_id = $1", user)
        assert source == "paid"

    _run(scenario, monkeypatch)


@needs_db
def test_no_free_and_no_paid_credits_is_refused(monkeypatch):
    async def scenario():
        user = await _new_user(credits=0)
        pool = await db.get_pool()
        await pool.execute("INSERT INTO app_settings(key, value) VALUES($1, '0')", service.DAILY_FREE_SETTING_KEY)
        with pytest.raises(ValueError, match="No credits remaining"):
            await service.charge_ai_call(user)
        assert await pool.fetchval("SELECT count(*) FROM credit_ledger") == 0

    _run(scenario, monkeypatch)


@needs_db
def test_daily_allowance_resets_the_next_utc_day(monkeypatch):
    async def scenario():
        user = await _new_user(credits=0)
        pool = await db.get_pool()
        yesterday = service.utc_today() - timedelta(days=1)
        await pool.execute(
            "UPDATE users SET powerx_daily_day = $2, powerx_daily_used = 300 WHERE id = $1", user, yesterday
        )
        wallet = await service.wallet(user)
        assert wallet["freeCredits"] == 300
        await service.charge_ai_call(user)
        row = await _user_row(user)
        assert row["powerx_daily_day"] == service.utc_today()
        assert row["powerx_daily_used"] == 1

    _run(scenario, monkeypatch)


@needs_db
def test_refund_returns_the_free_credit_not_a_paid_one(monkeypatch):
    async def scenario():
        user = await _new_user(credits=4)
        ref, _ = await service.charge_ai_call(user)
        await service.refund_ai_call(user, ref)
        await service.refund_ai_call(user, ref)  # retries must not refund twice
        row = await _user_row(user)
        assert row["powerx_daily_used"] == 0
        assert row["credits"] == 4
        pool = await db.get_pool()
        refunds = await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE kind = 'refund'")
        assert refunds == 1

    _run(scenario, monkeypatch)


@needs_db
def test_refund_of_paid_charge_returns_paid_credit(monkeypatch):
    async def scenario():
        user = await _new_user(credits=3)
        pool = await db.get_pool()
        await pool.execute(
            "UPDATE users SET powerx_daily_day = $2, powerx_daily_used = 300 WHERE id = $1",
            user,
            service.utc_today(),
        )
        ref, _ = await service.charge_ai_call(user)
        assert (await _user_row(user))["credits"] == 2
        await service.refund_ai_call(user, ref)
        assert (await _user_row(user))["credits"] == 3

    _run(scenario, monkeypatch)


@needs_db
def test_admin_can_change_the_daily_allowance(monkeypatch):
    async def scenario():
        assert await service.daily_free_quota() == 300
        assert await service.set_daily_free_quota(750, "admin-1") == 750
        assert await service.daily_free_quota() == 750
        assert await service.set_daily_free_quota(0, "admin-1") == 0
        user = await _new_user(credits=1)
        with pytest.raises(ValueError, match="No credits remaining"):
            pool = await db.get_pool()
            await pool.execute("UPDATE users SET credits = 0 WHERE id = $1", user)
            await service.charge_ai_call(user)
        with pytest.raises(ValueError):
            await service.set_daily_free_quota(-1, "admin-1")

    _run(scenario, monkeypatch)


@needs_db
def test_esp32_payment_and_admin_grant_are_idempotent(monkeypatch):
    async def scenario():
        user = await _new_user()
        pool = await db.get_pool()
        await pool.execute("UPDATE users SET email = $2 WHERE id = $1", user, "esp32@x.test")
        tx = {
            "id": "esp32-tx-1",
            "tx_ref": "esp32-ref-1",
            "status": "successful",
            "currency": "NGN",
            "amount": 15000,
            "customer": {"email": "esp32@x.test"},
        }
        first = await service.credit_verified_transaction(tx, expected_user_id=user)
        second = await service.credit_verified_transaction(tx, expected_user_id=user)
        assert first["entitlement"] == service.ESP32_ENTITLEMENT
        assert second["duplicate"] is True
        assert await _entitled(user)
        audit = await pool.fetch("SELECT entitlement, action FROM powerx_entitlement_audit WHERE user_id = $1", user)
        assert {(row["entitlement"], row["action"]) for row in audit} == {
            (service.ESP32_ENTITLEMENT, "grant"),
            (service.SERVER_TASK_ENTITLEMENT, "grant"),
        }
        assert len(audit) == 2  # duplicate payment created no extra grants
        assert await service.has_entitlement(user, service.SERVER_TASK_ENTITLEMENT)
        wallet = await service.wallet(user)
        assert wallet["esp32CompileAccess"] and wallet["serverTaskAccess"]
        async with pool.acquire() as conn:
            async with conn.transaction():
                await jobs._require_job_access(conn, user, lock=True)

        admin = await _new_user()
        assert await service.grant_esp32_access(user, admin, "test grant") is False
        assert await service.revoke_esp32_access(user, admin, "test revoke") is True
        assert not await _entitled(user)
        assert await service.has_entitlement(user, service.SERVER_TASK_ENTITLEMENT)
        assert await service.revoke_entitlement(user, service.SERVER_TASK_ENTITLEMENT, admin)
        wallet = await service.wallet(user)
        assert not wallet["esp32CompileAccess"] and wallet["serverTaskAccess"]
        assert wallet["serverTaskExpiresAt"] is None
        async with pool.acquire() as conn:
            async with conn.transaction():
                await jobs._require_job_access(conn, user, lock=True)
        await pool.execute("UPDATE users SET blocked=true WHERE id=$1::uuid", user)
        wallet = await service.wallet(user)
        assert not wallet["serverTaskAccess"] and wallet["serverTaskExpiresAt"] is None
        async with pool.acquire() as conn:
            with pytest.raises(jobs.JobAccessDenied):
                await jobs._require_job_access(conn, user)

    _run(scenario, monkeypatch)


@needs_db
def test_requery_wrong_user_does_not_grant_access(monkeypatch):
    async def scenario():
        owner = await _new_user()
        other = await _new_user()
        pool = await db.get_pool()
        await pool.execute("UPDATE users SET email = $2 WHERE id = $1", owner, "owner@x.test")
        tx = {
            "id": "esp32-tx-owner",
            "tx_ref": "esp32-ref-owner",
            "status": "successful",
            "currency": "NGN",
            "amount": 15000,
            "customer": {"email": "owner@x.test"},
        }
        result = await service.credit_verified_transaction(tx, expected_user_id=other)
        assert result["status"] == "wrong_user"
        assert not await _entitled(owner)
        assert not await _entitled(other)

    _run(scenario, monkeypatch)


def test_admin_users_reports_account_eligibility_not_entitlement(monkeypatch):
    from app.auth import routes

    async def ensure_schema(): pass
    async def list_users(search):
        base = {"name": "User", "phone": "", "email": "u@example.com", "role": "user",
                "last_seen": None, "created_at": None, "recovery_confirmed_at": None,
                "esp32_compile_expires_at": None}
        return [dict(base, id="one", blocked=False), dict(base, id="two", blocked=True)]
    async def stats(): return {}
    monkeypatch.setattr(routes.billing_service, "ensure_schema", ensure_schema)
    monkeypatch.setattr(routes.store, "list_users", list_users)
    monkeypatch.setattr(routes.store, "user_stats", stats)
    users = asyncio.run(routes.admin_users(search="", admin={"email": "admin@example.com"}))["users"]
    assert [u["serverTaskAccess"] for u in users] == [True, False]
    assert [u["serverTaskExpiresAt"] for u in users] == [None, None]
    assert not any(u["esp32CompileAccess"] for u in users)


def test_public_esp32_plan_does_not_sell_free_server_tasks():
    from app.billing.routes import credit_packs
    plan = asyncio.run(credit_packs())["plans"][0]
    assert plan["entitlements"] == [service.ESP32_ENTITLEMENT]
    assert "server" not in plan["label"].lower()


@needs_db
def test_expired_admin_grant_renews_and_duplicate_payments_do_not_extend(monkeypatch):
    async def scenario():
        user = await _new_user()
        admin = await _new_user()
        pool = await db.get_pool()
        await pool.execute("UPDATE users SET email = $2 WHERE id = $1::uuid", user, "renew@x.test")
        assert await service.grant_esp32_access(user, admin)
        assert not await service.grant_esp32_access(user, admin)
        await pool.execute("UPDATE powerx_entitlements SET expires_at = now() - interval '1 day' WHERE user_id = $1::uuid", user)
        assert await service.grant_esp32_access(user, admin)
        assert await service.has_entitlement(user)
        assert await pool.fetchval("SELECT count(*) FROM powerx_entitlement_audit WHERE user_id = $1::uuid", user) == 2
        tx = {"id": "renew-paid", "tx_ref": "renew-ref", "status": "successful", "currency": "NGN", "amount": 15000, "customer": {"email": "renew@x.test"}}
        assert (await service.credit_verified_transaction(tx))["status"] == "credited"
        expiry = await pool.fetchval("SELECT expires_at FROM powerx_entitlements WHERE user_id = $1::uuid AND entitlement = $2", user, service.ESP32_ENTITLEMENT)
        assert (await service.credit_verified_transaction(tx))["duplicate"] is True
        assert await pool.fetchval("SELECT expires_at FROM powerx_entitlements WHERE user_id = $1::uuid AND entitlement = $2", user, service.ESP32_ENTITLEMENT) == expiry
        assert await service.revoke_esp32_access(user, admin)
        assert not await service.revoke_esp32_access(user, admin)
        assert await service.grant_esp32_access(user, admin)
        assert await service.has_entitlement(user)
        assert await pool.fetchval("SELECT count(*) FROM powerx_entitlement_audit WHERE user_id = $1::uuid AND entitlement = $2", user, service.ESP32_ENTITLEMENT) == 5
    _run(scenario, monkeypatch)


@needs_db
def test_bulk_esp32_grant_matches_individual_compile_access_and_admin_list(monkeypatch):
    from app.api.routes import compile as compile_routes
    from app.auth import store
    from unittest.mock import AsyncMock
    from starlette.requests import Request

    async def scenario():
        admin, individual, bulk, blocked, paid = [await _new_user() for _ in range(5)]
        pool = await db.get_pool()
        # Only columns used by the real account app: no overlay-only fields.
        await pool.execute('''ALTER TABLE users ADD COLUMN role text DEFAULT 'user',
            ADD COLUMN last_seen timestamptz, ADD COLUMN recovery_confirmed_at timestamptz''')
        await pool.execute('UPDATE users SET blocked = true WHERE id = $1::uuid', blocked)
        await service.grant_esp32_access(individual, admin)
        await service.grant_esp32_access(paid, admin)
        paid_until = await pool.fetchval('''UPDATE powerx_entitlements
            SET source = 'payment', expires_at = now() + interval '60 days'
            WHERE user_id = $1::uuid RETURNING expires_at''', paid)
        assert not await service.has_entitlement(bulk)
        assert await service.set_all_esp32_access(True, admin) == 5
        assert await service.set_all_esp32_access(True, admin) == 0
        assert await service.has_entitlement(bulk)
        assert await service.has_entitlement(individual)
        assert not await service.has_entitlement(blocked)
        assert not (await service.wallet(blocked))['esp32CompileAccess']
        assert (await service.wallet(bulk))['esp32CompileAccess']
        assert (await service.entitlement_status(paid))['expiresAt'] == paid_until.isoformat()
        assert (await service.entitlements_for(bulk))[service.ESP32_ENTITLEMENT]['active']
        rows = {str(row['id']): row for row in await store.list_users()}
        assert rows[bulk]['esp32_compile_expires_at'] is not None
        assert rows[blocked]['esp32_compile_expires_at'] is None
        assert (await store.list_users(rows[bulk]['email']))[0]['id'] == rows[bulk]['id']
        future = await _new_user()
        assert not await service.has_entitlement(future)

        monkeypatch.setattr(compile_routes.auth_routes.crypto, 'jwt_secret_configured', lambda: True)
        location = AsyncMock(return_value='server')
        monkeypatch.setattr(compile_routes.compiler_settings, 'esp32_compile_location', location)
        monkeypatch.setattr(compile_routes, 'COMPILE_JOBS', {})
        monkeypatch.setattr(compile_routes, 'JOB_BY_KEY', {})
        monkeypatch.setattr(compile_routes, '_resolve_queue_priority', AsyncMock(return_value=(100, 'free', None)))
        monkeypatch.setattr(compile_routes, '_resolve_compile_scope', AsyncMock(return_value=(None, None)))
        monkeypatch.setattr(compile_routes, '_admit_compile', AsyncMock(return_value=(None, False, None, None)))
        monkeypatch.setattr(compile_routes, '_compile_job', AsyncMock())
        monkeypatch.setattr(compile_routes, '_github_actions_compile_job', AsyncMock())
        monkeypatch.setattr(compile_routes.github_actions_compile, 'enabled', lambda: True)
        body = compile_routes.CompileRequest(code='void setup(){} void loop(){}', board_fqbn='esp32:esp32:esp32')
        request = Request({'type': 'http', 'method': 'POST', 'path': '/compile/start', 'headers': []})
        for mode, lane in [('server', 'light'), ('browser', 'github_actions')]:
            location.return_value = mode
            for user in (bulk, individual):
                job = await compile_routes.compile_start(body, request, user_id=user)
                assert compile_routes.COMPILE_JOBS[job.job_id]['lane'] == lane
                assert (await compile_routes.compile_status(job.job_id, user_id=user)).state == 'pending'
            denied = await compile_routes.compile_start(body, request, user_id=future)
            assert denied.status_code == 402
        await pool.execute("UPDATE powerx_esp32_bulk_overrides SET expires_at = now() - interval '1 day' WHERE user_id = $1::uuid", bulk)
        assert not await service.has_entitlement(bulk)
        assert await service.set_all_esp32_access(True, admin) == 2  # expired + new signup
        assert await service.has_entitlement(bulk)
        await service.set_all_esp32_access(False, admin)
        assert not await service.has_entitlement(bulk)
        assert await service.grant_esp32_access(bulk, admin)
        assert await service.has_entitlement(bulk)
    _run(scenario, monkeypatch)

@pytest.mark.asyncio
async def test_charge_reference_optional_for_existing_callers(monkeypatch):
    class Context:
        async def __aenter__(self): return self
        async def __aexit__(self, *args): pass
        def transaction(self): return Context()
    class Pool:
        def acquire(self): return Context()
    charge = []
    async def debit(conn, user, reference):
        charge.append((user, reference))
        return reference, 7
    async def pool(): return Pool()
    async def schema(): pass
    monkeypatch.setattr(service, 'ensure_schema', schema)
    monkeypatch.setattr(service.db, 'get_pool', pool)
    monkeypatch.setattr(service, '_charge_ai_call_in_transaction', debit)
    assert await service.charge_ai_call('owner', reference='ai:known') == ('ai:known', 7)
    generated, remaining = await service.charge_ai_call('owner')
    assert generated.startswith('ai:') and generated != 'ai:known'
    assert remaining == 7 and charge == [('owner', 'ai:known'), ('owner', generated)]
