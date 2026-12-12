"""Exercise the browser handoff against real job transactions and worker leases."""
import asyncio
import json
import os
import types
import uuid

import httpx
import pytest
from fastapi import FastAPI, Request

from app.ai import jobs
from app.auth.routes import require_auth_enabled, require_user


@pytest.mark.parametrize(("arguments", "expected"), [
    ('{}', 3), ('{"seconds":1}', 1), ('{"seconds":10}', 10),
    ('{"seconds":0}', None), ('{"seconds":11}', None), ('{"seconds":true}', None),
    ('{"seconds":1.0}', None), ('{"seconds":"1"}', None), ('{"seconds":null}', None),
    ('{"seconds":1,"seconds":2}', None), ('{"workspace":{}}', None), ('[]', None), ('x', None),
])
def test_browser_simulation_arguments(arguments, expected):
    assert jobs._browser_seconds(arguments) == expected


@pytest.mark.parametrize(("kind", "language", "expected"), [
    ("arduino-uno", "arduino", True), ("arduino-nano", None, True),
    ("arduino-mega", "arduino", True), ("raspberry-pi-pico", "arduino", True),
    ("pi-pico-w", None, True), ("pi-pico-w", "arduino", True),
    *[(kind, "arduino", True) for kind in sorted(jobs._ESP_BOARD_KINDS)],
    ("esp32", "micropython", False), ("esp32", "espidf", False),
    ("raspberry-pi-3", "arduino", False),
    ("pi-pico-2", "arduino", False), ("raspberry-pi-pico", "micropython", False),
    ("arduino-uno", "micropython", False),
])
def test_browser_simulation_board_gate(kind, language, expected):
    snapshot = {"active_board_id": "a", "boards_json": json.dumps([
        {"id": "a", "boardKind": kind, "languageMode": language}])}
    assert jobs._supports_browser_simulation(snapshot) is expected


@pytest.mark.parametrize("snapshot", [
    {}, {"active_board_id": None, "boards_json": "[]"},
    {"active_board_id": "a", "boards_json": "not json"},
    {"active_board_id": "a", "boards_json": "null"},
    {"active_board_id": "a", "boards_json": "{}"},
    {"active_board_id": "a", "boards_json": json.dumps([
        {"id": "a", "boardKind": "raspberry-pi-pico"},
        {"id": "a", "boardKind": "raspberry-pi-pico"}])},
    {"active_board_id": "other", "boards_json": json.dumps([
        {"id": "a", "boardKind": "raspberry-pi-pico"}])},
])
def test_browser_simulation_rejects_invalid_or_ambiguous_board(snapshot):
    assert not jobs._supports_browser_simulation(snapshot)


@pytest.mark.parametrize(("result", "valid"), [
    ({"ok": True}, True),
    ({"ok": True, "serial": "é" * 4000, "serial_truncated": False}, True),
    ({"ok": True, "serial": "é" * 4001, "serial_truncated": True}, False),
    ({"ok": False, "serial_truncated": 1}, False),
    ({"ok": True, "serial_truncated": None}, False),
    ({"ok": True, "source": "forged"}, False),
])
def test_browser_result_bounds_and_optional_truncation(result, valid):
    assert jobs._valid_browser_result(result) is valid


@pytest.mark.parametrize(("outcome", "blocked"), [
    ({"ok": True, "source": "unverified_browser_report"}, False),
    ({"ok": False, "source": "unverified_browser_report", "error": "build failed"}, True),
    ({"ok": False, "source": "server_handoff", "error": jobs._BROWSER_INTERRUPTED}, True),
    ({"ok": False, "source": "server_handoff", "error": jobs._BROWSER_RESULT_TOO_LARGE}, True),
    ({"ok": False, "source": "server_handoff", "error": jobs._BROWSER_UNCLAIMED}, False),
    ({"ok": False, "source": "server_handoff", "error": jobs._PICO_RETRY_BLOCKED}, False),
])
def test_retry_uncertainty_uses_legacy_public_transcript(outcome, blocked):
    transcript = [
        {"role": "assistant", "tool_calls": [{"id": "call", "function": {"name": jobs.BROWSER_SIM_TOOL}}]},
        {"role": "tool", "tool_call_id": "call", "content": json.dumps(outcome)},
    ]
    assert jobs._pico_retry_blocked(transcript) is blocked
    # A failed read-only call is not a browser simulation failure.
    transcript[0]["tool_calls"][0]["function"]["name"] = "read_live_measurements"
    assert not jobs._pico_retry_blocked(transcript)


def test_oversized_valid_report_is_reduced_and_still_blocks_pico_retry(monkeypatch):
    state = {"workspace": {"active_board_id": "p", "boards_json": json.dumps([
        {"id": "p", "boardKind": "pi-pico-w", "languageMode": "arduino"}])},
        "messages": [{"role": "assistant", "tool_calls": [{"id": "call", "function": {
            "name": jobs.BROWSER_SIM_TOOL, "arguments": "{}"}}]}], "tool_index": 0, "events": []}
    fallback = jobs._browser_tool_checkpoint(state, {"ok": False, "error": jobs._BROWSER_RESULT_TOO_LARGE})
    limit = len(jobs._encode(state["workspace"]).encode()) + len(jobs._encode(fallback["messages"]).encode())
    monkeypatch.setattr(jobs, "MAX_STATE", limit)
    report = {"ok": True, "serial": "x" * 8000}
    assert jobs._valid_browser_result(report)
    checkpoint = jobs._browser_tool_checkpoint(state, report, browser_report=True)
    assert json.loads(checkpoint["messages"][-1]["content"])["error"] == jobs._BROWSER_RESULT_TOO_LARGE
    assert jobs._pico_retry_blocked(checkpoint["messages"])


def test_actual_intermediary_tool_description():
    tools = jobs._job_tools_for_mode("act", True, True)
    description = next(t["function"]["description"] for t in tools if t["function"]["name"] == jobs.BROWSER_SIM_TOOL)
    assert all(s in description for s in ("Pico", "ESP", "Linux", "not supported", "not simulation", "GitHub Actions"))
    assert "Linux Raspberry Pi boards are unsupported" in jobs._INTERMEDIARY_PROMPT
    assert "successful ESP compile report is not a successful simulation" in jobs._INTERMEDIARY_PROMPT



def test_esp_step_is_distinct_bound_and_compile_only():
    workspace = {"active_board_id": "e", "boards_json": json.dumps([
        {"id": "e", "boardKind": "esp32-s3", "languageMode": "arduino"}])}
    job = {"workspace": workspace, "messages": [{"role": "assistant", "tool_calls": [
        {"id": "call", "function": {"name": jobs.BROWSER_SIM_TOOL, "arguments": '{"seconds":3}'}}]}],
        "tool_index": 0, "events": []}
    step = {"id": "a" * 32, "seconds": 3, "kind": "esp_compile_v1"}
    assert jobs._step_matches_call(job, step)
    assert not jobs._step_matches_call(job, {**step, "seconds": True})
    assert not jobs._step_matches_call(job, {**step, "kind": "other"})
    report = jobs._browser_tool_checkpoint(job, {"ok": True}, browser_report=True)
    data = json.loads(report["messages"][-1]["content"])
    assert data == {"ok": True, "source": "unverified_browser_report", "operation": "compile", "simulation_performed": False}
    assert jobs._esp_retry_blocked(report["messages"])
    interrupted = jobs._browser_tool_checkpoint(job, {"ok": False, "error": jobs._BROWSER_INTERRUPTED})
    assert jobs._esp_retry_blocked(interrupted["messages"])
    unclaimed = jobs._browser_tool_checkpoint(job, {"ok": False, "error": jobs._BROWSER_UNCLAIMED})
    assert not jobs._esp_retry_blocked(unclaimed["messages"])
    job["workspace"] = {"active_board_id": "a", "boards_json": '[{"id":"a","boardKind":"arduino-uno"}]'}
    assert not jobs._step_matches_call(job, step)


