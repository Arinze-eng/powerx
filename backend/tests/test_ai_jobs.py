"""Focused job-state tests; Postgres integration needs a separate live DB."""
import asyncio
import copy
import sys
import types

import pytest
from fastapi import HTTPException

from app.ai import jobs


def run(coro):
    return asyncio.run(coro)


def job(**overrides):
    base = dict(id="j1", lease_token="lease", owner_id="owner", status="running",
                phase="ready", mode="act", context={}, workspace={"active_board_id": None},
                messages=[{"role": "user", "content": "build"}], events=[], error=None,
                turns=0, tool_index=0, charge_reference=None, cancel_requested=False)
    base.update(overrides)
    return base


class Service:
    def __init__(self, replies):
        self.replies = iter(replies)
        self.calls = []
        self.store = types.SimpleNamespace(get_settings=lambda: {})

    def check_routes(self, **kw):
        return []

    async def complete(self, messages, tools):
        self.calls.append((copy.deepcopy(messages), copy.deepcopy(tools)))
        return {"choices": [{"message": next(self.replies)}]}


def call(name, ident):
    return {"id": ident, "type": "function", "function": {"name": name, "arguments": "{}"}}


def allow_access(monkeypatch):
    async def check(*args, **kwargs): pass
    monkeypatch.setattr(jobs, "_check_job_access", check)


def setup(monkeypatch, service):
    allow_access(monkeypatch)
    checkpoints = []
    async def save(pool, state, **fields):
        state.update(copy.deepcopy(fields))
        checkpoints.append(copy.deepcopy(state))
    async def charge(pool, state):
        state.update(phase="charged", charge_reference="ref")
        checkpoints.append(copy.deepcopy(state))
    monkeypatch.setattr(jobs, "_save", save)
    monkeypatch.setattr(jobs, "get_service", lambda: service)
    async def complete(pool, state, service, messages, tools):
        return await service.complete(messages, tools)
    monkeypatch.setattr(jobs, "_complete_cancellable", complete)
    monkeypatch.setattr(jobs, "_charge_for_job", charge)
    return checkpoints


def test_skill_gate_then_completion(monkeypatch):
    svc = Service([{"tool_calls": [call("write_file", "blocked"), call("read_component_skill", "skill")]},
                   {"content": "Done"}])
    checkpoints = setup(monkeypatch, svc)
    monkeypatch.setattr(jobs, "_skill_text", lambda: "skill content")
    state = job()
    run(jobs._execute(None, state))
    assert state["status"] == "completed"
    assert [c["function"]["name"] for c in svc.calls[0][1]] == ["read_component_skill"]
    assert any(t["function"]["name"] == "write_file" for t in svc.calls[1][1])
    assert state["messages"][1]["tool_calls"] == [call("read_component_skill", "skill")]
    assert state["messages"][2]["tool_call_id"] == "skill"
    assert any(c["phase"] == "tool_running" for c in checkpoints)
    assert sum(c["phase"] == "charged" for c in checkpoints) == 2


def test_multiple_tools_checkpoint_in_order(monkeypatch):
    svc = Service([{"content": "complete"}])
    checkpoints = setup(monkeypatch, svc)
    fake = types.ModuleType("app.ai.snapshot_tools")
    def execute(name, args, workspace):
        workspace.setdefault("applied", []).append(name)
        return {"ok": True, "data": name}
    fake.execute_tool = execute
    monkeypatch.setitem(sys.modules, "app.ai.snapshot_tools", fake)
    state = job(phase="tools", messages=[{"role":"assistant", "content":None,
                "tool_calls": [call("write_file", "a"), call("add_board", "b")]}])
    run(jobs._execute(None, state))
    assert state["workspace"]["applied"] == ["write_file", "add_board"]
    assert [m.get("tool_call_id") for m in state["messages"] if m["role"] == "tool"] == ["a", "b"]
    assert set(c["tool_index"] for c in checkpoints if c["phase"] == "tools" and c["tool_index"]) == {1, 2}
    assert state["status"] == "completed"


@pytest.mark.parametrize("phase", ["charging", "model", "tool_running"])
def test_ambiguous_operations_are_never_replayed(monkeypatch, phase):
    svc = Service([])
    setup(monkeypatch, svc)
    state = job(phase=phase)
    run(jobs._execute(None, state))
    assert state["status"] == "failed"
    assert "uncertain" in state["error"]
    assert not svc.calls


def test_cancellation_before_call_never_charges(monkeypatch):
    svc = Service([])
    setup(monkeypatch, svc)
    async def forbidden(pool, state):
        raise AssertionError("charged after cancel")
    monkeypatch.setattr(jobs, "_charge_for_job", forbidden)
    state = job(cancel_requested=True)
    run(jobs._execute(None, state))
    assert state["status"] == "cancelled"


def test_refund_recovery_does_not_call_model(monkeypatch):
    svc = Service([])
    setup(monkeypatch, svc)
    seen = []
    async def refund(pool, owner, reference):
        seen.append((owner, reference))
    monkeypatch.setattr(jobs, "_refund_for_job", refund)
    state = job(phase="refund", charge_reference="ref", error="Assistant request failed.")
    run(jobs._execute(None, state))
    assert state["status"] == "failed" and seen == [("owner", "ref")]
    assert not svc.calls


def test_lease_fences_checkpoint(monkeypatch):
    class Pool:
        async def fetchrow(self, query, *args):
            assert "lease_token=$2" in query and "lease_until>clock_timestamp()" in query
            return None
    state = job()
    with pytest.raises(jobs.LostLease):
        run(jobs._save(Pool(), state, phase="model"))
    assert state["phase"] == "ready"


