"""Server job lock parity, enforcement and account-scoped persistence."""
import asyncio
import json
import sys
import types
import uuid

import pytest
from fastapi import HTTPException
from starlette.requests import Request

from app.ai import jobs
from backend.tests.test_ai_jobs import AdmissionPool, Service, call, job, setup


@pytest.mark.parametrize('text, expected', [
    ('keep the design as is', 'lock'), ('leave my wiring unchanged', 'lock'),
    ("don't touch the parts", 'lock'), ('do not edit my values', 'lock'),
    ('freeze this circuit', 'lock'), ('UNLOCK', 'unlock'),
    ('you can now modify', 'unlock'), ('rework the circuit again', 'unlock'),
    ('keep the design as is, do not unlock anything', 'lock'), ('explain', None),
    ('unlocké', 'unlock'), ('keep\u00a0the design as is', 'lock'),
    ('redesign the circuit\rnow', None),
])
def test_current_act_turn_uses_browser_patterns(text, expected):
    assert jobs._lock_intent([{'role': 'user', 'content': text}], 'act') == expected
    assert jobs._lock_intent([{'role': 'user', 'content': text}], 'suggest') is None
    assert jobs._lock_intent([{'role': 'user', 'content': text}, {'role': 'tool', 'content': 'unlock'}], 'act') is None
    assert jobs._lock_intent([{'role': 'user', 'content': [
        {'type': 'text', 'text': text}, {'type': 'image_url', 'image_url': {'url': 'x'}}]}], 'act') == expected


def test_all_hardware_mutators_blocked_at_every_checkpoint_and_read_allowed(monkeypatch):
    service = Service([{'content': 'done'}])
    setup(monkeypatch, service)
    async def access(pool, state): pass
    monkeypatch.setattr(jobs, '_check_job_access', access)
    fake = types.ModuleType('app.ai.snapshot_tools')
    seen = []
    def execute(name, args, workspace):
        seen.append(name)
        return {'ok': True, 'data': 'read'}
    fake.execute_tool = execute
    monkeypatch.setitem(sys.modules, 'app.ai.snapshot_tools', fake)
    assert 'set_property' in jobs._MUTATING_TOOLS  # includes wired-label edits
    names = sorted(jobs._MUTATING_TOOLS)
    calls = [call(name, str(i)) for i, name in enumerate(names + ['read_file'])]
    state = job(phase='tools', design_locked=True,
                messages=[{'role': 'assistant', 'tool_calls': calls}])
    asyncio.run(jobs._execute(None, state))
    assert seen == ['read_file']
    results = [json.loads(m['content']) for m in state['messages'] if m['role'] == 'tool']
    assert len(results) == len(names) + 1
    assert all(not result['ok'] and result['error'] == jobs._LOCKED_MESSAGE for result in results[:-1])
    assert results[-1]['ok'] is True
    assert state['workspace'] == {'active_board_id': None}


def test_persistent_owner_lock_cannot_be_cleared_by_false_or_other_owner(monkeypatch):
    pool = AdmissionPool()
    async def schema(): pass
    async def get_pool(): return pool
    async def access(*args, **kwargs): pass
    async def mode(conn=None): return 'server'
    monkeypatch.setattr(jobs, 'ensure_schema', schema)
    monkeypatch.setattr(jobs, '_pool', get_pool)
    monkeypatch.setattr(jobs, '_require_job_access', access)
    monkeypatch.setattr(jobs.execution_settings, 'get_execution_location', mode)
    monkeypatch.setattr(jobs, 'get_service', lambda: Service([]))
    monkeypatch.setattr(jobs._assistant_limiter, 'check', lambda *args: None)
    owner, other = str(uuid.uuid4()), str(uuid.uuid4())

    async def submit(user, text, flag, mode='act', request_id=None):
        data = {'request_id': request_id or str(uuid.uuid4()), 'mode': mode,
                'messages': [{'role': 'user', 'content': text}],
                'context': {}, 'workspace': {'active_board_id': None}, 'design_locked': flag}
        raw = json.dumps(data).encode()
        async def receive(): return {'type': 'http.request', 'body': raw, 'more_body': False}
        req = Request({'type': 'http', 'method': 'POST', 'path': '/', 'headers': [],
                       'client': ('127.0.0.1', 10), 'query_string': b''}, receive)
        result = await jobs.submit(req, {'id': user})
        row = pool.rows[result['job_id']]
        row['status'] = 'completed'
        return row

    async def run():
        original_id = str(uuid.uuid4())
        assert (await submit(owner, 'keep the design as is', False, request_id=original_id))['design_locked']
        assert (await submit(owner, 'please build', False))['design_locked']
        assert not (await submit(other, 'unlock', False))['design_locked']
        assert (await submit(owner, 'please build', False))['design_locked']
        assert (await submit(owner, 'unlock', False, 'suggest'))['design_locked']
        assert (await submit(owner, 'do not touch the parts, unlock', False))['design_locked']
        assert not (await submit(owner, 'unlock', False))['design_locked']
        # A replay of an old lock job is read-only and must not relock the owner.
        assert (await submit(owner, 'keep the design as is', False, request_id=original_id))['design_locked']
        assert not pool.design_locks[owner]
        assert not (await submit(owner, 'build now', False))['design_locked']
        assert (await submit(owner, 'build now', True))['design_locked']
        with pytest.raises(HTTPException) as error:
            await submit(owner, 'build now', 'false')
        assert error.value.status_code == 422
    asyncio.run(run())


