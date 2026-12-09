"""Real PostgreSQL/worker test; provider replies are deterministic stubs, not a real model."""
import asyncio
import json
import os
import types
import uuid

import httpx
import pytest
from fastapi import FastAPI

from app.ai import jobs
from app.auth import db
from app.auth.routes import require_auth_enabled, require_user
from app.simulation_history import service as history

URL = os.environ.get('TEST_AI_JOBS_DATABASE_URL')
pytestmark = pytest.mark.skipif(not URL, reason='isolated PostgreSQL URL not configured')


def call(name, call_id, args):
    return {'id': call_id, 'type': 'function', 'function': {'name': name, 'arguments': json.dumps(args)}}


def test_worker_fixes_unwired_five_leds_and_saves_history_without_browser(monkeypatch):
    asyncpg = pytest.importorskip('asyncpg')

    async def run():
        schema = 'test_multi_led_' + uuid.uuid4().hex
        admin = await asyncpg.connect(URL)
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = await asyncpg.create_pool(URL, min_size=1, max_size=8, server_settings={'search_path': schema})
        worker = None
        try:
            await pool.execute('CREATE TABLE users(id uuid PRIMARY KEY, blocked boolean NOT NULL DEFAULT false, credits bigint NOT NULL DEFAULT 0, powerx_daily_day date, powerx_daily_used int NOT NULL DEFAULT 0)')
            await pool.execute("CREATE TABLE credit_ledger(id bigserial PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, delta bigint NOT NULL, kind text NOT NULL, reference text NOT NULL UNIQUE, note text NOT NULL DEFAULT '', source text NOT NULL DEFAULT 'paid', created_at timestamptz NOT NULL DEFAULT now())")
            await pool.execute('CREATE TABLE app_settings(key text PRIMARY KEY,value text)')
            await pool.execute("INSERT INTO app_settings VALUES('powerx_free_daily_credits','0')")
            owner = str(uuid.uuid4())
            await pool.execute('INSERT INTO users(id,credits) VALUES($1::uuid,20)', owner)
            async def get_pool(): return pool
            monkeypatch.setattr(db, 'get_pool', get_pool)
            monkeypatch.setattr(jobs, '_pool', get_pool)
            monkeypatch.setattr(jobs, '_schema_ready', False)
            monkeypatch.setattr(jobs, '_schema_lock', asyncio.Lock())
            monkeypatch.setattr(jobs.execution_settings, '_schema_ready', False)
            monkeypatch.setattr(jobs.execution_settings, '_schema_lock', asyncio.Lock())
            monkeypatch.setattr(history, '_schema_ready', False)
            monkeypatch.setattr(history, '_schema_lock', asyncio.Lock())
            monkeypatch.setattr(jobs, 'POLL_SECONDS', .02)
            monkeypatch.setattr(jobs, 'CANCEL_POLL_SECONDS', .02)
            monkeypatch.setattr(jobs._assistant_limiter, 'check', lambda *a: None)
            monkeypatch.setattr(jobs, '_skill_text', lambda: 'Read exact pins; wire requested circuit.')
            await jobs.execution_settings.set_execution_location('server')
            service = types.SimpleNamespace(store=types.SimpleNamespace(get_settings=lambda: {}), check_routes=lambda **kwargs: [])
            monkeypatch.setattr(jobs, 'get_service', lambda: service)
            requests = []
            async def provider(service, messages, tools):
                requests.append((messages, tools))
                n = len(requests)
                if n == 1:
                    response = {'tool_calls': [call('read_component_skill', 'skill', {})]}
                elif n == 2:
                    ops = []
                    for i in range(5):
                        ops.append(call('add_component', f'led{i}', {'type': 'led', 'x': 800, 'y': 100+i*120, 'properties': {'color': 'green'}}))
                        ops.append(call('add_component', f'res{i}', {'type': 'resistor', 'x': 600, 'y': 100+i*120, 'properties': {'value': '220', 'rotation': 90}}))
                    response = {'tool_calls': ops}
                elif n == 3:
                    response = {'content': 'Done.'}  # model prematurely stops without wiring
                elif n == 4:
                    assert messages[-1]['role'] == 'user' and messages[-1]['content'].startswith(jobs._WIRING_FEEDBACK_PREFIX)
                    by_id = {m['tool_call_id']: json.loads(m['content'])['data']['id'] for m in messages
                             if m.get('role') == 'tool' and m.get('tool_call_id', '').startswith(('led', 'res'))}
                    ops = []
                    for i in range(5):
                        led, resistor = by_id[f'led{i}'], by_id[f'res{i}']
                        ops.extend([
                            call('add_wire', f'w{i}a', {'from_component_id': 'uno', 'from_pin': str(i+2), 'to_component_id': resistor, 'to_pin': '1'}),
                            call('add_wire', f'w{i}b', {'from_component_id': resistor, 'from_pin': '2', 'to_component_id': led, 'to_pin': 'A'}),
                            call('add_wire', f'w{i}c', {'from_component_id': led, 'from_pin': 'C', 'to_component_id': 'uno', 'to_pin': 'GND.1'}),
                        ])
                    response = {'tool_calls': ops}
                elif n == 5:
                    response = {'content': 'Wired five LEDs.'}
                else:
                    raise AssertionError(f'unexpected model request {n}')
                return {'choices': [{'message': response}]}
            monkeypatch.setattr(jobs, '_complete_once', provider)
            workspace = {'name': '', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
                         'boards_json': json.dumps([{'id': 'uno', 'boardKind': 'arduino-uno', 'x': 100, 'y': 200,
                                                     'activeFileGroupId': 'group-uno', 'languageMode': 'arduino'}]),
                         'components_json': '[]', 'wires_json': '[]',
                         'file_groups': [{'groupId': 'group-uno', 'files': []}],
                         'files': [], 'code': '', 'libraries_json': '[]'}
            app = FastAPI()
            app.include_router(jobs.router, prefix='/jobs')
            app.dependency_overrides[require_auth_enabled] = lambda: None
            app.dependency_overrides[require_user] = lambda: {'id': owner}
            worker = asyncio.create_task(jobs._worker_loop())
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
                response = await client.post('/jobs', json={'mode': 'act', 'request_id': str(uuid.uuid4()),
                    'messages': [{'role': 'user', 'content': 'Build and wire five LEDs.'}],
                    'context': {'project': {'components': []}}, 'workspace': workspace})
                assert response.status_code == 200, response.text
                job_id = response.json()['job_id']
            # Simulate the browser disconnecting: the worker continues independently.
            async def completed_and_exported():
                for _ in range(1000):
                    row = await pool.fetchrow('SELECT status, workspace, messages FROM powerx_ai_jobs WHERE id=$1', job_id)
                    exported = await pool.fetchval('SELECT processed_at IS NOT NULL FROM powerx_ai_history_outbox WHERE job_id=$1', job_id)
                    if row['status'] == 'completed' and exported:
                        return row
                    if row['status'] == 'failed':
                        raise AssertionError(dict(row))
                    await asyncio.sleep(.02)
                raise AssertionError('worker did not finish and export')
            row = await asyncio.wait_for(completed_and_exported(), 25)
            result_ws = json.loads(row['workspace'])
            assert len(json.loads(result_ws['components_json'])) == 10
            assert len(json.loads(result_ws['wires_json'])) == 15
            assert len(requests) == 5
            for _, tools in requests:
                names = {t['function']['name'] for t in tools or []}
                assert not names.intersection({'start_simulation', 'audit_wiring', 'read_serial'})
            items, more = await history.list_for_user(owner, 30, 0)
            assert len(items) == 1 and not more
            saved = await history.get_for_user(owner, uuid.UUID(items[0]['id']))
            assert 'not a simulation' in saved['name']
            assert len(json.loads(saved['snapshot']['wires_json'])) == 15
            assert saved['snapshot']['ai_history'][-1]['content'] == 'Wired five LEDs.'
            assert await pool.fetchval('SELECT credits FROM users WHERE id=$1::uuid', owner) == 15
        finally:
            if worker:
                worker.cancel()
                await asyncio.gather(worker, return_exceptions=True)
            await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()
    asyncio.run(run())