@pytest.mark.parametrize("checkpoint", [False, True])
def test_esp_view_uses_legacy_browser_step_shape(checkpoint):
    stored_step = {"id": "a" * 32, "seconds": 3, "kind": "esp_compile_v1"}
    workspace = {"active_board_id": "e", "boards_json": json.dumps([
        {"id": "e", "boardKind": "esp32-s3", "languageMode": "arduino"}])}
    row = {"id": "job", "status": "waiting_browser", "intermediary": True,
           "workspace": workspace, "messages": [], "events": [], "error": None,
           "browser_step": stored_step, "browser_revision": "b" * 32}
    if checkpoint:
        row["workspace_revision"] = "c" * 32
    view = jobs._view(row)
    assert view["browser_step"] == {"id": "a" * 32, "seconds": 3,
                                     "revision": ("c" if checkpoint else "b") * 32}
    assert jobs._browser_board_kind(view["workspace"]) == "esp32-s3"
    assert stored_step == {"id": "a" * 32, "seconds": 3, "kind": "esp_compile_v1"}
    # Existing typed read-only steps must retain their public discriminator.
    row["browser_step"] = {"id": "d" * 32, "seconds": 0, "kind": "readonly_v1",
                           "name": "read_live_measurements", "arguments": {}}
    assert jobs._view(row)["browser_step"]["kind"] == "readonly_v1"