def test_owner_read_uses_owner_predicate(monkeypatch):
    async def schema(): pass
    class Pool:
        async def fetchrow(self, sql, *args):
            assert "owner_id=$2::uuid" in sql and args == ("job", "other")
            return None
    async def pool(): return Pool()
    monkeypatch.setattr(jobs, "ensure_schema", schema)
    monkeypatch.setattr(jobs, "_pool", pool)
    with pytest.raises(HTTPException) as exc:
        run(jobs.get_job("job", {"id": "other"}))
    assert exc.value.status_code == 404


def test_submission_gate_and_database_failure(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.auth.routes import require_auth_enabled, require_user

    app = FastAPI()
    app.include_router(jobs.router, prefix="/api/assistant/jobs")
    app.dependency_overrides[require_auth_enabled] = lambda: None
    app.dependency_overrides[require_user] = lambda: {"id": "00000000-0000-0000-0000-000000000001"}
    state = {"execution_location": "browser"}
    svc = Service([])
    svc.store.get_settings = lambda: state
    async def mode(conn=None): return state["execution_location"]
    monkeypatch.setattr(jobs.execution_settings, "get_execution_location", mode)
    monkeypatch.setattr(jobs, "get_service", lambda: svc)
    body = {"mode": "suggest", "messages": [{"role": "user", "content": "hello"}],
            "context": {}, "workspace": {"active_board_id": None}}
    # New requests check the database before admission/configuration so retries can
    # recover accepted jobs even if configuration changes.
    async def schema(): pass
    fake_pool = AdmissionPool()
    async def pool(): return fake_pool
    monkeypatch.setattr(jobs, "ensure_schema", schema)
    monkeypatch.setattr(jobs, "_pool", pool)
    with TestClient(app) as client:
        assert client.post("/api/assistant/jobs", json=body).status_code == 403
        state["execution_location"] = "server"
        async def db_fail():
            raise RuntimeError("database down")
        monkeypatch.setattr(jobs, "ensure_schema", db_fail)
        assert client.post("/api/assistant/jobs", json=body).status_code == 503
        assert client.get("/api/assistant/jobs/latest").status_code == 503


def test_cancel_arriving_at_tool_checkpoint_prevents_tool(monkeypatch):
    allow_access(monkeypatch)
    svc = Service([])
    async def save(pool, state, **fields):
        state.update(fields)
        if fields.get("phase") == "tool_running":
            state["cancel_requested"] = True
    monkeypatch.setattr(jobs, "_save", save)
    state = job(phase="tools", messages=[{"role": "assistant", "tool_calls": [call("write_file", "a")]}])
    run(jobs._execute(None, state))
    assert state["status"] == "cancelled"
    assert "applied" not in state["workspace"]


def test_cancel_wins_race_with_final_completion():
    class Pool:
        async def fetchrow(self, sql, *args):
            assert "CASE WHEN cancel_requested THEN 'cancelled'" in sql
            return {"cancel_requested": True, "status": "cancelled"}
    state = job()
    run(jobs._save(Pool(), state, status="completed", phase="done"))
    assert state["status"] == "cancelled"


def test_generated_messages_cannot_bypass_existing_text_limits(monkeypatch):
    svc = Service([])
    setup(monkeypatch, svc)
    state = job(messages=[{"role": "user", "content": "x" * (jobs.limits.MAX_MESSAGE_CHARS + 1)}])
    with pytest.raises(ValueError):
        run(jobs._execute(None, state))
    assert not svc.calls
    assert state["phase"] == "ready"


def test_charged_checkpoint_is_refunded_without_model(monkeypatch):
    svc = Service([])
    setup(monkeypatch, svc)
    refunds = []
    async def refund(pool, owner, reference):
        refunds.append(reference)
    monkeypatch.setattr(jobs, "_refund_for_job", refund)
    state = job(phase="charged", charge_reference="ref")
    run(jobs._execute(None, state))
    assert state["status"] == "failed" and refunds == ["ref"]
    assert not svc.calls


def test_real_service_wire_skill_and_snapshot_tools(monkeypatch):
    allow_access(monkeypatch)
    """Use the actual HTTP client, service pool, skill, and snapshot executor."""
    import json
    import httpx
    from app.ai.pool import KeyPool
    from app.ai.service import AIService
    from app.ai.store import KeyRef, Route

    requests = []
    responses = [
        {"tool_calls": [call("read_component_skill", "skill")]},
        {"tool_calls": [{"id": "write", "type": "function", "function": {
            "name": "write_file", "arguments": json.dumps({"path": "main.ino", "content": "updated"})}}]},
        {"content": "Done", "reasoning_content": "private thought"},
    ]
    def handler(request):
        data = json.loads(request.content)
        requests.append(data)
        return httpx.Response(200, json={"choices": [{"message": responses.pop(0)}]})
    ref = KeyRef(1, 1, "test", "https://example.test/v1", "secret-key", "test", "-key")
    route = Route((1, 1), 1, "test-model", False, False, ref)
    class Store:
        def get_settings(self): return {}
        def effective_models(self): return [1]
        def active_routes(self): return [route]
    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            service = AIService(Store(), KeyPool(), http)
            monkeypatch.setattr(jobs, "get_service", lambda: service)
            async def save(pool, state, **fields): state.update(copy.deepcopy(fields))
            async def charge(pool, state): state.update(phase="charged", charge_reference="ref")
            monkeypatch.setattr(jobs, "_save", save)
            monkeypatch.setattr(jobs, "_charge_for_job", charge)
            workspace = {"active_board_id": None, "boards_json": "[]", "components_json": "[]",
                         "wires_json": "[]", "files": [{"name": "main.ino", "content": "old"}],
                         "file_groups": []}
            state = job(workspace=workspace, context={"project": {"files": [{"path": "main.ino", "content": "stale"}]}})
            await jobs._execute(None, state)
            return state
    state = run(exercise())
    assert state["status"] == "completed"
    assert state["workspace"]["files"][0]["content"] == "updated"
    assert requests[0]["tools"][0]["function"]["name"] == "read_component_skill"
    assert any(t["function"]["name"] == "write_file" for t in requests[1]["tools"])
    assert "updated" in requests[2]["messages"][0]["content"]
    assert "stale" not in requests[2]["messages"][0]["content"]
    assert requests[1]["messages"][-1]["role"] == "tool"


def test_real_service_never_retries_ambiguous_failure():
    import httpx
    from app.ai.pool import KeyPool
    from app.ai.service import AIService
    from app.ai.store import KeyRef, Route
    calls = []
    def handler(request):
        calls.append(request.url)
        raise httpx.ReadTimeout("timed out after provider may have accepted", request=request)
    refs = [KeyRef(i, i, "test", "https://example.test/v1", "secret-key", "test", "-key") for i in (1, 2)]
    routes = [Route((i, i), i, "test", False, False, ref) for i, ref in zip((1, 2), refs)]
    class Store:
        def effective_models(self): return [1]
        def active_routes(self): return routes
    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            with pytest.raises(jobs.ai_client.UpstreamError):
                await jobs._complete_once(AIService(Store(), KeyPool(), http), [{"role": "user", "content": "hi"}], None)
    run(exercise())
    assert len(calls) == 1


def test_live_cancellation_stops_inflight_provider(monkeypatch):
    started, stopped = [], []
    async def complete(*args):
        started.append(True)
        try: await asyncio.Event().wait()
        finally: stopped.append(True)
    class Pool:
        async def fetchrow(self, sql, *args): return {"cancel_requested": True}
    monkeypatch.setattr(jobs, "_complete_once", complete)
    monkeypatch.setattr(jobs, "CANCEL_POLL_SECONDS", 0.001)
    state = job()
    assert run(jobs._complete_cancellable(Pool(), state, None, [], None)) is None
    assert started and stopped and state["cancel_requested"]


def test_skill_gate_requires_actual_reference(monkeypatch):
    monkeypatch.setattr(jobs, "_skill_text", lambda: "actual skill")
    prefix = [{"role": "assistant", "tool_calls": [call("read_component_skill", "s")]}]
    def transcript(content):
        return prefix + [{"role": "tool", "tool_call_id": "s", "content": content}]
    assert not jobs._skill_loaded(transcript('"ok"'))
    assert not jobs._skill_loaded(transcript('{"ok":true,"data":"fake"}'))
    assert jobs._skill_loaded(transcript('{"ok":true,"data":"actual skill"}'))
    assert jobs._skill_loaded(transcript('{"loaded":true,"content":"actual skill"}'))


def test_suggest_mode_on_real_wire_has_no_tools(monkeypatch):
    allow_access(monkeypatch)
    import json
    import httpx
    from app.ai.pool import KeyPool
    from app.ai.service import AIService
    from app.ai.store import KeyRef, Route
    requests = []
    def handler(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200, json={"choices": [{"message": {"content": "suggestion"}}]})
    ref = KeyRef(1, 1, "test", "https://example.test/v1", "secret-key", "test", "-key")
    route = Route((1, 1), 1, "test", False, False, ref)
    class Store:
        def get_settings(self): return {}
        def effective_models(self): return [1]
        def active_routes(self): return [route]
    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            service = AIService(Store(), KeyPool(), http)
            monkeypatch.setattr(jobs, "get_service", lambda: service)
            async def save(pool, state, **fields): state.update(copy.deepcopy(fields))
            async def charge(pool, state): state.update(phase="charged", charge_reference="ref")
            monkeypatch.setattr(jobs, "_save", save)
            monkeypatch.setattr(jobs, "_charge_for_job", charge)
            state = job(mode="suggest")
            await jobs._execute(None, state)
            return state
    assert run(exercise())["status"] == "completed"
    assert "tools" not in requests[0] and "tool_choice" not in requests[0]


def test_cancel_inflight_refunds_and_preserves_snapshot(monkeypatch):
    allow_access(monkeypatch)
    stopped, refunds = [], []
    async def complete(*args):
        try: await asyncio.Event().wait()
        finally: stopped.append(True)
    async def save(pool, state, **fields): state.update(copy.deepcopy(fields))
    async def charge(pool, state): state.update(phase="charged", charge_reference="ref")
    async def refund(pool, owner, ref): refunds.append(ref)
    class Pool:
        async def fetchrow(self, sql, *args): return {"cancel_requested": True}
    monkeypatch.setattr(jobs, "_complete_once", complete)
    monkeypatch.setattr(jobs, "CANCEL_POLL_SECONDS", 0.001)
    monkeypatch.setattr(jobs, "_save", save)
    monkeypatch.setattr(jobs, "get_service", lambda: Service([]))
    monkeypatch.setattr(jobs, "_charge_for_job", charge)
    monkeypatch.setattr(jobs, "_refund_for_job", refund)
    state = job()
    run(jobs._execute(Pool(), state))
    assert state["status"] == "cancelled" and refunds == ["ref"] and stopped
    assert state["messages"] == [{"role": "user", "content": "build"}]


def test_project_context_uses_active_file_group():
    import json
    workspace = {"active_board_id": "board", "boards_json": json.dumps([
        {"id": "board", "boardKind": "arduino-uno", "activeFileGroupId": "g"}]),
        "components_json": "[]", "wires_json": "[]",
        "files": [{"name": "a.ino", "content": "stale"}],
        "file_groups": [{"groupId": "g", "files": [{"name": "a.ino", "content": "current"}]}]}
    context = jobs._current_context({}, workspace)
    assert context["project"]["files"][0]["content"] == "current"


class AdmissionPool:
    """A transaction/lock double; tests admission ordering, not Postgres itself."""
    def __init__(self):
        self.rows = {}
        self.design_locks = {}
        self.lock = None

    def acquire(self):
        if self.lock is None:
            self.lock = asyncio.Lock()
        pool = self
        class Acquisition:
            async def __aenter__(self): return AdmissionConnection(pool)
            async def __aexit__(self, *args): pass
        return Acquisition()


class AdmissionConnection:
    def __init__(self, pool):
        self.pool = pool
        self.locked = False

    def transaction(self):
        conn = self
        class Transaction:
            async def __aenter__(self): return self
            async def __aexit__(self, *args):
                if conn.locked:
                    conn.pool.lock.release()
        return Transaction()

    async def execute(self, sql, *args):
        if "pg_advisory_xact_lock" in sql:
            await self.pool.lock.acquire()
            self.locked = True
            # Yield to make concurrent test calls race for admission.
            await asyncio.sleep(0)
        elif "INSERT INTO powerx_ai_design_locks" in sql:
            assert self.locked
            self.pool.design_locks[args[0]] = args[1]
        else:
            assert self.locked and "INSERT INTO powerx_ai_jobs" in sql
            ident, owner, mode, context, workspace, messages, fingerprint, design_locked, status, *optional = args
            intermediary = optional[0] if optional else False
            assert ident not in self.pool.rows
            self.pool.rows[ident] = dict(id=ident, owner_id=owner, status=status,
                                         request_hash=fingerprint, workspace=workspace, messages=messages,
                                         design_locked=design_locked, intermediary=intermediary)

    async def fetchrow(self, sql, *args):
        assert self.locked
        if "SELECT locked FROM powerx_ai_design_locks" in sql:
            locked = self.pool.design_locks.get(args[0])
            return {"locked": locked} if locked is not None else None
        if "SELECT blocked FROM users" in sql:
            return {"blocked": False}
        if "SELECT id, status, request_hash" in sql:
            assert "owner_id=$2::uuid" in sql
            row = self.pool.rows.get(args[0])
            return row if row and row["owner_id"] == args[1] else None
        assert "count(*) FILTER (WHERE owner_id=$1::uuid)" in sql
        active = [row for row in self.pool.rows.values() if row["status"] in {"queued", "running", "waiting_browser"}]
        return {"total": len(active), "owned": sum(row["owner_id"] == args[0] for row in active)}


def test_admission_idempotency_concurrent_and_owner_scope(monkeypatch):
    import json
    import uuid
    from starlette.requests import Request
    pool = AdmissionPool()
    async def schema(): pass
    async def get_pool(): return pool
    monkeypatch.setattr(jobs, "ensure_schema", schema)
    monkeypatch.setattr(jobs, "_pool", get_pool)
    service = Service([])
    settings = {"execution_location": "server"}
    service.store.get_settings = lambda: settings
    async def mode(conn=None): return settings["execution_location"]
    monkeypatch.setattr(jobs.execution_settings, "get_execution_location", mode)
    monkeypatch.setattr(jobs, "get_service", lambda: service)
    monkeypatch.setattr(jobs._assistant_limiter, "check", lambda *args: None)
    owner = str(uuid.uuid4())
    other = str(uuid.uuid4())
    rid = str(uuid.uuid4())
    body = {"request_id": rid, "mode": "suggest", "messages": [{"role": "user", "content": "hello"}],
            "context": {}, "workspace": {"active_board_id": None}}

    def request(data):
        raw = json.dumps(data).encode()
        async def receive(): return {"type": "http.request", "body": raw, "more_body": False}
        return Request({"type": "http", "method": "POST", "path": "/", "headers": [],
                        "client": ("127.0.0.1", 10), "query_string": b""}, receive)

    async def submit(data, user=owner):
        try:
            return await jobs.submit(request(data), {"id": user})
        except HTTPException as exc:
            return exc.status_code

    async def exercise():
        # Same request concurrently returns one inserted job to both clients.
        first, retry = await asyncio.gather(submit(body), submit(body))
        assert first == retry and len(pool.rows) == 1
        # Distinct simultaneous requests from the same owner cannot create work.
        others = [dict(body, request_id=str(uuid.uuid4())) for _ in range(2)]
        assert await asyncio.gather(*(submit(b) for b in others)) == [409, 409]
        # Different IDs racing on a previously idle owner also admit just one.
        third = str(uuid.uuid4())
        racing = await asyncio.gather(*(submit(b, third) for b in others))
        assert sum(isinstance(v, dict) for v in racing) == 1 and 409 in racing
        # Neither new submissions nor retries depend on an entitlement table.
        assert await submit(body) == first
        # A reused token by another owner is independent, not a disclosure.
        other_job = await submit(body, other)
        assert other_job["job_id"] != first["job_id"] and len(pool.rows) == 3
        # Payload reuse mismatch must fail, even once original job has finished.
        pool.rows[first["job_id"]].update(status="completed", workspace="changed", messages="changed")
        assert await submit(dict(body, context={"changed": True})) == 409
        settings["execution_location"] = "browser"
        assert await submit(body) == {"job_id": first["job_id"], "status": "completed"}
        settings["execution_location"] = "server"
        # Old clients still work; simultaneous requests create at most one job.
        old = {k: v for k, v in body.items() if k != "request_id"}
        results = await asyncio.gather(submit(old), submit(old))
        assert sum(isinstance(v, dict) for v in results) == 1 and 409 in results
        assert await submit(dict(body, request_id="not-a-uuid")) == 422
        assert await submit(dict(body, request_id=None)) == 422
    run(exercise())


def test_latest_prioritizes_active_work(monkeypatch):
    async def schema(): pass
    class Pool:
        async def fetchrow(self, sql, *args):
            assert f"ORDER BY (status IN {jobs._ACTIVE_STATUSES}) DESC" in sql
            return None
    async def pool(): return Pool()
    monkeypatch.setattr(jobs, "ensure_schema", schema)
    monkeypatch.setattr(jobs, "_pool", pool)
    assert run(jobs.latest({"id": "owner"})) == {"job": None}


def test_server_prompt_reports_offline_limitations(monkeypatch):
    svc = Service([{"content": "done"}])
    setup(monkeypatch, svc)
    run(jobs._execute(None, job(mode="suggest")))
    system = svc.calls[0][0][0]["content"]
    assert "offline workspace snapshot" in system
    assert "call compile when asked to compile an Arduino Uno" in system
    assert "use audit_wiring" in system.lower()
    assert "canvas simulation, canvas serial i/o, electrical measurements, and design-loop tools require a live editor" in system.lower()
    assert "Do not claim these operations were performed" in system


def test_postgres_concurrent_admission_if_configured(monkeypatch):
    """Optional real-Postgres race in a disposable schema; set TEST_AI_JOBS_DATABASE_URL."""
    import json
    import os
    import uuid
    from starlette.requests import Request
    url = os.getenv("TEST_AI_JOBS_DATABASE_URL")
    if not url:
        pytest.skip("TEST_AI_JOBS_DATABASE_URL is not configured")
    asyncpg = pytest.importorskip("asyncpg")
    async def exercise():
        schema_name = "test_ai_jobs_" + uuid.uuid4().hex
        admin = await asyncpg.connect(url)
        await admin.execute(f'CREATE SCHEMA "{schema_name}"')
        pool = None
        try:
            pool = await asyncpg.create_pool(url, min_size=1, max_size=8,
                                             server_settings={"search_path": schema_name})
            async def get_pool(): return pool
            monkeypatch.setattr(jobs, "_pool", get_pool)
            monkeypatch.setattr(jobs.execution_settings.db, "get_pool", get_pool)
            monkeypatch.setattr(jobs.execution_settings, "_schema_ready", False)
            monkeypatch.setattr(jobs.execution_settings, "_schema_lock", asyncio.Lock())
            await jobs.execution_settings.set_execution_location("server")
            monkeypatch.setattr(jobs, "_schema_ready", False)
            monkeypatch.setattr(jobs, "_schema_lock", asyncio.Lock())
            svc = Service([])
            svc.store.get_settings = lambda: {"execution_location": "server"}
            monkeypatch.setattr(jobs, "get_service", lambda: svc)
            monkeypatch.setattr(jobs._assistant_limiter, "check", lambda *args: None)
            await pool.execute("CREATE TABLE users(id uuid PRIMARY KEY, blocked boolean NOT NULL DEFAULT false)")
            await jobs.ensure_schema()
            owner = str(uuid.uuid4())
            await pool.execute("CREATE TABLE powerx_entitlements(user_id uuid, entitlement text, active boolean, expires_at timestamptz)")
            await pool.execute("INSERT INTO users(id) VALUES($1::uuid)", owner)
            await pool.execute("INSERT INTO powerx_entitlements VALUES($1::uuid,'server_task',true,now()+interval '1 day')", owner)
            base = {"mode": "suggest", "messages": [{"role": "user", "content": "hello"}],
                    "context": {}, "workspace": {"active_board_id": None}}
            async def submit(request_id):
                raw = json.dumps(dict(base, request_id=request_id)).encode()
                async def receive(): return {"type": "http.request", "body": raw, "more_body": False}
                request = Request({"type": "http", "method": "POST", "path": "/", "headers": [],
                                   "client": ("127.0.0.1", 10), "query_string": b""}, receive)
                try:
                    return await jobs.submit(request, {"id": owner})
                except HTTPException as exc:
                    return exc.status_code
            requests = [str(uuid.uuid4()) for _ in range(8)]
            results = await asyncio.gather(*(submit(rid) for rid in requests))
            assert sum(isinstance(v, dict) for v in results) == 1
            assert results.count(409) == 7
            winner = next(i for i, result in enumerate(results) if isinstance(result, dict))
            assert await submit(requests[winner]) == results[winner]
            assert await pool.fetchval("SELECT count(*) FROM powerx_ai_jobs WHERE status IN ('queued','running')") == 1
        finally:
            if pool:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema_name}" CASCADE')
            await admin.close()
    run(exercise())


