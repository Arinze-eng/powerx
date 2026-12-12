"""Session browser steps against real job transactions: claim digest binding, decline, and result.

Needs TEST_AI_JOBS_DATABASE_URL. Each run uses its own schema and drops it afterwards.
"""
import asyncio
import json
import os
import types
import uuid

import httpx
import pytest
from fastapi import FastAPI

from app.ai import jobs
from app.ai.browser_tools import args_digest
from app.auth.routes import require_auth_enabled, require_user


def _call(name, ident, arguments="{}"):
    return {"type": "function", "id": ident, "function": {"name": name, "arguments": arguments}}


def test_session_claim_decline_and_result_against_postgres(monkeypatch):
    url = os.getenv("TEST_AI_JOBS_DATABASE_URL")
    if not url:
        pytest.skip("TEST_AI_JOBS_DATABASE_URL is not configured")
    asyncpg = pytest.importorskip("asyncpg")

    async def exercise(pool):
        owner = str(uuid.uuid4())
        await pool.execute("CREATE TABLE users(id uuid PRIMARY KEY, blocked boolean NOT NULL DEFAULT false)")
        await pool.execute("INSERT INTO users(id) VALUES($1::uuid)", owner)
        replies = []

        async def get_pool():
            return pool

        async def get_location(conn=None):
            return "intermediary"

        async def charge(pool, job):
            await jobs._save(pool, job, phase="charged", charge_reference="stub")

        async def complete(pool, job, service, messages, tools):
            return {"choices": [{"message": replies.pop(0)}]}

        service = types.SimpleNamespace(store=types.SimpleNamespace(get_settings=lambda: {}),
                                        check_routes=lambda **kwargs: [])
        monkeypatch.setattr(jobs, "_pool", get_pool)
        monkeypatch.setattr(jobs, "_schema_ready", False)
        monkeypatch.setattr(jobs, "_schema_lock", asyncio.Lock())
        monkeypatch.setattr(jobs.execution_settings, "get_execution_location", get_location)
        monkeypatch.setattr(jobs._assistant_limiter, "check", lambda *args: None)
        monkeypatch.setattr(jobs, "_skill_text", lambda: "test skill")
        monkeypatch.setattr(jobs, "get_service", lambda: service)
        monkeypatch.setattr(jobs, "_charge_for_job", charge)
        monkeypatch.setattr(jobs, "_complete_cancellable", complete)

        app = FastAPI()
        app.include_router(jobs.router, prefix="/jobs")
        app.dependency_overrides[require_auth_enabled] = lambda: None
        app.dependency_overrides[require_user] = lambda: {"id": owner}
        body = {"mode": "act", "messages": [{"role": "user", "content": "Start the simulation."}],
                "context": {}, "workspace": {"active_board_id": "uno", "boards_json": json.dumps([{
                    "id": "uno", "boardKind": "arduino-uno", "activeFileGroupId": "uno"}])}}

        async def work():
            claimed = await jobs._claim(pool)
            assert claimed is not None
            await jobs._run_job(pool, claimed)

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            async def park(*calls):
                response = await client.post("/jobs", json=body)
                assert response.status_code == 200, response.text
                uri = "/jobs/" + response.json()["job_id"]
                replies.extend([{"tool_calls": [_call(jobs.SKILL_TOOL_NAME, "skill")]}, {"tool_calls": list(calls)}])
                await work()
                progress = (await client.get(uri, params={"progress_only": True})).json()
                assert progress["status"] == "waiting_browser", progress
                return uri, progress["browser_step"]

            # Decline: a live, unclaimed write can be declined; nothing runs.
            uri, step = await park(_call("start_simulation", "start"))
            assert step["kind"] == jobs.SESSION_KIND and step["class"] == "write"
            assert step["args_digest"] == args_digest({})
            stale = {"step_id": step["id"], "revision": "0" * 32}
            assert (await client.post(uri + "/browser-step/decline", json=stale)).status_code == 409
            decline = {"step_id": step["id"], "revision": step["revision"]}
            declined = await client.post(uri + "/browser-step/decline", json=decline)
            assert declined.status_code == 200, declined.text
            assert declined.json() == {"job_id": uri.rsplit("/", 1)[-1], "status": "queued"}
            assert (await client.post(uri + "/browser-step/decline", json=decline)).status_code == 409
            replies.append({"content": "The user declined the simulation start."})
            await work()
            done = (await client.get(uri)).json()
            tool = next(m for m in done["messages"] if m.get("tool_call_id") == "start")
            content = json.loads(tool["content"])
            assert content == {"ok": False, "error": jobs._SESSION_DECLINED, "source": "server_handoff"}
            assert done["status"] == "completed"

            # A claimed write cannot be declined, and its claim needs the exact digest.
            uri, step = await park(_call("write_serial", "type", json.dumps({"text": "hi", "newline": True})))
            digest_request = {"step_id": step["id"], "revision": step["revision"]}
            assert (await client.post(uri + "/browser-step/claim", json=digest_request)).status_code == 422
            wrong = {**digest_request, "args_digest": "0" * 64}
            assert (await client.post(uri + "/browser-step/claim", json=wrong)).status_code == 409
            right = {**digest_request, "args_digest": args_digest({"text": "hi", "newline": True})}
            claim = await client.post(uri + "/browser-step/claim", json=right)
            assert claim.status_code == 200, claim.text
            assert (await client.post(uri + "/browser-step/decline", json=digest_request)).status_code == 409
            ok_result = {"step_id": step["id"], "lease_token": claim.json()["lease_token"],
                         "result": {"ok": True, "data_json": json.dumps({"written": True})}}
            assert (await client.post(uri + "/browser-step/result", json=ok_result)).status_code == 200
            replies.append({"content": "Serial text was typed."})
            await work()
            done = (await client.get(uri)).json()
            tool = next(m for m in done["messages"] if m.get("tool_call_id") == "type")
            content = json.loads(tool["content"])
            assert content["source"] == "unverified_browser_report"
            assert content["trust_notice"].startswith("User-controlled browser tool data")

            # A session read never takes a digest, and cannot be declined.
            uri, step = await park(_call("read_serial", "read", json.dumps({"max_chars": 50})))
            assert "args_digest" not in step
            read_request = {"step_id": step["id"], "revision": step["revision"]}
            assert (await client.post(uri + "/browser-step/claim", json={**read_request, "args_digest": "0" * 64})).status_code == 422
            assert (await client.post(uri + "/browser-step/decline", json=read_request)).status_code == 409
            assert (await client.post(uri + "/browser-step/claim", json=read_request)).status_code == 200

    async def run():
        admin = await asyncpg.connect(url)
        schema = "test_session_" + uuid.uuid4().hex
        try:
            await admin.execute(f'CREATE SCHEMA "{schema}"')
            async with asyncpg.create_pool(url, min_size=1, max_size=4, server_settings={"search_path": schema}) as pool:
                await exercise(pool)
        finally:
            await admin.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
            await admin.close()

    asyncio.run(run())
