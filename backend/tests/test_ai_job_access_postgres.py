"""Account and server-task contract against an isolated disposable Postgres schema."""
import asyncio
import copy
import os
import types
import uuid

import httpx
import pytest
from fastapi import FastAPI
from app.ai import jobs
from app.auth.routes import require_auth_enabled, require_user

URL = os.getenv("TEST_AI_JOBS_DATABASE_URL")


def test_job_access_admission_worker_and_refund(monkeypatch):
    if not URL:
        pytest.skip("TEST_AI_JOBS_DATABASE_URL is not configured")
    asyncpg = pytest.importorskip("asyncpg")

    async def run():
        schema = "test_job_access_" + uuid.uuid4().hex
        admin = await asyncpg.connect(URL)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = None
        try:
            pool = await asyncpg.create_pool(URL, min_size=1, max_size=8,
                                             server_settings={"search_path": schema})
            await pool.execute("""CREATE TABLE users(id uuid PRIMARY KEY, blocked boolean NOT NULL DEFAULT false,
                credits bigint NOT NULL DEFAULT 10, powerx_daily_day date, powerx_daily_used int NOT NULL DEFAULT 0)""")
            await pool.execute("""CREATE TABLE powerx_entitlements(user_id uuid, entitlement text,
                active boolean NOT NULL, expires_at timestamptz, UNIQUE(user_id, entitlement))""")
            await pool.execute("""CREATE TABLE credit_ledger(id bigserial PRIMARY KEY,
                user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, delta bigint NOT NULL,
                kind text NOT NULL, reference text NOT NULL UNIQUE, note text NOT NULL DEFAULT '',
                source text NOT NULL DEFAULT 'paid', created_at timestamptz NOT NULL DEFAULT now())""")
            await pool.execute("CREATE TABLE app_settings(key text PRIMARY KEY,value text)")
            await pool.execute("INSERT INTO app_settings VALUES('powerx_free_daily_credits','0')")
            owner = str(uuid.uuid4())
            await pool.execute("INSERT INTO users(id) VALUES($1::uuid)", owner)
            # A nullable legacy expiry must never be migrated as a side-effect.
            await pool.execute("INSERT INTO powerx_entitlements VALUES($1::uuid,'legacy',true,NULL)", owner)
            async def get_pool(): return pool
            async def mode(conn=None): return "server"
            async def forbidden_schema(): raise AssertionError("unrelated billing schema migration")
            monkeypatch.setattr(jobs, "_pool", get_pool)
            monkeypatch.setattr(jobs, "_schema_ready", False)
            monkeypatch.setattr(jobs, "_schema_lock", asyncio.Lock())
            monkeypatch.setattr(jobs.billing, "ensure_schema", forbidden_schema)
            monkeypatch.setattr(jobs.execution_settings, "get_execution_location", mode)
            monkeypatch.setattr(jobs._assistant_limiter, "check", lambda *a: None)
            service = types.SimpleNamespace(store=types.SimpleNamespace(get_settings=lambda: {}),
                                            check_routes=lambda **kw: [])
            monkeypatch.setattr(jobs, "get_service", lambda: service)
            calls = []
            async def provider(*args):
                calls.append(1)
                await pool.execute("UPDATE powerx_entitlements SET active=false WHERE user_id=$1::uuid AND entitlement='server_task'", owner)
                return {"choices": [{"message": {"tool_calls": [{"id":"skill", "type":"function", "function":{"name":"read_component_skill", "arguments":"{}"}}]}}]}
            monkeypatch.setattr(jobs, "_complete_cancellable", provider)
            app = FastAPI(); app.include_router(jobs.router, prefix="/jobs")
            app.dependency_overrides[require_auth_enabled] = lambda: None
            app.dependency_overrides[require_user] = lambda: {"id": owner}
            body = {"mode":"act", "messages":[{"role":"user","content":"hello"}],
                    "context":{}, "workspace":{"active_board_id":None,"saved":"checkpoint"}}
            async def submit(client):
                data = copy.deepcopy(body); data["request_id"] = str(uuid.uuid4())
                return await client.post("/jobs", json=data)
            async def grant(active=True, expiry="now()+interval '1 day'"):
                await pool.execute(f"""INSERT INTO powerx_entitlements VALUES($1::uuid,'server_task',$2,{expiry})
                    ON CONFLICT(user_id,entitlement) DO UPDATE SET active=excluded.active,expires_at=excluded.expires_at""", owner, active)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                assert (await submit(client)).status_code == 403  # no entitlement
                await grant(expiry="NULL")
                assert (await submit(client)).status_code == 403
                await grant(expiry="now()-interval '1 second'")
                assert (await submit(client)).status_code == 403
                await grant(active=False)
                assert (await submit(client)).status_code == 403
                await grant()
                await pool.execute("UPDATE users SET blocked=true WHERE id=$1::uuid", owner)
                assert (await submit(client)).status_code == 403
                await pool.execute("UPDATE users SET blocked=false WHERE id=$1::uuid", owner)
                # Queue first, revoke before claim: no debit, no provider, snapshot retained.
                response = await submit(client); assert response.status_code == 200, response.text
                jid = response.json()["job_id"]
                await pool.execute("UPDATE powerx_entitlements SET active=false WHERE entitlement='server_task'")
                await jobs._run_job(pool, await jobs._claim(pool))
                row = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", jid)
                assert row["status"] == "failed" and jobs._decode(row["workspace"])["saved"] == "checkpoint"
                assert not calls and await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 10
                # A blocked queued owner also stops before any billable operation.
                await grant()
                response = await submit(client); assert response.status_code == 200
                jid = response.json()["job_id"]
                await pool.execute("UPDATE users SET blocked=true WHERE id=$1::uuid", owner)
                await jobs._run_job(pool, await jobs._claim(pool))
                row = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", jid)
                assert row["status"] == "failed" and jobs._decode(row["workspace"])["saved"] == "checkpoint"
                assert not calls and await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 10
                await pool.execute("UPDATE users SET blocked=false WHERE id=$1::uuid", owner)
                # Revocation between model turns prevents its pending tool and another charge.
                await grant()
                response = await submit(client); assert response.status_code == 200
                jid = response.json()["job_id"]
                await jobs._run_job(pool, await jobs._claim(pool))
                row = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", jid)
                assert row["status"] == "failed" and jobs._decode(row["workspace"])["saved"] == "checkpoint"
                assert len(calls) == 1 and len(jobs._decode(row["messages"])) == 2
                assert await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 9
                # Revocation immediately after debit refunds without a provider call.
                await grant()
                response = await submit(client); assert response.status_code == 200
                jid = response.json()["job_id"]
                real_charge = jobs._charge_for_job
                async def charge_then_revoke(p, state):
                    await real_charge(p, state)
                    await p.execute("UPDATE powerx_entitlements SET active=false WHERE entitlement='server_task'")
                monkeypatch.setattr(jobs, "_charge_for_job", charge_then_revoke)
                await jobs._run_job(pool, await jobs._claim(pool))
                row = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", jid)
                assert row["status"] == "failed" and row["phase"] == "done" and len(calls) == 1
                assert await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 9
                assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE kind='refund'") == 1
                monkeypatch.setattr(jobs, "_charge_for_job", real_charge)
                # A verification error after charging must also refund without calling the model.
                await grant()
                response = await submit(client); assert response.status_code == 200
                jid = response.json()["job_id"]
                real_check = jobs._check_job_access
                checks = 0
                async def fail_second_check(p, state):
                    nonlocal checks
                    checks += 1
                    if checks == 2:
                        raise RuntimeError("database unavailable")
                    await real_check(p, state)
                monkeypatch.setattr(jobs, "_check_job_access", fail_second_check)
                await jobs._run_job(pool, await jobs._claim(pool))
                row = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", jid)
                assert row["status"] == "failed" and row["phase"] == "done" and len(calls) == 1
                assert await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 9
                assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE kind='refund'") == 2
                monkeypatch.setattr(jobs, "_check_job_access", real_check)
                # If the owner is deleted after a committed debit, its balance and
                # cascading ledger are gone; recovery still terminates safely.
                await grant()
                response = await submit(client); assert response.status_code == 200
                jid = response.json()["job_id"]
                async def charge_then_delete(p, state):
                    await real_charge(p, state)
                    await p.execute("DELETE FROM users WHERE id=$1::uuid", owner)
                monkeypatch.setattr(jobs, "_charge_for_job", charge_then_delete)
                await jobs._run_job(pool, await jobs._claim(pool))
                row = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", jid)
                assert row is None and len(calls) == 1
                assert await pool.fetchval("SELECT count(*) FROM powerx_ai_design_locks WHERE owner_id=$1::uuid", owner) == 0
                monkeypatch.setattr(jobs, "_charge_for_job", real_charge)
                await pool.execute("INSERT INTO users(id) VALUES($1::uuid)", owner)
                # Deleted owner is rejected, even if caller's authentication is stale.
                await grant()
                response = await submit(client); assert response.status_code == 200
                jid = response.json()["job_id"]
                await pool.execute("DELETE FROM users WHERE id=$1::uuid", owner)
                assert await jobs._claim(pool) is None
                assert await pool.fetchval("SELECT status FROM powerx_ai_jobs WHERE id=$1", jid) is None
                assert (await submit(client)).status_code == 403
                # An unavailable entitlement table fails closed as 503, not an implicit grant.
                await pool.execute("INSERT INTO users(id) VALUES($1::uuid)", owner)
                await pool.execute("ALTER TABLE powerx_entitlements RENAME TO unavailable_entitlements")
                assert (await submit(client)).status_code == 503
                assert len(calls) == 1
                assert await pool.fetchval("SELECT expires_at IS NULL FROM unavailable_entitlements WHERE entitlement='legacy'")
        finally:
            if pool: await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()
    asyncio.run(run())