def test_charge_and_checkpoint_share_transaction_and_recheck_expiry(monkeypatch):
    async def access(*args, **kwargs): pass
    monkeypatch.setattr(jobs, "_require_job_access", access)
    calls = []
    class Conn:
        def transaction(self):
            class Tx:
                async def __aenter__(self): calls.append("begin")
                async def __aexit__(self, typ, value, tb): calls.append("rollback" if typ else "commit")
            return Tx()
        async def fetchrow(self, sql, *args):
            assert "lease_until>clock_timestamp()" in sql
            calls.append("lock" if "FOR UPDATE" in sql else "checkpoint")
            return {"cancel_requested": False}
    conn = Conn()
    class Pool:
        def acquire(self):
            class Acquire:
                async def __aenter__(self): return conn
                async def __aexit__(self, *args): pass
            return Acquire()
    async def schema(): pass
    async def debit(got_conn, owner, reference):
        assert got_conn is conn and owner == "owner" and reference.startswith("ai:")
        calls.append("debit")
    monkeypatch.setattr(jobs.billing, "_charge_ai_call_in_transaction", debit)
    state = job()
    run(jobs._charge_for_job(Pool(), state))
    assert calls == ["begin", "lock", "debit", "checkpoint", "commit"]
    assert state["phase"] == "charged" and state["charge_reference"].startswith("ai:")