def test_intermediary_job_browser_handoff(monkeypatch):
    url = os.getenv("TEST_AI_JOBS_DATABASE_URL")
    if not url:
        pytest.skip("TEST_AI_JOBS_DATABASE_URL is not configured")
    asyncpg = pytest.importorskip("asyncpg")

    async def exercise(pool):
        owner, outsider = str(uuid.uuid4()), str(uuid.uuid4())
        await pool.execute("CREATE TABLE users(id uuid PRIMARY KEY, blocked boolean NOT NULL DEFAULT false)")
        await pool.execute("INSERT INTO users(id) VALUES($1::uuid),($2::uuid)", owner, outsider)
        location = "intermediary"
        offered, replies = [], []

        async def get_pool():
            return pool

        async def get_location(conn=None):
            return location

        async def charge(pool, job):
            await jobs._save(pool, job, phase="charged", charge_reference="stub")

        async def complete(pool, job, service, messages, tools):
            offered.append((messages, {t["function"]["name"] for t in tools or []}))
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
        real_charge = jobs._charge_for_job
        monkeypatch.setattr(jobs, "_charge_for_job", charge)
        monkeypatch.setattr(jobs, "_complete_cancellable", complete)

        app = FastAPI()
        app.include_router(jobs.router, prefix="/jobs")

        def identify(request: Request):
            return {"id": request.headers.get("X-Owner", owner)}

        app.dependency_overrides[require_auth_enabled] = lambda: None
        app.dependency_overrides[require_user] = identify
        body = {"mode": "act", "messages": [{"role": "user", "content": "Run simulation."}],
                "context": {jobs._EXECUTION_LOCATION: "spoof"}, "workspace": {"active_board_id": "uno", "boards_json": json.dumps([{
                    "id": "uno", "boardKind": "arduino-uno", "activeFileGroupId": "uno"}])}}

        def call(name, ident, arguments="{}"):
            return {"type": "function", "id": ident, "function": {"name": name, "arguments": arguments}}

        async def legacy_claim():
            # Exact SQL from main's old worker, including its expiry predicate.
            return await pool.fetchrow('''WITH candidate AS (
                SELECT id FROM powerx_ai_jobs WHERE status='queued'
                OR (status='running' AND (lease_until IS NULL OR lease_until < clock_timestamp()))
                ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
                UPDATE powerx_ai_jobs j SET status='running', lease_token=$1,
                lease_until=now()+($2 * interval '1 second'), updated_at=now()
                FROM candidate c WHERE j.id=c.id RETURNING j.*''', uuid.uuid4().hex, jobs.LEASE_SECONDS)

        async def work():
            claimed = await jobs._claim(pool)
            assert claimed is not None
            if claimed.get("intermediary"):
                assert claimed["status"] == "intermediary_running"
                assert await legacy_claim() is None
            await jobs._run_job(pool, claimed)

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            async def submit():
                response = await client.post("/jobs", json=body)
                assert response.status_code == 200, response.text
                uri = "/jobs/" + response.json()["job_id"]
                if location == "intermediary":
                    assert await pool.fetchval("SELECT status FROM powerx_ai_jobs WHERE id=$1", response.json()["job_id"]) == "intermediary_queued"
                    assert (await client.get(uri, params={"progress_only": True})).json()["execution_location"] == "intermediary"
                    assert (await client.get(uri)).json()["status"] == "queued"
                    assert await legacy_claim() is None
                return uri

            async def park(*calls):
                uri = await submit()
                replies.extend([{"tool_calls": [call(jobs.SKILL_TOOL_NAME, "skill")]}, {"tool_calls": list(calls)}])
                await work()
                response = await client.get(uri, params={"progress_only": True})
                assert response.json()["status"] == "waiting_browser", response.text
                return uri, response.json()["browser_step"]

            # Concurrent old/new claimers may race, but the old SQL must never
            # select the intermediary row, even while server work is eligible.
            for iteration in range(8):
                location = "intermediary"
                mixed_uri = await submit()
                mixed_id = mixed_uri.rsplit("/", 1)[-1]
                location = "server"
                server_response = await client.post("/jobs", json=body, headers={"X-Owner": outsider})
                assert server_response.status_code == 200
                server_id = server_response.json()["job_id"]
                legacy, modern = await asyncio.gather(legacy_claim(), jobs._claim(pool))
                assert legacy is None or legacy["id"] == server_id
                claimed = [dict(row) for row in (legacy, modern) if row]
                while len(claimed) < 2:
                    another = await jobs._claim(pool)
                    assert another is not None
                    claimed.append(another)
                assert {row["id"] for row in claimed} == {mixed_id, server_id}
                for row in claimed:
                    assert row["status"] == ("intermediary_running" if row["id"] == mixed_id else "running")
                    if iteration == 0 and row["id"] == mixed_id:
                        # Exercise the real transactional charge checkpoint and
                        # heartbeat predicates against the isolated status.
                        async def debit(conn, owner_id, reference):
                            assert owner_id == owner and reference.startswith("ai:")
                        with monkeypatch.context() as patch:
                            patch.setattr(jobs.billing, "_charge_ai_call_in_transaction", debit)
                            await real_charge(pool, row)
                            assert row["phase"] == "charged"
                            patch.setattr(jobs, "LEASE_SECONDS", 1)
                            await pool.execute("UPDATE powerx_ai_jobs SET lease_until=now()+interval '2 seconds' WHERE id=$1", mixed_id)
                            pulse = asyncio.create_task(jobs._heartbeat(pool, row))
                            await asyncio.sleep(0.45)
                            pulse.cancel()
                            await asyncio.gather(pulse, return_exceptions=True)
                            assert await pool.fetchval("SELECT lease_until < now()+interval '1.5 seconds' FROM powerx_ai_jobs WHERE id=$1", mixed_id)
                        assert await legacy_claim() is None
                    await jobs._save(pool, row, status="cancelled", phase="done")
            location = "intermediary"
            simulate = jobs.BROWSER_SIM_TOOL

            # New boards use exactly the existing step/lease protocol. Old
            # browsers can decline explicitly; a claimed step is never replayed.
            original_workspace = body["workspace"]
            for kind, browser_outcome in (
                    ("raspberry-pi-pico", {"ok": True, "serial": "Pico output"}),
                    ("pi-pico-w", {"ok": False, "error": "Browser does not support this board."})):
                body["workspace"] = {"name": "saved sketch", "active_board_id": "pico", "boards_json": json.dumps([
                    {"id": "pico", "boardKind": kind, "activeFileGroupId": "pico", "languageMode": "arduino",
                     "x": 25, "y": 42, "serialBaudRate": 115200}]),
                    "components_json": "[]", "wires_json": "[]", "libraries_json": "[]",
                    "file_groups": [{"groupId": "pico", "files": [{"name": "sketch.ino", "content": "void setup() {}\nvoid loop() {}"}]}],
                    "files": [{"name": "sketch.ino", "content": "void setup() {}\nvoid loop() {}"}],
                    "code": "void setup() {}\nvoid loop() {}"}
                uri, step = await park(call(simulate, "pico-run"))
                checkpoint = (await client.get(uri, params={"checkpoint": True})).json()
                assert checkpoint["workspace"] == body["workspace"]
                claim_request = {"step_id": step["id"], "revision": step["revision"]}
                claim = await client.post(uri + "/browser-step/claim", json=claim_request)
                assert claim.status_code == 200
                assert claim.json()["lease_seconds"] == 1800
                assert 1790 < await pool.fetchval("SELECT EXTRACT(EPOCH FROM lease_until-clock_timestamp()) FROM powerx_ai_jobs WHERE id=$1", uri.rsplit("/", 1)[-1]) <= 1800
                result = {"step_id": step["id"], "lease_token": claim.json()["lease_token"],
                          "result": browser_outcome}
                assert (await client.post(uri + "/browser-step/result", json=result)).status_code == 200
                assert (await client.post(uri + "/browser-step/result", json=result)).status_code == 409
                replies.append({"content": "Browser report received."})
                await work()
                done = (await client.get(uri)).json()
                assert done["status"] == "completed" and done["workspace"] == body["workspace"]
                tool = next(m for m in done["messages"] if m.get("tool_call_id") == "pico-run")
                assert json.loads(tool["content"]) == {**browser_outcome, "source": "unverified_browser_report"}
                assert await jobs._claim(pool) is None

            # A failed claimed execution also fences a second call emitted in
            # the same model response (not just a retry of the original step).
            uri, step = await park(call(simulate, "pico-failed"), call(simulate, "pico-after-failure"))
            claim = await client.post(uri + "/browser-step/claim", json={"step_id": step["id"], "revision": step["revision"]})
            assert (await client.post(uri + "/browser-step/result", json={"step_id": step["id"],
                "lease_token": claim.json()["lease_token"], "result": {"ok": False, "error": "compile failed"}})).status_code == 200
            replies.append({"content": "Build failed; ask before retrying."})
            await work()
            done = (await client.get(uri)).json()
            repeat = next(m for m in done["messages"] if m.get("tool_call_id") == "pico-after-failure")
            assert json.loads(repeat["content"])["error"] == jobs._PICO_RETRY_BLOCKED
            assert done["workspace"] == body["workspace"]
            assert await jobs._claim(pool) is None

            # An expired claimed Pico lease cannot be reclaimed or submitted,
            # including when the browser had already started a side effect.
            uri, step = await park(call(simulate, "pico-interrupted"), call(simulate, "pico-repeat"))
            request = {"step_id": step["id"], "revision": step["revision"]}
            claim = await client.post(uri + "/browser-step/claim", json=request)
            assert claim.status_code == 200
            await pool.execute("UPDATE powerx_ai_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", uri.rsplit("/", 1)[-1])
            assert (await client.post(uri + "/browser-step/claim", json=request)).status_code == 409
            assert (await client.post(uri + "/browser-step/result", json={"step_id": step["id"],
                "lease_token": claim.json()["lease_token"], "result": {"ok": True}})).status_code == 409
            replies.append({"content": "The Pico run was interrupted."})
            await work()
            done = (await client.get(uri)).json()
            tool = next(m for m in done["messages"] if m.get("tool_call_id") == "pico-interrupted")
            assert "not retried" in json.loads(tool["content"])["error"]
            repeat = next(m for m in done["messages"] if m.get("tool_call_id") == "pico-repeat")
            assert json.loads(repeat["content"])["error"] == jobs._PICO_RETRY_BLOCKED
            assert done["workspace"] == body["workspace"]
            assert await jobs._claim(pool) is None

            # An already-claimed old-version step has no lease metadata in its
            # stored step and completes normally without an upgrade or renewal.
            uri, step = await park(call(simulate, "legacy-pico"))
            old_token = uuid.uuid4().hex
            job_id = uri.rsplit("/", 1)[-1]
            await pool.execute("UPDATE powerx_ai_jobs SET lease_token=$2, lease_until=now()+interval '45 seconds' WHERE id=$1", job_id, old_token)
            assert (await client.post(uri + "/browser-step/claim", json={"step_id": step["id"], "revision": step["revision"]})).status_code == 409
            assert (await client.post(uri + "/browser-step/result", json={"step_id": step["id"], "lease_token": old_token,
                "result": {"ok": True}})).status_code == 200
            replies.append({"content": "Legacy browser report received."})
            await work()
            assert (await client.get(uri)).json()["status"] == "completed"
            # Read-only work stays on the short lease even with Pico active.
            uri, step = await park(call("read_live_measurements", "pico-read", '{"component_id":"led-1"}'))
            claim = await client.post(uri + "/browser-step/claim", json={"step_id": step["id"], "revision": step["revision"]})
            assert claim.json()["lease_seconds"] == 60
            assert (await client.post(uri + "/browser-step/result", json={"step_id": step["id"],
                "lease_token": claim.json()["lease_token"], "result": {"ok": True, "data_json": "{}"}})).status_code == 200
            replies.append({"content": "Read reported."})
            await work()
            assert (await client.get(uri)).json()["workspace"] == body["workspace"]

            # ESP uses the old browser-valid public shape, while the persisted
            # discriminator retains compile-only validation and lease fences.
            body["workspace"] = {**body["workspace"], "boards_json": json.dumps([
                {"id": "pico", "boardKind": "esp32-s3", "activeFileGroupId": "pico", "languageMode": "arduino"}])}
            uri, step = await park(call(simulate, "esp-compile"), call(simulate, "esp-repeat"))
            assert set(step) == {"id", "seconds", "revision"}
            persisted_step = json.loads(await pool.fetchval("SELECT browser_step FROM powerx_ai_jobs WHERE id=$1", uri.rsplit("/", 1)[-1]))
            assert persisted_step == {"id": step["id"], "seconds": step["seconds"], "kind": "esp_compile_v1"}
            checkpoint = (await client.get(uri, params={"checkpoint": True})).json()
            assert checkpoint["browser_step"] == step and checkpoint["workspace"] == body["workspace"]
            assert jobs._browser_board_kind(checkpoint["workspace"]) == "esp32-s3"
            assert (await client.get(uri)).json()["browser_step"] == step
            claim_request = {"step_id": step["id"], "revision": step["revision"]}
            assert (await client.post(uri + "/browser-step/claim", json=claim_request, headers={"X-Owner": outsider})).status_code == 404
            assert (await client.post(uri + "/browser-step/claim", json={**claim_request, "revision": "0" * 32})).status_code == 409
            claim = await client.post(uri + "/browser-step/claim", json=claim_request)
            assert claim.status_code == 200 and claim.json()["lease_seconds"] == 1800
            assert (await client.post(uri + "/browser-step/claim", json=claim_request)).status_code == 409
            payload = {"step_id": step["id"], "lease_token": claim.json()["lease_token"], "result": {"ok": True}}
            assert (await client.post(uri + "/browser-step/result", json=payload, headers={"X-Owner": outsider})).status_code == 404
            assert (await client.post(uri + "/browser-step/result", json={**payload, "lease_token": "0" * 32})).status_code == 409
            assert (await client.post(uri + "/browser-step/result", json={**payload, "result": {"ok": True, "serial": "claimed simulation"}})).status_code == 422
            assert (await client.post(uri + "/browser-step/result", json=payload)).status_code == 200
            assert (await client.post(uri + "/browser-step/result", json=payload)).status_code == 409
            replies.append({"content": "Compile reported; no simulation was performed."})
            await work()
            done = (await client.get(uri)).json()
            outcome = json.loads(next(m for m in done["messages"] if m.get("tool_call_id") == "esp-compile")["content"])
            assert outcome == {"ok": True, "source": "unverified_browser_report", "operation": "compile", "simulation_performed": False}
            repeat = json.loads(next(m for m in done["messages"] if m.get("tool_call_id") == "esp-repeat")["content"])
            assert repeat["error"] == jobs._ESP_RETRY_BLOCKED

            # ESP compile is a typed, parked browser step; it is not a server refusal.
            uri, step = await park(call("compile", "esp-tool-compile"), call("compile", "esp-tool-repeat"))
            assert set(step) == {"id", "seconds", "revision"} and step["seconds"] == 1
            persisted_step = json.loads(await pool.fetchval("SELECT browser_step FROM powerx_ai_jobs WHERE id=$1", uri.rsplit("/", 1)[-1]))
            assert persisted_step == {"id": step["id"], "seconds": 1, "kind": "esp_compile_v1"}
            claim = await client.post(uri + "/browser-step/claim", json={"step_id": step["id"], "revision": step["revision"]})
            assert claim.status_code == 200 and claim.json()["lease_seconds"] == 1800
            assert (await client.post(uri + "/browser-step/result", json={"step_id": step["id"],
                "lease_token": claim.json()["lease_token"], "result": {"ok": True}})).status_code == 200
            replies.append({"content": "Compile reported; no simulation was performed."})
            await work()
            done = (await client.get(uri)).json()
            outcome = json.loads(next(m for m in done["messages"] if m.get("tool_call_id") == "esp-tool-compile")["content"])
            assert outcome == {"ok": True, "source": "unverified_browser_report", "operation": "compile", "simulation_performed": False}
            repeat = json.loads(next(m for m in done["messages"] if m.get("tool_call_id") == "esp-tool-repeat")["content"])
            assert repeat["error"] == jobs._ESP_RETRY_BLOCKED

            # A legacy executor's unsupported-board failure is still accepted.
            uri, step = await park(call(simulate, "esp-legacy-decline"))
            claim = await client.post(uri + "/browser-step/claim", json={"step_id": step["id"], "revision": step["revision"]})
            assert claim.status_code == 200 and claim.json()["lease_seconds"] == 1800
            assert (await client.post(uri + "/browser-step/result", json={"step_id": step["id"],
                "lease_token": claim.json()["lease_token"], "result": {"ok": False, "error": "Browser does not support this board."}})).status_code == 200
            replies.append({"content": "Browser did not support the board."})
            await work()
            done = (await client.get(uri)).json()
            outcome = json.loads(next(m for m in done["messages"] if m.get("tool_call_id") == "esp-legacy-decline")["content"])
            assert outcome == {"ok": False, "error": "Browser does not support this board.",
                               "source": "unverified_browser_report", "operation": "compile", "simulation_performed": False}

            # An older browser can read and cancel the job; a late claimed result
            # is fenced even though the public step has no new discriminator.
            uri, step = await park(call(simulate, "esp-cancel"))
            claim_request = {"step_id": step["id"], "revision": step["revision"]}
            claim = await client.post(uri + "/browser-step/claim", json=claim_request)
            assert claim.status_code == 200 and claim.json()["lease_seconds"] == 1800
            assert (await client.post(uri + "/cancel")).json()["status"] == "cancelled"
            assert (await client.post(uri + "/browser-step/result", json={"step_id": step["id"],
                "lease_token": claim.json()["lease_token"], "result": {"ok": False, "error": "unsupported"}})).status_code == 409

            uri, step = await park(call(simulate, "esp-expired"))
            claim_request = {"step_id": step["id"], "revision": step["revision"]}
            claim = await client.post(uri + "/browser-step/claim", json=claim_request)
            assert claim.status_code == 200 and claim.json()["lease_seconds"] == 1800
            await pool.execute("UPDATE powerx_ai_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", uri.rsplit("/", 1)[-1])
            assert (await client.post(uri + "/browser-step/claim", json=claim_request)).status_code == 409
            assert (await client.post(uri + "/browser-step/result", json={"step_id": step["id"],
                "lease_token": claim.json()["lease_token"], "result": {"ok": True}})).status_code == 409
            assert (await client.post(uri + "/cancel")).json()["status"] == "cancelled"
            body["workspace"] = {**body["workspace"], "boards_json": json.dumps([
                {"id": "pico", "boardKind": "pi-pico-w", "activeFileGroupId": "pico", "languageMode": "arduino"}])}

            # Cancellation also fences a live long Pico claim and late result.
            uri, step = await park(call(simulate, "pico-cancel"))
            claim = await client.post(uri + "/browser-step/claim", json={"step_id": step["id"], "revision": step["revision"]})
            assert claim.json()["lease_seconds"] == 1800
            assert (await client.post(uri + "/cancel")).json()["status"] == "cancelled"
            assert (await client.post(uri + "/browser-step/result", json={"step_id": step["id"], "lease_token": claim.json()["lease_token"], "result": {"ok": True}})).status_code == 409
            assert await jobs._claim(pool) is None
            body["workspace"] = original_workspace

            # The new uncertainty guard does not suppress an AVR retry after
            # an ordinary browser failure; previous AVR behavior is unchanged.
            uri, step = await park(call(simulate, "avr-fail"), call(simulate, "avr-next"))
            claim = await client.post(uri + "/browser-step/claim", json={"step_id": step["id"], "revision": step["revision"]})
            assert claim.json()["lease_seconds"] == 60
            assert (await client.post(uri + "/browser-step/result", json={"step_id": step["id"],
                "lease_token": claim.json()["lease_token"], "result": {"ok": False, "error": "failed"}})).status_code == 200
            await work()
            next_state = (await client.get(uri)).json()
            assert next_state["status"] == "waiting_browser" and next_state["browser_step"]["id"] != step["id"]
            await client.post(uri + "/cancel")

            uri, step = await park(call(simulate, "first", '{"seconds":6}'), call(simulate, "second"))
            job_id = uri.rsplit("/", 1)[-1]
            assert len(step["id"]) == 32 and step["seconds"] == 6
            persisted = await pool.fetchrow("SELECT *, md5(workspace::text) AS revision FROM powerx_ai_jobs WHERE id=$1", job_id)
            assert json.loads(persisted["context"])[jobs._EXECUTION_LOCATION] == "intermediary"
            assert persisted["intermediary"] and persisted["phase"] == "waiting_browser"
            assert persisted["revision"] == step["revision"] and persisted["lease_token"] is None
            assert 59 < (persisted["lease_until"] - persisted["updated_at"]).total_seconds() <= 62
            assert simulate not in offered[0][1] and simulate in offered[1][1]
            assert "does not run simulations" in offered[1][0][0]["content"]
            assert await jobs._claim(pool) is None

            # Waiting remains active and discoverable, but cannot consume the worker.
            assert (await client.post("/jobs", json=body)).status_code == 409
            latest = (await client.get("/jobs/latest", params={"progress_only": True})).json()["job"]
            assert latest["browser_step"] == step and latest["workspace"] is None
            checkpoint = (await client.get(uri, params={"checkpoint": True})).json()
            assert checkpoint["browser_step"] == step and checkpoint["workspace"] == body["workspace"]
            assert checkpoint["workspace_revision"] == step["revision"]

            claim_uri, result_uri = uri + "/browser-step/claim", uri + "/browser-step/result"
            request = {"step_id": step["id"], "revision": step["revision"]}
            assert (await client.post(claim_uri, json=request, headers={"X-Owner": outsider})).status_code == 404
            assert (await client.post(claim_uri, json={**request, "revision": "0" * 32})).status_code == 409
            assert (await client.post(claim_uri, content=b" " * 1025)).status_code == 413
            await pool.execute("UPDATE users SET blocked=true WHERE id=$1::uuid", owner)
            assert (await client.post(claim_uri, json=request)).status_code == 403
            await pool.execute("UPDATE users SET blocked=false WHERE id=$1::uuid", owner)
            one, two = await asyncio.gather(*(client.post(claim_uri, json=request) for _ in range(2)))
            assert sorted([one.status_code, two.status_code]) == [200, 409]
            accepted_claim = (one if one.status_code == 200 else two).json()
            assert accepted_claim["lease_seconds"] == 60
            # Legacy clients only read the token; result payload is unchanged.
            token = accepted_claim["lease_token"]
            browser_result = {"step_id": step["id"], "lease_token": token, "result": {"ok": True, "serial": "hello", "serial_truncated": True}}
            assert (await client.post(result_uri, json=browser_result, headers={"X-Owner": outsider})).status_code == 404
            await pool.execute("UPDATE users SET blocked=true WHERE id=$1::uuid", owner)
            assert (await client.post(result_uri, json=browser_result)).status_code == 403
            await pool.execute("UPDATE users SET blocked=false WHERE id=$1::uuid", owner)
            assert (await client.post(result_uri, json={**browser_result, "lease_token": "0" * 32})).status_code == 409
            assert (await client.post(result_uri, json={**browser_result, "workspace": {}})).status_code == 422
            assert (await client.post(result_uri, json={**browser_result,
                "result": {"ok": True, "serial": "x" * 8001}})).status_code == 422
            assert (await client.post(result_uri, json={**browser_result,
                "result": {"ok": True, "serial_truncated": "true"}})).status_code == 422
            assert (await client.post(result_uri, content=b" " * 65537)).status_code == 413
            one, two = await asyncio.gather(*(client.post(result_uri, json=browser_result) for _ in range(2)))
            assert sorted([one.status_code, two.status_code]) == [200, 409]
            assert await pool.fetchval("SELECT status FROM powerx_ai_jobs WHERE id=$1", job_id) == "intermediary_queued"
            assert await legacy_claim() is None
            assert (await client.get(uri, params={"progress_only": True})).json()["status"] == "queued"

            # Same job and sequence; a settings change does not reroute accepted work.
            location = "server"
            await work()
            checkpoint = (await client.get(uri, params={"checkpoint": True})).json()
            next_step = checkpoint["browser_step"]
            assert next_step == {"id": next_step["id"], "seconds": 3, "revision": step["revision"]}
            assert next_step["id"] != step["id"] and checkpoint["workspace"] == body["workspace"]
            first = checkpoint["messages"][-1]
            assert first["tool_call_id"] == "first"
            assert json.loads(first["content"]) == {"ok": True, "serial": "hello", "serial_truncated": True, "source": "unverified_browser_report"}

            # A lost result cannot cause a second execution of that same step.
            request = {"step_id": next_step["id"], "revision": next_step["revision"]}
            accepted = await client.post(claim_uri, json=request)
            stale_result = {**browser_result, "step_id": next_step["id"], "lease_token": accepted.json()["lease_token"]}
            await pool.execute("UPDATE powerx_ai_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", job_id)
            assert (await client.post(claim_uri, json=request)).status_code == 409
            assert (await client.post(result_uri, json=stale_result)).status_code == 409
            replies.append({"content": "The second simulation was interrupted."})
            await work()
            terminal = (await client.get(uri)).json()
            assert terminal["status"] == "completed" and "browser_step" not in terminal
            assert terminal["workspace"] == body["workspace"]
            assert terminal["messages"][-2]["tool_call_id"] == "second"
            interrupted = json.loads(terminal["messages"][-2]["content"])
            assert not interrupted["ok"] and "not retried" in interrupted["error"]

            # A linked browser keeps a parked step alive by presence renewal. Stale,
            # foreign, malformed and claimed presence is refused.
            location = "intermediary"
            uri, present_step = await park(call(simulate, "present"))
            present_id = uri.rsplit("/", 1)[-1]
            present_body = {"step_id": present_step["id"], "revision": present_step["revision"]}
            presence = uri + "/browser-step/presence"
            assert (await client.post(presence, json={**present_body, "revision": "0" * 32})).status_code == 409
            assert (await client.post(presence, json={**present_body, "step_id": "1" * 32})).status_code == 409
            assert (await client.post(presence, json=present_body, headers={"X-Owner": outsider})).status_code == 404
            assert (await client.post(presence, json={"step_id": present_step["id"]})).status_code == 422
            await pool.execute("UPDATE powerx_ai_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", present_id)
            renewed = await client.post(presence, json=present_body)
            assert renewed.status_code == 200 and renewed.json() == {"ok": True, "expires_in": 60}
            assert await jobs._claim(pool) is None
            claim = await client.post(uri + "/browser-step/claim", json=present_body)
            assert claim.status_code == 200
            assert (await client.post(presence, json=present_body)).status_code == 409
            assert (await client.post(uri + "/cancel")).json()["status"] == "cancelled"

            # An unclaimed offer expires after 60s without presence. The job stops
            # with a reason, no model call is made, and the claim is not given out.
            location = "intermediary"
            uri, expired_step = await park(call(simulate, "expired"))
            expired_id = uri.rsplit("/", 1)[-1]
            await pool.execute("UPDATE powerx_ai_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", expired_id)
            assert (await client.post(uri + "/browser-step/claim", json={"step_id": expired_step["id"],
                "revision": expired_step["revision"]})).status_code == 409
            claimed = await jobs._claim(pool)
            assert claimed["phase"] == "browser_offer_expired"
            assert (await client.get(uri)).json()["status"] == "running"
            assert await legacy_claim() is None
            offered_before = len(offered)
            await jobs._run_job(pool, claimed)
            assert len(offered) == offered_before
            stopped = (await client.get(uri)).json()
            assert stopped["status"] == "failed" and stopped["error"] == jobs._BROWSER_ABSENT
            assert "browser_step" not in stopped
            assert await jobs._claim(pool) is None

            # Client context cannot enable the handoff on a plain server job.
            location = "server"
            body["context"][jobs._EXECUTION_LOCATION] = "intermediary"
            server_uri = await submit()
            server_row = await pool.fetchrow("SELECT intermediary, context FROM powerx_ai_jobs WHERE id=$1", server_uri.rsplit("/", 1)[-1])
            assert not server_row["intermediary"] and jobs._EXECUTION_LOCATION not in json.loads(server_row["context"])
            assert (await client.get(server_uri, params={"progress_only": True})).json()["execution_location"] == "server"
            await client.post(server_uri + "/cancel")
            location = "intermediary"

            # Legacy waiting offers with a NULL deadline expire relative to the
            # persisted park time, rather than being stranded forever.
            uri, legacy_step = await park(call(simulate, "legacy"))
            legacy_waiting_id = uri.rsplit("/", 1)[-1]
            await pool.execute("UPDATE powerx_ai_jobs SET lease_until=NULL, updated_at=now()-interval '25 hours' WHERE id=$1", legacy_waiting_id)
            assert (await client.post(uri + "/browser-step/claim", json={"step_id": legacy_step["id"],
                "revision": legacy_step["revision"]})).status_code == 409
            await work()
            legacy = (await client.get(uri)).json()
            assert legacy["status"] == "failed" and legacy["error"] == jobs._BROWSER_ABSENT

            # A revocation committed while claim is waiting for the user row
            # must win before the claim can return an execution token.
            uri, revocation_step = await park(call(simulate, "revoke"))
            async with pool.acquire() as conn:
                async with conn.transaction():
                    await conn.execute("UPDATE users SET blocked=true WHERE id=$1::uuid", owner)
                    pending = asyncio.create_task(client.post(uri + "/browser-step/claim", json={
                        "step_id": revocation_step["id"], "revision": revocation_step["revision"]}))
                    await asyncio.sleep(0.05)
                    assert not pending.done()
                assert (await pending).status_code == 403
            await pool.execute("UPDATE users SET blocked=false WHERE id=$1::uuid", owner)
            await client.post(uri + "/cancel")

            # Likewise a blocked owner cannot submit a previously issued result.
            uri, revocation_step = await park(call(simulate, "revoke_result"))
            claim = await client.post(uri + "/browser-step/claim", json={"step_id": revocation_step["id"],
                "revision": revocation_step["revision"]})
            payload = {"step_id": revocation_step["id"], "lease_token": claim.json()["lease_token"],
                       "result": {"ok": True, "serial_truncated": False}}
            async with pool.acquire() as conn:
                async with conn.transaction():
                    await conn.execute("UPDATE users SET blocked=true WHERE id=$1::uuid", owner)
                    pending = asyncio.create_task(client.post(uri + "/browser-step/result", json=payload))
                    await asyncio.sleep(0.05)
                    assert not pending.done()
                assert (await pending).status_code == 403
            await pool.execute("UPDATE users SET blocked=false WHERE id=$1::uuid", owner)
            await client.post(uri + "/cancel")

            # Cancellation racing the worker's park is fenced in the same update.
            uri = await submit()
            claimed = await jobs._claim(pool)
            await client.post(uri + "/cancel")
            await jobs._save(pool, claimed, status="waiting_browser", phase="waiting_browser",
                             browser_step={"id": uuid.uuid4().hex, "seconds": 3})
            row = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", uri.rsplit("/", 1)[-1])
            assert row["status"] == "cancelled" and row["phase"] == "done"
            assert row["browser_step"] is None and row["lease_until"] is None

            # Cancel waiting or in-flight claims: neither can resume the job.
            for in_flight in (False, True):
                uri, step = await park(call(simulate, "cancel"))
                request = {"step_id": step["id"], "revision": step["revision"]}
                if in_flight:
                    accepted = await client.post(uri + "/browser-step/claim", json=request)
                    token = accepted.json()["lease_token"]
                assert (await client.post(uri + "/cancel")).json()["status"] == "cancelled"
                assert (await client.post(uri + "/browser-step/claim", json=request)).status_code == 409
                if in_flight:
                    late = {**browser_result, "step_id": step["id"], "lease_token": token}
                    assert (await client.post(uri + "/browser-step/result", json=late)).status_code == 409
                assert await jobs._claim(pool) is None

        # Typed fallback and direct browser-only measurements use the same
        # transactional owner, revision, lease and one-result fences as AVR.
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            location = "intermediary"
            async def submit_readonly(name, arguments, ident):
                response = await client.post("/jobs", json=body)
                assert response.status_code == 200, response.text
                uri = "/jobs/" + response.json()["job_id"]
                replies.extend([{"tool_calls": [call(jobs.SKILL_TOOL_NAME, "skill")]},
                                {"tool_calls": [call(name, ident, arguments)]}])
                await work()
                state = (await client.get(uri, params={"checkpoint": True})).json()
                return uri, state

            for name, args in (("list_parts", '{"query":"mosfet 100v","limit":4}'),
                               ("describe_part", '{"type":"custom-part-unknown"}'),
                               ("read_live_measurements", '{"component_id":"led-1"}'),
                               ("probe_voltage", '{"positive":{"component_id":"r1","pin":"1"},"negative":{"ground":true},"measurement":"dc"}'),
                               ("inspect_waveform", '{"signals":[{"kind":"branch_current","branch_id":"v_source"}],"window":{"start_s":0,"end_s":1},"max_points_per_signal":12}')):
                uri, state = await submit_readonly(name, args, "readonly-call")
                assert state["status"] == "waiting_browser"
                step = state["browser_step"]
                assert step == {"id": step["id"], "revision": step["revision"], "seconds": 3,
                                "kind": "readonly_v1", "name": name, "arguments": json.loads(args)}
                assert state["workspace"] == body["workspace"]
                assert "read_live_measurements" in offered[-1][1]
                claim = {"step_id": step["id"], "revision": step["revision"]}
                assert (await client.post(uri + "/browser-step/claim", json=claim, headers={"X-Owner": outsider})).status_code == 404
                assert (await client.post(uri + "/browser-step/claim", json={**claim, "revision": "0" * 32})).status_code == 409
                response = await client.post(uri + "/browser-step/claim", json=claim)
                assert response.status_code == 200
                assert response.json()["lease_seconds"] == 60
                payload = {"step_id": step["id"], "lease_token": response.json()["lease_token"],
                           "result": {"ok": True, "data_json": '{"value":7}'}}
                assert (await client.post(uri + "/browser-step/result", json=payload, headers={"X-Owner": outsider})).status_code == 404
                assert (await client.post(uri + "/browser-step/result", json={**payload, "lease_token": "0" * 32})).status_code == 409
                assert (await client.post(uri + "/browser-step/result", json={**payload, "result": {"ok": True, "data_json": '"x"'}})).status_code == 422
                assert (await client.post(uri + "/browser-step/result", json={**payload, "result": {"ok": True, "data_json": '{"x":"' + 'x' * 12000 + '"}'}})).status_code == 422
                assert (await client.post(uri + "/browser-step/result", json={**payload, "result": {"ok": True, "data_json": '{}', "name": "forged"}})).status_code == 422
                assert (await client.post(uri + "/browser-step/result", json=payload)).status_code == 200
                assert (await client.post(uri + "/browser-step/result", json=payload)).status_code == 409
                replies.append({"content": "Browser report received."})
                await work()
                done = (await client.get(uri)).json()
                assert done["workspace"] == body["workspace"]
                tool = next(m for m in done["messages"] if m.get("tool_call_id") == "readonly-call")
                result = json.loads(tool["content"])
                assert result["source"] == "unverified_browser_report" and result["data_json"] == '{"value":7}'
                assert "untrusted" in result["trust_notice"]

            # Stale claims, including dedicated analog workers, cannot be replayed.
            for name, args in (("read_live_measurements", '{"component_id":"led-1"}'),
                               ("probe_voltage", '{"positive":{"ground":true},"negative":{"ground":true},"measurement":"dc"}'),
                               ("inspect_waveform", '{"signals":[{"kind":"branch_current","branch_id":"v1"}],"window":{"start_s":0,"end_s":1}}')):
                uri, state = await submit_readonly(name, args, "stale-read")
                step = state["browser_step"]
                response = await client.post(uri + "/browser-step/claim", json={"step_id": step["id"], "revision": step["revision"]})
                payload = {"step_id": step["id"], "lease_token": response.json()["lease_token"], "result": {"ok": True, "data_json": '{}'}}
                await pool.execute("UPDATE powerx_ai_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", uri.rsplit("/", 1)[-1])
                assert (await client.post(uri + "/browser-step/result", json=payload)).status_code == 409
                replies.append({"content": "Read interrupted."})
                await work()
                done = (await client.get(uri)).json()
                assert "not retried" in next(m for m in done["messages"] if m.get("tool_call_id") == "stale-read")["content"]

            # Invalid requests and mutations cannot create a browser step.
            for name, args in (("list_parts", '{"query":"100v","extra":1}'),
                               ("list_parts", '{"query":"100v","limit":true}'),
                               ("add_component", '{"type":"custom-part-unknown","x":0,"y":0}'),
                               ("read_live_measurements", '{"component_id":"x","extra":1}')):
                response = await client.post("/jobs", json=body)
                uri = "/jobs/" + response.json()["job_id"]
                replies.extend([{"tool_calls": [call(jobs.SKILL_TOOL_NAME, "skill")]},
                                {"tool_calls": [call(name, "invalid", args)]}, {"content": "Not available."}])
                await work()
                done = (await client.get(uri)).json()
                assert done["status"] == "completed" and "browser_step" not in done
                assert done["workspace"] == body["workspace"]

            # Tampering the persisted operation cannot redirect a claimed result.
            uri, state = await submit_readonly("describe_part", '{"type":"custom-part-unknown"}', "mismatch")
            step = state["browser_step"]
            tampered = {k: v for k, v in step.items() if k != "revision"}
            tampered["name"] = "list_boards"
            await pool.execute("UPDATE powerx_ai_jobs SET browser_step=$2::jsonb WHERE id=$1", uri.rsplit("/", 1)[-1], json.dumps(tampered))
            assert (await client.post(uri + "/browser-step/claim", json={"step_id": step["id"], "revision": step["revision"]})).status_code == 409
            await client.post(uri + "/cancel")

        # Upgrade a compatible pre-handoff job table without granting legacy
        # client context the new authority or changing existing checkpoints.
        await pool.execute("ALTER TABLE powerx_ai_jobs DROP COLUMN intermediary, DROP COLUMN browser_step")
        legacy_id = server_uri.rsplit("/", 1)[-1]
        await pool.execute("UPDATE powerx_ai_jobs SET context=$2::jsonb WHERE id=$1", legacy_id,
                           json.dumps({jobs._EXECUTION_LOCATION: "intermediary"}))
        monkeypatch.setattr(jobs, "_schema_ready", False)
        await jobs.ensure_schema()
        legacy = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", legacy_id)
        assert legacy["status"] == "cancelled" and json.loads(legacy["workspace"]) == body["workspace"]
        assert legacy["intermediary"] is False and legacy["browser_step"] is None

        # A NOINHERIT member of the table owner is not immediately entitled to
        # ALTER, even though pg_has_role(..., 'MEMBER') is true.
        await pool.execute("ALTER TABLE powerx_ai_jobs DROP COLUMN intermediary, DROP COLUMN browser_step")
        schema = await pool.fetchval("SELECT current_schema()")
        admin_role = await pool.fetchval("SELECT current_user")
        role = "handoff_dml_" + uuid.uuid4().hex
        table_owner = "handoff_owner_" + uuid.uuid4().hex
        user_rows = await pool.fetch("SELECT * FROM users ORDER BY id")
        legacy_before = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", legacy_id)
        await pool.execute(f'CREATE ROLE "{role}" NOLOGIN NOINHERIT')
        await pool.execute(f'CREATE ROLE "{table_owner}" NOLOGIN')
        try:
            await pool.execute(f'GRANT USAGE ON SCHEMA "{schema}" TO "{role}", "{table_owner}"')
            await pool.execute(f'ALTER TABLE powerx_ai_jobs OWNER TO "{table_owner}"')
            await pool.execute(f'GRANT "{table_owner}" TO "{role}"')
            await pool.execute(f'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "{schema}" TO "{role}"')

            async def set_role(conn):
                await conn.execute(f'SET ROLE "{role}"')

            async with asyncpg.create_pool(url, min_size=1, max_size=4,
                    server_settings={"search_path": schema}, setup=set_role) as limited:
                async def limited_pool():
                    return limited
                monkeypatch.setattr(jobs, "_pool", limited_pool)
                monkeypatch.setattr(jobs, "_schema_ready", False)
                async with limited.acquire() as conn:
                    assert await conn.fetchval("SELECT pg_has_role(current_user, $1, 'MEMBER')", table_owner)
                    assert not await conn.fetchval("SELECT pg_has_role(current_user, $1, 'USAGE')", table_owner)
                location = "server"
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                    response = await client.post("/jobs", json=body)
                    assert response.status_code == 200, response.text
                    uri = "/jobs/" + response.json()["job_id"]
                    assert not jobs._handoff_schema
                    assert (await client.get(uri)).json()["execution_location"] == "server"
                    assert (await client.get("/jobs/latest", params={"progress_only": True})).json()["job"]["execution_location"] == "server"
                    replies.append({"content": "Server still works."})
                    claimed = await jobs._claim(limited)
                    await jobs._run_job(limited, claimed)
                    assert (await client.get(uri)).json()["status"] == "completed"
                    response = await client.post("/jobs", json=body)
                    assert response.status_code == 200, response.text
                    assert (await client.post("/jobs/" + response.json()["job_id"] + "/cancel")).json()["status"] == "cancelled"
                    location = "intermediary"
                    response = await client.post("/jobs", json=body)
                    assert response.status_code == 503 and "migration" in response.json()["detail"]
                    # With only the trusted flag provisioned, handoff remains off,
                    # but both full and progress views must honor persisted data.
                    await pool.execute("ALTER TABLE powerx_ai_jobs ADD COLUMN intermediary boolean NOT NULL DEFAULT false")
                    await pool.execute("UPDATE powerx_ai_jobs SET intermediary=true WHERE id=$1", legacy_id)
                    monkeypatch.setattr(jobs, "_schema_ready", False)
                    legacy_uri = "/jobs/" + legacy_id
                    assert (await client.get(legacy_uri)).json()["execution_location"] == "intermediary"
                    assert (await client.get(legacy_uri, params={"progress_only": True})).json()["execution_location"] == "intermediary"
                    assert not jobs._handoff_schema

                    # Browser completion stays on its existing non-job route.
                    from app.ai import routes
                    app.include_router(routes.assistant_router, prefix="/assistant")
                    monkeypatch.setattr(routes, "get_service", lambda: service)
                    async def browser_complete(messages, tools):
                        return {"choices": [{"message": {"role": "assistant", "content": "Browser works"},
                                             "finish_reason": "stop"}]}
                    async def browser_charge(owner_id):
                        return "charge", 1
                    monkeypatch.setattr(service, "complete", browser_complete, raising=False)
                    monkeypatch.setattr(routes.billing_service, "charge_ai_call", browser_charge)
                    location = "browser"
                    result = await client.post("/assistant/complete", json=body)
                    assert result.status_code == 200, result.text
                    assert result.json()["message"]["content"] == "Browser works"

            # Direct ownership must still permit the additive migration, including
            # the case where one of the two columns is already present.
            async def set_owner(conn):
                await conn.execute(f'SET ROLE "{table_owner}"')
            async with asyncpg.create_pool(url, min_size=1, max_size=2,
                    server_settings={"search_path": schema}, setup=set_owner) as owned:
                async def owner_pool():
                    return owned
                monkeypatch.setattr(jobs, "_pool", owner_pool)
                monkeypatch.setattr(jobs, "_schema_ready", False)
                await jobs.ensure_schema()
                assert jobs._handoff_schema and jobs._intermediary_schema
            assert await pool.fetchval("SELECT browser_step IS NULL FROM powerx_ai_jobs WHERE id=$1", legacy_id)
            legacy_after = await pool.fetchrow("SELECT * FROM powerx_ai_jobs WHERE id=$1", legacy_id)
            assert all(legacy_after[key] == legacy_before[key] for key in legacy_before.keys())
            assert await pool.fetch("SELECT * FROM users ORDER BY id") == user_rows
        finally:
            await pool.execute(f'ALTER TABLE powerx_ai_jobs OWNER TO "{admin_role}"')
            await pool.execute(f'DROP OWNED BY "{role}"')
            await pool.execute(f'DROP OWNED BY "{table_owner}"')
            await pool.execute(f'DROP ROLE "{role}"')
            await pool.execute(f'DROP ROLE "{table_owner}"')

    async def run():
        admin = await asyncpg.connect(url)
        schema = "test_intermediary_" + uuid.uuid4().hex
        try:
            await admin.execute(f'CREATE SCHEMA "{schema}"')
            async with asyncpg.create_pool(url, min_size=1, max_size=5, server_settings={"search_path": schema}) as pool:
                await exercise(pool)
        finally:
            await admin.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
            await admin.close()

    asyncio.run(run())


