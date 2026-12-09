"""Isolated PostgreSQL billing/recovery test; TEST_AI_JOBS_DATABASE_URL is disposable."""
import asyncio
import json
import os
import types
import uuid

import pytest

from app.ai import jobs
from app.billing import service as billing


@pytest.mark.skipif(not os.environ.get("TEST_AI_JOBS_DATABASE_URL"), reason="isolated PostgreSQL URL not configured")
def test_completion_refund_and_recovery_postgres(monkeypatch):
    asyncpg = pytest.importorskip("asyncpg")
    url = os.environ["TEST_AI_JOBS_DATABASE_URL"]

    async def main():
        schema = "test_job_billing_" + uuid.uuid4().hex
        admin = await asyncpg.connect(url)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = None
        try:
            pool = await asyncpg.create_pool(url, min_size=1, max_size=8,
                                             server_settings={"search_path": schema})
            await pool.execute("""CREATE TABLE users(id uuid PRIMARY KEY, blocked boolean NOT NULL DEFAULT false,
                credits bigint NOT NULL DEFAULT 0, powerx_daily_day date, powerx_daily_used integer NOT NULL DEFAULT 0)""")
            await pool.execute("CREATE TABLE app_settings(key text PRIMARY KEY, value text)")
            await pool.execute("INSERT INTO app_settings VALUES('powerx_free_daily_credits', '0')")
            await pool.execute("""CREATE TABLE powerx_entitlements(user_id uuid, entitlement text,
                active boolean, expires_at timestamptz)""")
            await pool.execute("""CREATE TABLE credit_ledger(id bigserial PRIMARY KEY, user_id uuid NOT NULL
                REFERENCES users(id) ON DELETE CASCADE, delta bigint NOT NULL, kind text NOT NULL,
                reference text NOT NULL UNIQUE, note text NOT NULL DEFAULT '', source text NOT NULL DEFAULT 'paid',
                created_at timestamptz NOT NULL DEFAULT now())""")
            owner = str(uuid.uuid4())
            await pool.execute("INSERT INTO users(id,credits) VALUES($1::uuid,10)", owner)
            await pool.execute("INSERT INTO powerx_entitlements VALUES($1::uuid,'server_task',true,now()+interval '1 day')", owner)
            async def get_pool(): return pool
            monkeypatch.setattr(jobs, "_pool", get_pool)
            monkeypatch.setattr(billing.db, "get_pool", get_pool)
            monkeypatch.setattr(jobs, "_schema_ready", False)
            monkeypatch.setattr(jobs, "_schema_lock", asyncio.Lock())
            await jobs.ensure_schema()
            service = types.SimpleNamespace(check_routes=lambda **kw: [],
                store=types.SimpleNamespace(get_settings=lambda: {}))
            monkeypatch.setattr(jobs, "get_service", lambda: service)
            monkeypatch.setattr(jobs, "MAX_STATE", 500)
            response = {}
            async def complete(*args): return response["value"]
            monkeypatch.setattr(jobs, "_complete_cancellable", complete)

            async def new_job():
                ident, token = uuid.uuid4().hex, uuid.uuid4().hex
                row = await pool.fetchrow("""INSERT INTO powerx_ai_jobs(id,owner_id,status,phase,mode,context,workspace,
                    messages,events,lease_token,lease_until) VALUES($1,$2::uuid,'running','ready','suggest',
                    '{}'::jsonb,'{}'::jsonb,$3::jsonb,'[]'::jsonb,$4,now()+interval '1 hour') RETURNING *""",
                    ident, owner, json.dumps([{"role":"user","content":"hello"}]), token)
                return dict(row)

            # Parsing failure after a provider response and state-size failure both refund.
            for reply in ({"choices": []}, {"choices": [{"message": {"content": "x" * 1000}}]}):
                response["value"] = reply
                job = await new_job()
                await jobs._execute(pool, job)
                row = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", job["id"])
                assert row["status"] == "failed" and row["phase"] == "done"
                assert await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 10
                assert json.loads(row["messages"]) == [{"role":"user","content":"hello"}]

            # A crash after the refund commits but before the job terminal write.
            response["value"] = {"choices": []}
            job = await new_job()
            real_refund = jobs._refund_for_job
            async def refund_then_disconnect(*args):
                await real_refund(*args)
                raise OSError("lost acknowledgement after refund commit")
            monkeypatch.setattr(jobs, "_refund_for_job", refund_then_disconnect)
            await jobs._run_job(pool, job)
            row = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", job["id"])
            assert row["phase"] == "refund" and row["status"] == "running"
            reference = row["charge_reference"]
            monkeypatch.setattr(jobs, "_refund_for_job", real_refund)
            # A concurrent duplicate refund shares the user row lock with recovery.
            await asyncio.gather(jobs._execute(pool, dict(row)), real_refund(pool, owner, reference))
            row = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", job["id"])
            assert row["status"] == "failed" and row["phase"] == "done"
            assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE reference=$1", "refund:" + reference) == 1
            assert await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 10

            # Usable output is charged, and no refund record is created for it.
            response["value"] = {"choices": [{"message": {"content": "ok"}}]}
            job = await new_job()
            await jobs._execute(pool, job)
            assert job["status"] == "completed"
            assert await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 9
            assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE kind='ai_use'") == 4
            assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE kind='refund'") == 3

            # Public and job refund paths serialize on the same user row. A
            # duplicate must not restore the daily counter twice or mint paid credits.
            await pool.execute("UPDATE app_settings SET value='2' WHERE key='powerx_free_daily_credits'")
            monkeypatch.setattr(billing, "_schema_ready", True)
            async def charge_daily(ref):
                async with pool.acquire() as conn:
                    async with conn.transaction():
                        await billing._charge_ai_call_in_transaction(conn, owner, ref)
            ref = "ai:" + uuid.uuid4().hex
            await charge_daily(ref)
            await asyncio.gather(real_refund(pool, owner, ref), billing.refund_ai_call(owner, ref))
            user = await pool.fetchrow("SELECT credits,powerx_daily_used FROM users WHERE id=$1::uuid", owner)
            assert user["credits"] == 9 and user["powerx_daily_used"] == 0
            assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE reference=$1", "refund:" + ref) == 1

            # An old free-credit refund must not reduce a later day's usage.
            ref = "ai:" + uuid.uuid4().hex
            await charge_daily(ref)
            await pool.execute("UPDATE users SET powerx_daily_day=powerx_daily_day+1, powerx_daily_used=1 WHERE id=$1::uuid", owner)
            await real_refund(pool, owner, ref)
            user = await pool.fetchrow("SELECT credits,powerx_daily_used FROM users WHERE id=$1::uuid", owner)
            assert user["credits"] == 9 and user["powerx_daily_used"] == 1
        finally:
            if pool is not None:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()

    asyncio.run(main())