def test_charge_rolls_back_when_lease_expires_during_debit(monkeypatch):
    async def access(*args, **kwargs): pass
    monkeypatch.setattr(jobs, "_require_job_access", access)
    calls = []
    class Conn:
        def transaction(self):
            class Tx:
                async def __aenter__(self): pass
                async def __aexit__(self, typ, value, tb): calls.append(typ)
            return Tx()
        async def fetchrow(self, sql, *args):
            return {"cancel_requested": False} if "FOR UPDATE" in sql else None
    conn = Conn()
    class Pool:
        def acquire(self):
            class Acquire:
                async def __aenter__(self): return conn
                async def __aexit__(self, *args): pass
            return Acquire()
    async def schema(): pass
    async def debit(*args): calls.append("debit")
    monkeypatch.setattr(jobs.billing, "_charge_ai_call_in_transaction", debit)
    state = job()
    with pytest.raises(jobs.LostLease):
        run(jobs._charge_for_job(Pool(), state))
    assert calls == ["debit", jobs.LostLease]
    assert state["phase"] == "ready" and state["charge_reference"] is None


def test_unknown_charge_commit_is_left_for_recovery(monkeypatch):
    calls = []
    async def execute(pool, state): raise jobs.ChargeUncertain()
    async def save(*args, **kwargs): calls.append("unsafe failure checkpoint")
    monkeypatch.setattr(jobs, "_execute", execute)
    monkeypatch.setattr(jobs, "_save", save)
    run(jobs._run_job(None, job()))
    assert not calls


