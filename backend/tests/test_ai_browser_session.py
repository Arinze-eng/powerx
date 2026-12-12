"""Browser session tools: strict parsing, digest binding, step matching, cap and dispatch.

Pure tests run without a database. The dispatch tests drive jobs._execute with
_save stubbed, so no state is written. Postgres-backed claim/decline paths live
in test_ai_jobs_intermediary.py and are skipped without TEST_AI_JOBS_DATABASE_URL.
"""
import copy
import json
import uuid
from pathlib import Path

import pytest

from app.ai import browser_tools, jobs, server_tools
from app.ai.browser_tools import (BROWSER_SESSION_TOOLS, SESSION_KIND, SESSION_TOOL_NAMES, WRITE,
                                  args_digest, parse_arguments, registry_fixture, session_tool_definitions,
                                  tool_class, validate_arguments)

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "browser_tools.json").read_text())


# ---------- registry drift guard ----------

def test_registry_matches_checked_in_fixture():
    expected = {name: {"class": spec["class"], "kind": FIXTURE["kind"]} for name, spec in FIXTURE["tools"].items()}
    assert registry_fixture() == expected
    assert FIXTURE["kind"] == SESSION_KIND
    assert SESSION_TOOL_NAMES == frozenset(FIXTURE["tools"])


def test_model_definitions_match_registry_and_refuse_extra_keys():
    definitions = session_tool_definitions()
    assert [d["function"]["name"] for d in definitions] == list(BROWSER_SESSION_TOOLS)
    for definition in definitions:
        params = definition["function"]["parameters"]
        assert params["additionalProperties"] is False
        assert definition["function"]["description"]
        assert set(params["required"]) <= set(params["properties"])


def test_definitions_are_copies_not_registry_references():
    definitions = session_tool_definitions()
    definitions[0]["function"]["parameters"]["properties"]["injected"] = {"type": "string"}
    assert "injected" not in BROWSER_SESSION_TOOLS["start_simulation"]["properties"]


def test_only_write_tools_are_writes():
    writes = {name for name, spec in BROWSER_SESSION_TOOLS.items() if spec["class"] == WRITE}
    assert writes == {"start_simulation", "stop_simulation", "write_serial", "control_button"}
    assert tool_class("read_serial") == "read"
    assert tool_class("not_a_tool") is None


# ---------- fixture argument cases ----------

@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda c: f"{c['tool']}:{json.dumps(c['arguments'])[:60]}")
def test_fixture_argument_cases(case):
    raw = json.dumps(case["arguments"])
    assert (parse_arguments(case["tool"], raw) is not None) is case["valid"]
    assert (validate_arguments(case["tool"], case["arguments"]) is not None) is case["valid"]


# ---------- strict parsing ----------

@pytest.mark.parametrize(("name", "raw"), [
    ("read_serial", '{"max_chars":1,"max_chars":2}'),                 # duplicate key
    ("write_serial", '{"text":"a","text":"b"}'),                       # duplicate key
    ("read_serial", '{"max_chars":NaN}'),
    ("read_serial", '{"max_chars":Infinity}'),
    ("read_serial", '{"max_chars":-Infinity}'),
    ("read_serial", '[]'),
    ("read_serial", '"max_chars"'),
    ("read_serial", 'not json'),
    ("read_serial", ''),
    ("read_serial", '{"max_chars":1}' + " " * 5000),                   # over 4096 characters
    ("read_serial", None),
    ("read_serial", {"max_chars": 1}),                                  # dict, not a JSON string
    ("unknown_tool", '{}'),
    ("start_simulation", '{"workspace":{}}'),
    ("control_button", '{"component_id":"b","action":"press","extra":null}'),
])
def test_parse_refuses_malformed_or_unknown_input(name, raw):
    assert parse_arguments(name, raw) is None


def test_parse_accepts_exact_valid_arguments():
    assert parse_arguments("write_serial", '{"text":"ok","newline":true}') == {"text": "ok", "newline": True}


def test_validate_refuses_bool_as_int_and_float_for_integers():
    assert validate_arguments("read_serial", {"max_chars": True}) is None
    assert validate_arguments("read_serial", {"max_chars": 1.0}) is None
    assert validate_arguments("read_serial", {"max_chars": 8000}) == {"max_chars": 8000}


def test_validate_refuses_non_dict_and_unknown_tool():
    assert validate_arguments("read_serial", ["max_chars"]) is None
    assert validate_arguments("no_such_tool", {}) is None