@pytest.mark.parametrize(("name", "raw", "expected"), [
    ("list_parts", '{"query":"mosfet 100v","limit":60}', True),
    ("list_parts", '{"query":"x 10v","limit":true}', False),
    ("list_parts", '{"query":"x 10v","category":[]}', False),
    ("list_parts", '{"query":"x 10v","query":"x 20v"}', False),
    ("list_parts", '{"query":"void setup() { Serial.begin(9600); } 100v"}', False),
    ("describe_part", '{"type":"custom-part"}', True),
    ("describe_part", '{"type":""}', False),
    ("read_live_measurements", '{"component_id":"led-1"}', True),
    ("read_live_measurements", '{"component_id":"led-1","workspace":{}}', False),
    ("audit_wiring", '{}', True), ("list_boards", '{}', True),
    ("probe_voltage", '{"positive":{"ground":true},"negative":{"component_id":"a","pin":"1"},"measurement":"dc"}', True),
    ("probe_voltage", '{"positive":{"ground":1},"negative":{"ground":true},"measurement":"dc"}', False),
    ("probe_voltage", '{"positive":{"ground":true,"pin":"1"},"negative":{"ground":true},"measurement":"dc"}', False),
    ("probe_voltage", '{"positive":{"ground":true},"negative":{"ground":true},"measurement":"dc","window":{"start_s":0,"end_s":1}}', False),
    ("probe_voltage", '{"positive":{"ground":true},"negative":{"ground":true},"measurement":"rms"}', False),
    ("probe_voltage", '{"positive":{"ground":true},"negative":{"ground":true},"measurement":"rms","window":{"start_s":1,"end_s":1}}', False),
    ("inspect_waveform", '{"signals":[{"kind":"voltage","positive":{"ground":true},"negative":{"ground":true}}],"window":{"start_s":0,"end_s":2},"max_points_per_signal":256}', True),
    ("inspect_waveform", '{"signals":[],"window":{"start_s":0,"end_s":1}}', False),
    ("inspect_waveform", '{"signals":[{"kind":"branch_current","branch_id":"v1"}],"window":{"start_s":0,"end_s":2.1}}', False),
    ("inspect_waveform", '{"signals":[{"kind":"branch_current","branch_id":"v1"}],"window":{"start_s":0,"end_s":1},"max_points_per_signal":true}', False),
    ("inspect_waveform", '{"signals":[{"kind":"branch_current","branch_id":"v1"}],"window":{"start_s":0,"end_s":1},"max_step_s":1e999}', False),
    ("write_file", '{}', False),
])
def test_readonly_operation_allowlist_and_arguments(name, raw, expected):
    assert (jobs._readonly_arguments(name, raw) is not None) == expected