def test_unknown_original_charge_cannot_mint_paid_credits(monkeypatch):
    calls = []
    class Conn:
        def transaction(self):
            class Tx:
                async def __aenter__(self): pass
                async def __aexit__(self, *args): pass
            return Tx()
        async def fetchrow(self, sql, *args):
            return None if "credit_ledger" in sql else {"id": "owner"}
        async def fetchval(self, *args): return None
        async def execute(self, sql, *args): calls.append(sql)
    conn = Conn()
    class Pool:
        def acquire(self):
            class Acquire:
                async def __aenter__(self): return conn
                async def __aexit__(self, *args): pass
            return Acquire()
    async def schema(): pass
    async def pool(): return Pool()
    with pytest.raises(ValueError):
        run(jobs._refund_for_job(Pool(), "owner", "ai:not-their-charge"))
    assert not calls


def test_view_returns_surviving_data_even_if_legacy_retired_flag_is_set():
    row = {"id": "j", "status": "completed", "retired": True,
           "workspace": '{"file":"surviving"}', "messages": '[{"role":"user"}]',
           "events": '[{"type":"assistant"}]', "error": "original"}
    result = jobs._view(row)
    assert result["workspace"] == {"file": "surviving"}
    assert result["messages"] == [{"role": "user"}]
    assert result["events"] == [{"type": "assistant"}]
    assert result["error"] == "original"