def test_write_serial_text_bounds_and_printable_ascii():
    assert validate_arguments("write_serial", {"text": "x" * 512}) is not None
    assert validate_arguments("write_serial", {"text": "x" * 513}) is None
    assert validate_arguments("write_serial", {"text": "line\n"}) is None
    assert validate_arguments("write_serial", {"text": "\x00"}) is None
    assert validate_arguments("write_serial", {"text": "é"}) is None
    assert validate_arguments("write_serial", {"text": 5}) is None


def test_control_button_component_id_pattern():
    assert validate_arguments("control_button", {"component_id": "btn-1:a.b_2", "action": "press"}) is not None
    assert validate_arguments("control_button", {"component_id": "x" * 129, "action": "press"}) is None
    assert validate_arguments("control_button", {"component_id": "", "action": "press"}) is None
    assert validate_arguments("control_button", {"component_id": "btn1", "action": "PRESS"}) is None


# ---------- digest binding ----------

def test_digest_is_order_independent_and_argument_sensitive():
    a = {"text": "hi", "newline": True}
    b = {"newline": True, "text": "hi"}
    assert args_digest(a) == args_digest(b)
    assert args_digest(a) != args_digest({"text": "hi", "newline": False})
    assert args_digest(a) != args_digest({"text": "hi"})
    assert len(args_digest(a)) == 64


def test_digest_matches_documented_canonical_form():
    import hashlib
    args = {"action": "press", "component_id": "btn1"}
    canonical = json.dumps(args, sort_keys=True, separators=(",", ":"))
    assert args_digest(args) == hashlib.sha256(canonical.encode("utf-8")).hexdigest()


# ---------- _step_matches_call ----------

def _job(name, arguments, *, step=None, index=0):
    call = {"id": "call1", "type": "function", "function": {"name": name, "arguments": arguments}}
    return {"messages": [{"role": "assistant", "tool_calls": [call]}], "tool_index": index,
            "workspace": {}, "events": [], "step": step}


def _write_step(name, arguments, **overrides):
    args = parse_arguments(name, json.dumps(arguments))
    step = {"id": uuid.uuid4().hex, "seconds": 3, "kind": SESSION_KIND, "name": name, "arguments": args,
            "class": tool_class(name), "args_digest": args_digest(args)}
    step.update(overrides)
    return step


def _read_step(name, arguments, **overrides):
    args = parse_arguments(name, json.dumps(arguments))
    step = {"id": uuid.uuid4().hex, "seconds": 3, "kind": SESSION_KIND, "name": name, "arguments": args,
            "class": "read"}
    step.update(overrides)
    return step


def test_write_step_matches_its_call_with_digest():
    step = _write_step("write_serial", {"text": "hi"})
    job = _job("write_serial", '{"text":"hi"}')
    assert jobs._step_matches_call(job, step)
    assert jobs._is_session_write(step)


def test_read_step_matches_and_is_not_a_write():
    step = _read_step("read_serial", {"max_chars": 100})
    job = _job("read_serial", '{"max_chars":100}')
    assert jobs._step_matches_call(job, step)
    assert not jobs._is_session_write(step)


@pytest.mark.parametrize("mutate", [
    lambda s: s.update(args_digest="0" * 64),                       # digest of other args
    lambda s: s.update(args_digest="not-a-digest"),
    lambda s: s.pop("args_digest"),                                   # write without digest
    lambda s: s.update(arguments={"text": "other"}),                  # arguments differ from call
    lambda s: s.update(name="stop_simulation"),                       # tool name differs
    lambda s: s.update(**{"class": "read"}),                          # class forged to read
    lambda s: s.update(seconds=4),
    lambda s: s.update(extra=True),                                   # unknown key
    lambda s: s.update(id="xyz"),
])
def test_write_step_mismatches_are_refused(mutate):
    step = _write_step("write_serial", {"text": "hi"})
    mutate(step)
    assert not jobs._step_matches_call(_job("write_serial", '{"text":"hi"}'), step)


def test_read_step_with_digest_is_refused():
    step = _read_step("read_serial", {"max_chars": 5}, args_digest="0" * 64)
    assert not jobs._step_matches_call(_job("read_serial", '{"max_chars":5}'), step)


def test_session_step_refused_when_call_is_not_that_tool():
    step = _write_step("write_serial", {"text": "hi"})
    assert not jobs._step_matches_call(_job("stop_simulation", '{}'), step)


def test_session_step_refused_for_invalid_call_arguments():
    step = _write_step("write_serial", {"text": "hi"})
    assert not jobs._step_matches_call(_job("write_serial", '{"text":"hi","baud":1}'), step)
    assert not jobs._step_matches_call(_job("write_serial", '{"text":"hi","text":"hi"}'), step)


def test_session_step_refused_for_index_out_of_range():
    step = _write_step("start_simulation", {})
    assert not jobs._step_matches_call(_job("start_simulation", '{}', index=3), step)


