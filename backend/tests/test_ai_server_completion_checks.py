import asyncio
import copy
import json
from types import SimpleNamespace

from app.ai import jobs


def run_job(monkeypatch, *, mode='act', locked=False, wired=False, fail_second_charge=False, fail_second_request=False):
    components = [{'id': 'led-new', 'metadataId': 'led', 'properties': {}, 'x': 30, 'y': 40}]
    wires = [] if not wired else [
        {'start': {'componentId': 'led-new', 'pinName': 'A'}, 'end': {'componentId': 'uno', 'pinName': '13'}},
        {'start': {'componentId': 'led-new', 'pinName': 'C'}, 'end': {'componentId': 'uno', 'pinName': 'GND.1'}}]
    state = {'id': 'job', 'lease_token': 'lease', 'owner_id': 'owner', 'status': 'running',
             'phase': 'ready', 'mode': mode, 'context': {'project': {'components': []}},
             'workspace': {'components_json': json.dumps(components), 'wires_json': json.dumps(wires)},
             'messages': [{'role': 'user', 'content': 'make a circuit'}], 'events': [],
             'error': None, 'turns': 0, 'tool_index': 0, 'charge_reference': None,
             'cancel_requested': False, 'design_locked': locked}
    calls = []
    async def check(*args, **kwargs): pass
    async def save(pool, state, **fields): state.update(copy.deepcopy(fields))
    async def charge(pool, state):
        if fail_second_charge and calls:
            raise ValueError('Not enough credits')
        state.update(phase='charged', charge_reference='charge')
    async def refund(pool, owner, reference): pass
    async def complete(pool, state, service, messages, tools):
        calls.append((copy.deepcopy(messages), copy.deepcopy(tools)))
        if fail_second_request and len(calls) == 2:
            raise RuntimeError('model unavailable')
        return {'choices': [{'message': {'content': 'Done'}}]}
    monkeypatch.setattr(jobs, '_check_job_access', check)
    monkeypatch.setattr(jobs, '_save', save)
    monkeypatch.setattr(jobs, '_charge_for_job', charge)
    monkeypatch.setattr(jobs, '_refund_for_job', refund)
    monkeypatch.setattr(jobs, '_complete_cancellable', complete)
    monkeypatch.setattr(jobs, 'get_service', lambda: SimpleNamespace(
        store=SimpleNamespace(get_settings=lambda: {}), check_routes=lambda **kw: []))
    asyncio.run(jobs._execute(None, state))
    return state, calls


def test_unwired_part_gets_two_retries_and_an_honest_final_warning(monkeypatch):
    state, calls = run_job(monkeypatch)
    assert state['status'] == 'completed'
    assert len(calls) == 3
    assert sum(m.get('content', '').startswith(jobs._WIRING_FEEDBACK_PREFIX)
               for m in state['messages'] if m['role'] == 'user') == 2
    assert 'led-new (led): A, C' in state['messages'][-1]['content']
    assert state['events'][-1]['type'] == 'wiring_incomplete'


def test_fully_wired_and_suggestion_jobs_do_not_repeat(monkeypatch):
    wired, calls = run_job(monkeypatch, wired=True)
    assert len(calls) == 1 and wired['messages'][-1]['content'] == 'Done'
    suggest, calls = run_job(monkeypatch, mode='suggest')
    assert len(calls) == 1 and suggest['messages'][-1]['content'] == 'Done'
    assert calls[0][1] is None


def test_unavailable_correction_preserves_the_paid_answer(monkeypatch):
    state, calls = run_job(monkeypatch, fail_second_charge=True)
    assert len(calls) == 1 and state['status'] == 'completed'
    assert state['messages'][-1]['content'].startswith('Done')
    assert 'Wiring notice:' in state['messages'][-1]['content']
    assert state['events'][-1]['type'] == 'wiring_incomplete'


def test_failed_correction_is_refunded_and_preserves_the_paid_answer(monkeypatch):
    state, calls = run_job(monkeypatch, fail_second_request=True)
    assert len(calls) == 2 and state['status'] == 'completed'
    assert state['messages'][-1]['content'].startswith('Done')
    assert 'Wiring notice:' in state['messages'][-1]['content']


def test_locked_design_warns_without_attempting_edits(monkeypatch):
    state, calls = run_job(monkeypatch, locked=True)
    assert len(calls) == 1
    assert 'Wiring notice:' in state['messages'][-1]['content']