def test_commit_acknowledgement_loss_does_not_guess_result(monkeypatch):
    class Conn:
        def transaction(self):
            class Tx:
                async def __aenter__(self): pass
                async def __aexit__(self, *args): raise ConnectionError("commit response lost")
            return Tx()
        async def fetchrow(self, sql, *args): return {"cancel_requested": False}
    conn = Conn()
    class Pool:
        def acquire(self):
            class Acquire:
                async def __aenter__(self): return conn
                async def __aexit__(self, *args): pass
            return Acquire()
    async def schema(): pass
    async def debit(*args): pass
    monkeypatch.setattr(jobs.billing, "_charge_ai_call_in_transaction", debit)
    state = job()
    with pytest.raises(jobs.ChargeUncertain):
        run(jobs._charge_for_job(Pool(), state))
    assert state["phase"] == "ready" and state["charge_reference"] is None


def test_submission_size_limit_counts_stream_bytes_before_parsing(monkeypatch):
    from starlette.requests import Request
    async def receive():
        return {"type": "http.request", "body": b"x" * (jobs.MAX_INPUT + 1), "more_body": False}
    request = Request({"type": "http", "method": "POST", "path": "/", "headers": [],
                       "client": ("127.0.0.1", 10), "query_string": b""}, receive)
    with pytest.raises(HTTPException) as error:
        run(jobs.submit(request, {"id": "irrelevant"}))
    assert error.value.status_code == 413