def test_is_session_write_only_for_session_write_kind():
    assert not jobs._is_session_write({"kind": "readonly_v1", "class": WRITE})
    assert not jobs._is_session_write({"kind": SESSION_KIND, "class": "read"})
    assert not jobs._is_session_write(None)
    assert jobs._is_session_write({"kind": SESSION_KIND, "class": WRITE})


# ---------- cap counting ----------

def _history(calls):
    """calls: list of (id, name, outcome_or_None). Builds one assistant message per call."""
    messages = []
    for call_id, name, outcome in calls:
        messages.append({"role": "assistant", "tool_calls": [
            {"id": call_id, "type": "function", "function": {"name": name, "arguments": "{}"}}]})
        if outcome is not None:
            messages.append({"role": "tool", "tool_call_id": call_id, "content": json.dumps(outcome)})
    return messages


def _count_for(calls, current_name="start_simulation"):
    # _tool_calls reads the latest assistant message, which holds only the current call.
    job = {"messages": _history(calls + [("current", current_name, None)]), "tool_index": 0}
    return jobs._browser_wait_count(job)


def test_cap_is_twenty_and_counts_session_and_simulation_calls():
    assert jobs._BROWSER_STEP_CAP == 20
    calls = [(f"c{i}", "read_serial", {"ok": True}) for i in range(5)]
    calls += [("s", "start_simulation", {"ok": False, "error": "x"})]
    assert _count_for(calls) == 6


def test_fallback_counts_only_when_it_reached_a_browser():
    calls = [
        ("f1", "list_parts", {"ok": False, "error": "Found", "source": "unverified_browser_report"}),
        ("f2", "list_parts", {"ok": False, "error": "Invalid or unavailable browser operation.", "source": "server_handoff"}),
        ("f3", "describe_part", {"ok": False, "error": "Browser read-only offer expired without being claimed; it was not run.", "source": "server_handoff"}),
        ("f4", "list_parts", None),
    ]
    assert _count_for(calls) == 2


def test_current_call_is_not_counted():
    assert _count_for([]) == 0


def test_refused_calls_still_count_conservatively():
    calls = [("r1", "write_serial", {"ok": False, "error": jobs._INVALID_BROWSER_OP})]
    assert _count_for(calls) == 1


# ---------- server surface ----------

def test_session_tools_offered_only_to_intermediary_act():
    assert not SESSION_TOOL_NAMES & server_tools.server_allowed_tool_names("act", True, intermediary=True)
    assert SESSION_TOOL_NAMES <= server_tools.server_allowed_tool_names(
        "act", True, intermediary=True, browser_session_tools=True)
    assert not SESSION_TOOL_NAMES & server_tools.server_allowed_tool_names("suggest", True, intermediary=True)
    assert not SESSION_TOOL_NAMES & server_tools.server_allowed_tool_names("act", True, intermediary=False)


# ---------- dispatch refusals ----------

class _Stop(Exception):
    pass


def _dispatch(monkeypatch, name, arguments, mode="act", skill_loaded=True, browser_session_tools=True):
    """Run one tool call through _execute with _save stubbed. Returns (saves, job)."""
    saves = []
    job = {
        "id": uuid.uuid4().hex, "owner_id": str(uuid.uuid4()), "lease_token": None, "mode": mode,
        "intermediary": True, "phase": "tools", "status": "intermediary_running", "tool_index": 0,
        "cancel_requested": False, "turns": 1, "error": None, "charge_reference": None,
        "workspace": {}, "context": {"browser_session_tools_v1": browser_session_tools}, "events": [], "browser_step": None,
        "messages": [{"role": "user", "content": "go"},
                     {"role": "assistant", "tool_calls": [
                         {"id": "call1", "type": "function", "function": {"name": name, "arguments": arguments}}]}],
    }

    async def fake_save(pool, target, **fields):
        saves.append(fields)
        for key, value in fields.items():
            target[key] = value
        if fields.get("phase") == "ready" or fields.get("status") == "waiting_browser":
            raise _Stop()

    async def no_access(pool, target):
        return None

    monkeypatch.setattr(jobs, "_save", fake_save)
    monkeypatch.setattr(jobs, "_check_job_access", no_access)
    monkeypatch.setattr(jobs, "_skill_loaded", lambda messages: skill_loaded)
    import asyncio
    try:
        asyncio.run(jobs._execute(None, job))
    except _Stop:
        pass
    return saves, job


def _tool_content(job):
    tools = [m for m in job["messages"] if m.get("role") == "tool"]
    assert tools, "no tool outcome was recorded"
    return json.loads(tools[-1]["content"])