@pytest.mark.parametrize(("result", "valid"), [
    ({"ok": True, "data_json": '{}'}, True),
    ({"ok": True}, False), ({"ok": True, "data_json": '[]'}, False),
    ({"ok": True, "data_json": '{"x":NaN}'}, False),
    ({"ok": True, "data_json": '{"x":1,"x":2}'}, False),
    ({"ok": True, "data_json": '{"x":"' + 'é' * 5996 + '"}'}, True),
    ({"ok": True, "data_json": '{"x":"' + 'é' * 5997 + '"}'}, False),
    ({"ok": False, "error": "unavailable"}, True),
    ({"ok": True, "data_json": '{}', "serial": "forged"}, False),
    ({"ok": True, "data_json": '{}', "source": "trusted"}, False),
])
def test_readonly_result_schema(result, valid):
    assert jobs._valid_readonly_result(result) is valid


def test_browser_analog_surface_is_intermediary_act_and_skill_gated(monkeypatch):
    from app.ai.server_tools import server_allowed_tool_names
    from app.ai import server_tools
    monkeypatch.setattr(server_tools, 'analog_snapshot_enabled', lambda: False)
    names = {'probe_voltage', 'inspect_waveform'}
    assert names <= server_allowed_tool_names('act', True, intermediary=True)
    assert not names & server_allowed_tool_names('act', False, intermediary=True)
    assert not names & server_allowed_tool_names('suggest', True, intermediary=True)
    assert not names & server_allowed_tool_names('act', True, intermediary=False)
    assert not {'electrical_check', 'set_spec'} & server_allowed_tool_names('act', True, intermediary=True)