def test_postgres_atomic_charge_and_crash_recovery_if_configured(monkeypatch):
    """Exercise actual billing/job transactions in a temporary, isolated schema."""
    import os
    import uuid
    url = os.getenv("TEST_AI_JOBS_DATABASE_URL")
    if not url:
        pytest.skip("TEST_AI_JOBS_DATABASE_URL is not configured")
    asyncpg = pytest.importorskip("asyncpg")

    async def exercise():
        schema_name = "test_ai_job_billing_" + uuid.uuid4().hex
        admin = await asyncpg.connect(url)
        await admin.execute(f'CREATE SCHEMA "{schema_name}"')
        pool = None
        try:
            pool = await asyncpg.create_pool(url, min_size=1, max_size=8,
                                             server_settings={"search_path": schema_name})
            await pool.execute("""CREATE TABLE users(id uuid PRIMARY KEY, credits bigint NOT NULL, blocked boolean NOT NULL DEFAULT false,
                powerx_daily_day date, powerx_daily_used int NOT NULL DEFAULT 0)""")
            await pool.execute("CREATE TABLE app_settings(key text PRIMARY KEY, value text)")
            await pool.execute("INSERT INTO app_settings VALUES('powerx_free_daily_credits','0')")
            await pool.execute("""CREATE TABLE credit_ledger(id bigserial PRIMARY KEY, user_id uuid NOT NULL,
                delta bigint NOT NULL, kind text NOT NULL, reference text UNIQUE NOT NULL,
                note text NOT NULL, source text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())""")
            async def get_pool(): return pool
            monkeypatch.setattr(jobs, "_pool", get_pool)
            monkeypatch.setattr(jobs.billing.db, "get_pool", get_pool)
            monkeypatch.setattr(jobs, "_schema_ready", False)
            monkeypatch.setattr(jobs, "_schema_lock", asyncio.Lock())
            await jobs.ensure_schema()
            await pool.execute("CREATE TABLE powerx_entitlements(user_id uuid, entitlement text, active boolean, expires_at timestamptz)")
            owner = str(uuid.uuid4())
            await pool.execute("INSERT INTO powerx_entitlements VALUES($1::uuid, 'legacy', true, NULL), ($1::uuid, 'server_task', true, now()+interval '1 day')", owner)
            async def forbidden_general_schema():
                raise AssertionError("background job called entitlement migration")
            monkeypatch.setattr(jobs.billing, "ensure_schema", forbidden_general_schema)
            await pool.execute("INSERT INTO users(id,credits) VALUES($1::uuid,3)", owner)
            await pool.execute("""INSERT INTO powerx_ai_jobs(id,owner_id,status,phase,mode,context,workspace,messages)
                VALUES('j',$1::uuid,'queued','ready','suggest','{}','{}','[]')""", owner)
            claims = await asyncio.gather(*(jobs._claim(pool) for _ in range(4)))
            claimed = [x for x in claims if x]
            assert len(claimed) == 1
            state = claimed[0]
            await jobs._charge_for_job(pool, state)
            assert await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 2
            assert await pool.fetchval("SELECT phase FROM powerx_ai_jobs WHERE id='j'") == "charged"
            # Restart after committing charge but before provider request.
            await pool.execute("UPDATE powerx_ai_jobs SET lease_until=now()-interval '1 second' WHERE id='j'")
            recovered = await jobs._claim(pool)
            assert recovered["lease_token"] != state["lease_token"]
            with pytest.raises(jobs.LostLease):
                await jobs._save(pool, state, phase="model")
            await jobs._execute(pool, recovered)
            assert await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 3
            assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE kind='refund'") == 1
            assert await pool.fetchval("SELECT status FROM powerx_ai_jobs WHERE id='j'") == "failed"
            assert await pool.fetchval("SELECT count(*) FROM powerx_entitlements WHERE expires_at IS NULL") == 1
            # A repeated recovery/refund must not mint another credit.
            await jobs._refund_for_job(pool, owner, state["charge_reference"])
            assert await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 3
            # Daily-free credit refunds are also idempotent and do not touch paid credit.
            await pool.execute("UPDATE app_settings SET value='2' WHERE key='powerx_free_daily_credits'")
            await pool.execute("""INSERT INTO powerx_ai_jobs(id,owner_id,status,phase,mode,context,workspace,messages)
                VALUES('daily',$1::uuid,'queued','ready','suggest','{}','{}','[]')""", owner)
            daily = await jobs._claim(pool)
            await jobs._charge_for_job(pool, daily)
            assert await pool.fetchval("SELECT powerx_daily_used FROM users WHERE id=$1::uuid", owner) == 1
            await asyncio.gather(*(jobs._refund_for_job(pool, owner, daily["charge_reference"]) for _ in range(3)))
            assert await pool.fetchval("SELECT powerx_daily_used FROM users WHERE id=$1::uuid", owner) == 0
            assert await pool.fetchval("SELECT credits FROM users WHERE id=$1::uuid", owner) == 3
            assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE reference=$1", "refund:" + daily["charge_reference"]) == 1
        finally:
            if pool:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema_name}" CASCADE')
            await admin.close()
    run(exercise())


def test_postgres_worker_keeps_old_job_contents_and_unrelated_rows(monkeypatch):
    """An idle worker must not retire old jobs or migrate unrelated data."""
    import os
    import uuid
    url = os.getenv("TEST_AI_JOBS_DATABASE_URL")
    if not url:
        pytest.skip("TEST_AI_JOBS_DATABASE_URL is not configured")
    asyncpg = pytest.importorskip("asyncpg")

    async def exercise():
        schema_name = "test_ai_job_preserve_" + uuid.uuid4().hex
        admin = await asyncpg.connect(url)
        await admin.execute(f'CREATE SCHEMA "{schema_name}"')
        pool = None
        worker = None
        try:
            pool = await asyncpg.create_pool(url, server_settings={"search_path": schema_name})
            async def get_pool(): return pool
            monkeypatch.setattr(jobs, "_pool", get_pool)
            monkeypatch.setattr(jobs, "_schema_ready", False)
            monkeypatch.setattr(jobs, "_schema_lock", asyncio.Lock())
            await pool.execute("CREATE TABLE users(id uuid PRIMARY KEY)")
            await jobs.ensure_schema()
            # Simulate a database on which the removed migration already ran.
            await pool.execute("ALTER TABLE powerx_ai_jobs ADD COLUMN retired boolean NOT NULL DEFAULT false")
            await pool.execute("CREATE TABLE unrelated_data(id integer PRIMARY KEY, value text)")
            await pool.execute("INSERT INTO unrelated_data VALUES(1, 'do not touch')")
            owner = str(uuid.uuid4())
            await pool.execute("INSERT INTO users(id) VALUES($1::uuid)", owner)
            for status in ("completed", "failed", "cancelled"):
                await pool.execute("""INSERT INTO powerx_ai_jobs
                    (id, owner_id, status, phase, mode, context, workspace, messages, events, error, retired, updated_at)
                    VALUES($1,$2::uuid,$1,'done','suggest','{"secret":"context"}',
                           '{"file":"contents"}','[{"role":"user"}]','[{"type":"event"}]',
                           'original error', $3, now()-interval '30 days')""",
                    status, owner, status == "completed")
            before = await pool.fetch("SELECT * FROM powerx_ai_jobs ORDER BY id")
            other_before = await pool.fetch("SELECT * FROM unrelated_data")
            # Re-running schema setup must tolerate and retain the legacy column.
            monkeypatch.setattr(jobs, "_schema_ready", False)
            reached_claim = asyncio.Event()
            claim = jobs._claim
            async def observed_claim(pool):
                result = await claim(pool)
                reached_claim.set()
                return result
            monkeypatch.setattr(jobs, "_claim", observed_claim)
            async def forbidden_general_schema():
                raise AssertionError("idle worker ran unrelated billing migration")
            monkeypatch.setattr(jobs.billing, "ensure_schema", forbidden_general_schema)
            worker = asyncio.create_task(jobs._worker_loop())
            await asyncio.wait_for(reached_claim.wait(), timeout=5)
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
            assert await pool.fetch("SELECT * FROM powerx_ai_jobs ORDER BY id") == before
            assert await pool.fetch("SELECT * FROM unrelated_data") == other_before
            assert jobs._view(before[0])["workspace"] == {"file": "contents"}
        finally:
            if worker and not worker.done():
                worker.cancel()
                await asyncio.gather(worker, return_exceptions=True)
            if pool:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema_name}" CASCADE')
            await admin.close()
    run(exercise())