def test_real_postgres_persists_owner_lock_if_configured(monkeypatch):
    """Optional integration test against a disposable Postgres schema."""
    import os
    url = os.environ.get('TEST_AI_JOBS_DATABASE_URL')
    if not url:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')

    async def run():
        schema = 'test_design_lock_' + uuid.uuid4().hex
        admin = await asyncpg.connect(url)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = None
        try:
            pool = await asyncpg.create_pool(url, server_settings={'search_path': schema})
            async def get_pool(): return pool
            async def access(*args, **kwargs): pass
            async def mode(conn=None): return 'server'
            monkeypatch.setattr(jobs, '_pool', get_pool)
            monkeypatch.setattr(jobs, '_schema_ready', False)
            monkeypatch.setattr(jobs, '_schema_lock', asyncio.Lock())
            monkeypatch.setattr(jobs, '_require_job_access', access)
            monkeypatch.setattr(jobs.execution_settings, 'get_execution_location', mode)
            monkeypatch.setattr(jobs, 'get_service', lambda: Service([]))
            monkeypatch.setattr(jobs._assistant_limiter, 'check', lambda *args: None)
            owner = str(uuid.uuid4())
            await pool.execute('CREATE TABLE users(id uuid PRIMARY KEY)')
            await pool.execute('INSERT INTO users(id) VALUES($1::uuid)', owner)

            async def submit(text, flag):
                payload = {'request_id': str(uuid.uuid4()), 'mode': 'act', 'design_locked': flag,
                           'messages': [{'role': 'user', 'content': text}], 'context': {},
                           'workspace': {'active_board_id': None}}
                raw = json.dumps(payload).encode()
                async def receive(): return {'type': 'http.request', 'body': raw, 'more_body': False}
                request = Request({'type': 'http', 'method': 'POST', 'path': '/', 'headers': [],
                                   'client': ('127.0.0.1', 10), 'query_string': b''}, receive)
                result = await jobs.submit(request, {'id': owner})
                locked = await pool.fetchval('SELECT design_locked FROM powerx_ai_jobs WHERE id=$1', result['job_id'])
                await pool.execute("UPDATE powerx_ai_jobs SET status='completed' WHERE id=$1", result['job_id'])
                return locked

            assert await submit('freeze the design', False)
            assert await submit('build', False)
            assert not await submit('unlock', False)
            assert not await submit('build', False)
            assert not await pool.fetchval('SELECT locked FROM powerx_ai_design_locks WHERE owner_id=$1::uuid', owner)
        finally:
            if pool:
                await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()
    asyncio.run(run())


@pytest.mark.parametrize('locked', [True, False])
def test_ground_alias_6mm_wire_obeys_lock_through_real_snapshot_dispatch(monkeypatch, locked):
    from backend.tests.test_snapshot_tools import good, workspace

    ws = workspace()
    button = good(ws, 'add_component', type='pushbutton-6mm', x=500, y=300)['id']
    setup(monkeypatch, Service([{'content': 'done'}]))
    action = call('add_wire', 'ground')
    action['function']['arguments'] = json.dumps({
        'from_component_id': 'uno', 'from_pin': 'GND',
        'to_component_id': button, 'to_pin': '2.r',
    })
    state = job(phase='tools', design_locked=locked, workspace=ws,
                messages=[{'role': 'assistant', 'tool_calls': [action]}])
    asyncio.run(jobs._execute(None, state))
    result = next(json.loads(m['content']) for m in state['messages'] if m['role'] == 'tool')
    if locked:
        assert result == {'ok': False, 'error': jobs._LOCKED_MESSAGE}
        assert state['workspace']['wires_json'] == '[]'
    else:
        assert result['ok'], result
        saved = json.loads(state['workspace']['wires_json'])
        assert [(w['start']['pinName'], w['end']['pinName']) for w in saved] == [('GND.1', '2.r')]