def test_dispatch_refuses_unknown_arguments_without_waiting(monkeypatch):
    saves, job = _dispatch(monkeypatch, "write_serial", '{"text":"hi","baud":9600}')
    assert not any(s.get("status") == "waiting_browser" for s in saves)
    assert _tool_content(job)["error"] == jobs._INVALID_BROWSER_OP


def test_dispatch_refuses_duplicate_keys_without_waiting(monkeypatch):
    saves, job = _dispatch(monkeypatch, "read_serial", '{"max_chars":1,"max_chars":2}')
    assert not any(s.get("status") == "waiting_browser" for s in saves)
    assert _tool_content(job)["error"] == jobs._INVALID_BROWSER_OP


def test_dispatch_refuses_when_cap_reached(monkeypatch):
    monkeypatch.setattr(jobs, "_browser_wait_count", lambda job: jobs._BROWSER_STEP_CAP)
    saves, job = _dispatch(monkeypatch, "read_serial", '{}')
    assert not any(s.get("status") == "waiting_browser" for s in saves)
    assert _tool_content(job)["error"] == jobs._BROWSER_CAP_REACHED


def test_dispatch_write_saves_step_with_class_and_digest(monkeypatch):
    saves, _ = _dispatch(monkeypatch, "write_serial", '{"text":"hi","newline":true}')
    step = saves[-1]["browser_step"]
    assert saves[-1]["status"] == "waiting_browser"
    assert step["kind"] == SESSION_KIND
    assert step["class"] == WRITE
    assert step["arguments"] == {"text": "hi", "newline": True}
    assert step["args_digest"] == args_digest({"text": "hi", "newline": True})


def test_dispatch_read_saves_step_without_digest(monkeypatch):
    saves, _ = _dispatch(monkeypatch, "read_serial", '{"max_chars":50}')
    step = saves[-1]["browser_step"]
    assert step["class"] == "read"
    assert "args_digest" not in step


def test_dispatch_refuses_session_tool_until_skill_is_loaded(monkeypatch):
    saves, job = _dispatch(monkeypatch, "read_serial", '{}', skill_loaded=False)
    assert not any(s.get("status") == "waiting_browser" for s in saves)
    assert _tool_content(job)["error"] == jobs._INVALID_BROWSER_OP


def test_dispatch_refuses_session_tool_outside_intermediary_act(monkeypatch):
    saves, job = _dispatch(monkeypatch, "start_simulation", '{}', mode="suggest")
    assert not any(s.get("status") == "waiting_browser" for s in saves)
    assert _tool_content(job)["error"] == jobs._INVALID_BROWSER_OP


def test_dispatch_refuses_session_tool_without_client_capability(monkeypatch):
    saves, job = _dispatch(monkeypatch, "read_serial", '{}', browser_session_tools=False)
    assert not any(s.get("status") == "waiting_browser" for s in saves)
    assert _tool_content(job)["error"] == jobs._INVALID_BROWSER_OP


# ---------- route body validation (refused before any database access) ----------

def _route_client(monkeypatch):
    import httpx
    from fastapi import FastAPI
    from app.auth.routes import require_auth_enabled, require_user

    app = FastAPI()
    app.include_router(jobs.router, prefix="/jobs")
    app.dependency_overrides[require_auth_enabled] = lambda: None
    app.dependency_overrides[require_user] = lambda: {"id": str(uuid.uuid4())}
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


def _post(monkeypatch, path, body):
    import asyncio
    async def go():
        async with _route_client(monkeypatch) as client:
            return await client.post(f"/jobs/{uuid.uuid4().hex}/{path}", json=body)
    return asyncio.run(go())


H = uuid.uuid4().hex
D = "a" * 64


@pytest.mark.parametrize("body", [
    {"step_id": H, "revision": H, "args_digest": "not-a-digest"},
    {"step_id": H, "revision": H, "args_digest": D.upper()},
    {"step_id": H, "revision": H, "args_digest": 5},
    {"step_id": H, "revision": H, "extra": 1},
    {"step_id": "nothex", "revision": H},
    {"step_id": H},
])
def test_claim_route_rejects_malformed_body(monkeypatch, body):
    assert _post(monkeypatch, "browser-step/claim", body).status_code == 422


@pytest.mark.parametrize("body", [
    {"step_id": H, "revision": H, "args_digest": D},          # decline takes no digest
    {"step_id": H},
    {"step_id": "nothex", "revision": H},
    {"step_id": H, "revision": H, "extra": 1},
])
def test_decline_route_rejects_malformed_body(monkeypatch, body):
    assert _post(monkeypatch, "browser-step/decline", body).status_code == 422