def test_cancel_compile_wait_preserves_shielded_build(monkeypatch):
    from app.ai import server_compile
    async def main():
        started, release, completed = asyncio.Event(), asyncio.Event(), asyncio.Event()
        async def build():
            started.set()
            await release.wait()
            completed.set()
            return {"ok": True}
        async def compile_snapshot(*args):
            task = asyncio.create_task(build())
            return await asyncio.shield(task)
        class Pool:
            async def fetchrow(self, *args): return {"cancel_requested": True}
        monkeypatch.setattr(server_compile, "compile_snapshot", compile_snapshot)
        monkeypatch.setattr(jobs, "CANCEL_POLL_SECONDS", .01)
        state = job()
        task = asyncio.create_task(jobs._compile_cancellable(Pool(), state, {}, "{}"))
        await asyncio.wait_for(started.wait(), 1)
        assert await asyncio.wait_for(task, 1) is None
        assert state["cancel_requested"] and not completed.is_set()
        release.set()
        await asyncio.wait_for(completed.wait(), 1)
    run(main())


def test_compile_wait_fails_closed_on_lost_lease(monkeypatch):
    from app.ai import server_compile
    async def main():
        async def compile_snapshot(*args): await asyncio.Event().wait()
        class Pool:
            async def fetchrow(self, *args): return None
        monkeypatch.setattr(server_compile, "compile_snapshot", compile_snapshot)
        monkeypatch.setattr(jobs, "CANCEL_POLL_SECONDS", .01)
        with pytest.raises(jobs.LostLease):
            await jobs._compile_cancellable(Pool(), job(), {}, "{}")
    run(main())


def test_job_access_uses_only_existing_unblocked_account():
    class Conn:
        def __init__(self, owner):
            self.owner = owner
            self.queries = []

        async def fetchrow(self, sql, *args):
            self.queries.append((sql, args))
            assert "FROM users" in sql and "entitlement" not in sql
            return self.owner

    async def check():
        conn = Conn({"blocked": False})
        await jobs._require_job_access(conn, "owner", lock=True)
        assert conn.queries[0][0].endswith(" FOR SHARE")
        for owner in (None, {"blocked": True}):
            with pytest.raises(jobs.JobAccessDenied):
                await jobs._require_job_access(Conn(owner), "owner")
    run(check())


def test_real_component_skill_does_not_exceed_generated_message_limit(monkeypatch):
    svc = Service([{'tool_calls': [call('read_component_skill', 'skill')]}, {'content': 'Done'}])
    setup(monkeypatch, svc)
    state = job()
    run(jobs._execute(None, state))
    assert state['status'] == 'completed'
    assert len(state['messages'][2]['content']) < jobs.limits.MAX_MESSAGE_CHARS
    assert any(t['function']['name'] == 'add_component' for t in svc.calls[1][1])


def test_legacy_wiring_audit_is_bounded_for_next_model_request(monkeypatch):
    import json
    svc = Service([{'content': 'Wiring checked'}])
    setup(monkeypatch, svc)
    audit = {'complete': False, 'summary': {'blocking_issues': 200},
             'blockers': [{'component_id': str(i), 'pin': 'GND', 'message': 'x' * 700} for i in range(200)]}
    text = json.dumps(audit)
    assert len(text) > jobs.limits.MAX_TOOL_MESSAGE_CHARS
    history = [{'role': 'user', 'content': 'continue'},
               {'role': 'assistant', 'content': None, 'tool_calls': [call('audit_wiring', 'audit')]},
               {'role': 'tool', 'tool_call_id': 'audit', 'content': text}]
    state = job(messages=copy.deepcopy(history))
    run(jobs._execute(None, state))
    sent = json.loads(svc.calls[0][0][-1]['content'])
    assert sent['summary']['blocking_issues'] == 200 and sent['complete'] is False
    assert sent['pagination']['blockers']['next_offset'] == 20
    assert history[2]['content'] == text  # original snapshot stays intact
    assert state['status'] == 'completed'


def test_skill_gate_accepts_original_full_reference_for_restored_tasks():
    import json
    full = jobs._full_skill_text()
    history = [{'role': 'assistant', 'tool_calls': [call('read_component_skill', 'legacy')]},
               {'role': 'tool', 'tool_call_id': 'legacy', 'content': json.dumps({'loaded': True, 'content': full})}]
    assert jobs._skill_loaded(history)
