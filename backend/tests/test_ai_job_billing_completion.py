"""Billing boundaries for model completion and recovery."""
import asyncio
import copy
import types

import pytest

from app.ai import jobs


def state():
    return dict(id="job", lease_token="lease", owner_id="owner", status="running",
                phase="ready", mode="suggest", context={}, workspace={},
                messages=[{"role": "user", "content": "hello"}], events=[], error=None,
                turns=0, tool_index=0, charge_reference=None, cancel_requested=False)


def setup(monkeypatch, response):
    checkpoints = []
    async def save(pool, job, **fields):
        job.update(copy.deepcopy(fields))
        checkpoints.append(copy.deepcopy(job))
    async def charge(pool, job):
        job.update(phase="charged", charge_reference="ref")
    async def complete(*args):
        return response
    async def access(*args):
        pass
    refunds = []
    async def refund(pool, owner, reference):
        refunds.append(reference)
    service = types.SimpleNamespace(check_routes=lambda **kw: [],
                                    store=types.SimpleNamespace(get_settings=lambda: {}))
    monkeypatch.setattr(jobs, "_save", save)
    monkeypatch.setattr(jobs, "_charge_for_job", charge)
    monkeypatch.setattr(jobs, "_complete_cancellable", complete)
    monkeypatch.setattr(jobs, "_check_job_access", access)
    monkeypatch.setattr(jobs, "_refund_for_job", refund)
    monkeypatch.setattr(jobs, "get_service", lambda: service)
    return checkpoints, refunds


@pytest.mark.parametrize("response", [
    {"choices": []},
    {"choices": [{"message": {"tool_calls": [{"function": "not-an-object"}]}}]},
    {"choices": [{"message": {"content": "x" * 1000}}]},
])
def test_unusable_provider_output_is_refunded(monkeypatch, response):
    checkpoints, refunds = setup(monkeypatch, response)
    monkeypatch.setattr(jobs, "MAX_STATE", 500)
    job = state()
    asyncio.run(jobs._execute(None, job))
    assert refunds == ["ref"]
    assert job["status"] == "failed" and job["phase"] == "done"
    assert job["messages"] == [{"role": "user", "content": "hello"}]
    assert any(c["phase"] == "refund" for c in checkpoints)


def test_usable_completion_is_not_refunded(monkeypatch):
    _, refunds = setup(monkeypatch, {"choices": [{"message": {"content": "ok"}}]})
    job = state()
    asyncio.run(jobs._execute(None, job))
    assert job["status"] == "completed" and job["charge_reference"] is None
    assert not refunds


@pytest.mark.parametrize("response,fail_phase", [
    ({"choices": []}, "refund"),
    ({"choices": [{"message": {"content": "ok"}}]}, "done"),
])
def test_checkpoint_failure_does_not_overwrite_uncertain_model_phase(monkeypatch, response, fail_phase):
    _, refunds = setup(monkeypatch, response)
    original_save = jobs._save
    writes = []
    async def save(pool, job, **fields):
        writes.append(fields)
        if fields.get("phase") == fail_phase:
            # The database might have committed before acknowledgement was lost.
            raise OSError("lost acknowledgement")
        await original_save(pool, job, **fields)
    monkeypatch.setattr(jobs, "_save", save)
    job = state()
    asyncio.run(jobs._run_job(None, job))
    assert job["phase"] == "model"
    assert not refunds
    assert not any(x.get("status") == "failed" for x in writes)


@pytest.mark.parametrize("failed_checkpoint", ["refund", "done"])
def test_lost_checkpoint_ack_recovery_uses_committed_state(monkeypatch, failed_checkpoint):
    response = ({"choices": []} if failed_checkpoint == "refund" else
                {"choices": [{"message": {"content": "ok"}}]})
    _, refunds = setup(monkeypatch, response)
    original_save = jobs._save
    durable = {}
    async def save_with_lost_ack(pool, job, **fields):
        if fields.get("phase") == failed_checkpoint:
            durable.update(copy.deepcopy(job))
            durable.update(copy.deepcopy(fields))
            raise OSError("commit acknowledged was lost")
        await original_save(pool, job, **fields)
    monkeypatch.setattr(jobs, "_save", save_with_lost_ack)
    job = state()
    asyncio.run(jobs._run_job(None, job))
    assert job["phase"] == "model" and durable["phase"] == failed_checkpoint
    monkeypatch.setattr(jobs, "_save", original_save)
    if failed_checkpoint == "refund":
        asyncio.run(jobs._execute(None, durable))
        assert durable["status"] == "failed" and refunds == ["ref"]
    else:
        assert durable["status"] == "completed" and not refunds
