"""Authorization, validation, and persistence of instance announcements."""
import asyncio
import importlib.util
import os
import uuid
from datetime import datetime, timezone

import httpx
import pytest
from fastapi import FastAPI

from app.announcements import routes
from app.auth import crypto, store


def test_http_authorization_validation_and_reads(monkeypatch):
    async def run():
        monkeypatch.setenv('AUTH_DATABASE_URL', 'postgres://configured')
        monkeypatch.setenv('JWT_SECRET', 'test-secret-for-announcements')
        monkeypatch.setattr(routes, '_schema_ready', True)
        records = []
        retracted = set()
        monkeypatch.setattr(routes, '_cache', {'until': 0.0, 'posts': [], 'generation': 0})
        async def find_by_id(user_id):
            role, blocked = {'admin': ('admin', False), 'user': ('user', False),
                             'blocked': ('admin', True), 'demoted': ('user', False)}.get(user_id, ('user', True))
            return {'id': user_id, 'role': role, 'blocked': blocked}
        async def touch(_id): pass
        monkeypatch.setattr(store, 'find_by_id', find_by_id)
        monkeypatch.setattr(store, 'touch_last_seen', touch)
        monkeypatch.setattr(store, 'public_user', lambda row: row)
        async def fetch_one(query, *args):
            if 'INSERT INTO powerx_announcement_retractions' in query:
                id_, author = args
                if id_ in retracted or not any(r['id'] == id_ for r in records): return None
                retracted.add(id_)
                return {'announcement_id': id_}
            title, body, author = args
            assert 'INSERT INTO powerx_announcements' in query
            row = {'id': len(records) + 1, 'title': title, 'body': body,
                   'author': author, 'created_at': datetime.now(timezone.utc)}
            records.append(row)
            return row
        async def fetch_all(query):
            assert 'LIMIT 20' in query
            return [r for r in reversed(records) if r['id'] not in retracted][:20]
        monkeypatch.setattr(routes.db, 'fetch_one', fetch_one)
        monkeypatch.setattr(routes.db, 'fetch_all', fetch_all)
        app = FastAPI()
        app.include_router(routes.router, prefix='/api/announcements')
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            async def post(who, title=' Notice ', body=' Hello '):
                headers = {} if who is None else {'Authorization': 'Bearer ' + crypto.sign_token(who, 'x@example.com', 'admin')}
                return await client.post('/api/announcements', headers=headers, json={'title': title, 'body': body})
            assert (await post(None)).status_code == 401
            assert (await post('user')).status_code == 403
            assert (await post('demoted')).status_code == 403  # token claims do not grant role
            assert (await post('blocked')).status_code == 401
            assert (await post('admin', '  ', 'hello')).status_code == 422
            assert (await post('admin', 'a' * 201, 'hello')).status_code == 422
            assert (await post('admin', 'hi', 'a' * 10001)).status_code == 422
            response = await post('admin')
            assert response.status_code == 201
            assert response.json()['title'] == 'Notice'
            assert response.json()['body'] == 'Hello'
            assert 'author' not in response.json()
            assert records[0]['author'] == 'admin'
            assert (await client.get('/api/announcements')).json() == [response.json()]
            async def retract(who, id_='1'):
                headers = {} if who is None else {'Authorization': 'Bearer ' + crypto.sign_token(who, 'x@example.com', 'admin')}
                return await client.delete('/api/announcements/' + id_, headers=headers)
            assert (await retract(None)).status_code == 401
            assert (await retract('user')).status_code == 403
            assert (await retract('blocked')).status_code == 401
            assert (await retract('admin')).status_code == 204
            assert (await client.get('/api/announcements')).json() == []
            assert len(records) == 1  # Retraction never deletes the original.
            assert (await retract('admin')).status_code == 404
            monkeypatch.setenv('AUTH_DATABASE_URL', 'sqlite:///local.db')
            assert (await client.get('/api/announcements')).json() == []
            assert (await post('admin')).status_code == 503
            monkeypatch.delenv('AUTH_DATABASE_URL')
            assert (await client.get('/api/announcements')).json() == []
            assert (await post('admin')).status_code == 503
    asyncio.run(run())


def test_postgres_persistence_after_reinitialization(monkeypatch):
    url = os.getenv('TEST_AI_JOBS_DATABASE_URL')
    if not url:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')
    async def run():
        connection = await asyncpg.connect(url)
        schema = 'test_announcements_' + uuid.uuid4().hex
        pool = None
        try:
            await connection.execute(f'CREATE SCHEMA "{schema}"')
            pool = await asyncpg.create_pool(url, min_size=1, max_size=2, server_settings={'search_path': schema})
            async def get_pool(): return pool
            monkeypatch.setattr(routes.db, 'get_pool', get_pool)
            monkeypatch.setattr(routes, '_schema_ready', False)
            monkeypatch.setattr(routes, '_schema_lock', asyncio.Lock())
            # Independent module state models multiple worker processes sharing PostgreSQL.
            spec = importlib.util.spec_from_file_location('announcements_other_worker', routes.__file__)
            other_worker = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(other_worker)
            await asyncio.gather(routes.ensure_schema(), other_worker.ensure_schema(),
                                 routes.ensure_schema(), other_worker.ensure_schema())
            user = str(uuid.uuid4())
            result = await routes.post_announcement(routes.AnnouncementBody(title='Persist', body='Saved'), {'id': user})
            monkeypatch.setattr(routes, '_schema_ready', False)
            monkeypatch.setattr(routes, 'postgres_configured', lambda: True)
            monkeypatch.setattr(routes, '_cache', {'until': 0.0, 'posts': [], 'generation': 0})
            assert await routes.list_announcements() == [result]
            assert await pool.fetchval('SELECT author_id FROM powerx_announcements') == uuid.UUID(user)
        finally:
            if pool: await pool.close()
            await connection.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
            await connection.close()
    asyncio.run(run())


def test_feed_cache_failure_and_configuration(monkeypatch):
    async def run():
        monkeypatch.setenv('AUTH_DATABASE_URL', 'postgresql://configured')
        monkeypatch.setattr(routes, '_schema_ready', True)
        monkeypatch.setattr(routes, '_cache', {'until': 0.0, 'posts': [], 'generation': 0})
        calls = 0
        async def fetch(_query):
            nonlocal calls
            calls += 1
            raise RuntimeError('secret database details')
        monkeypatch.setattr(routes.db, 'fetch_all', fetch)
        assert await asyncio.gather(*(routes.list_announcements() for _ in range(20))) == [[]] * 20
        assert calls == 1
        monkeypatch.setenv('AUTH_DATABASE_URL', 'sqlite:///tmp/test.db')
        routes.invalidate_cache()
        assert await routes.list_announcements() == []
        assert calls == 1
    asyncio.run(run())


def test_schema_initialization_uses_transaction_advisory_lock(monkeypatch):
    async def run():
        statements = []
        class Context:
            def __init__(self, value): self.value = value
            async def __aenter__(self): return self.value
            async def __aexit__(self, *_args): pass
        class Conn:
            def transaction(self): return Context(None)
            async def execute(self, sql): statements.append(sql)
            async def fetchval(self, sql):
                statements.append(sql)
                return True
        class Pool:
            def acquire(self): return Context(Conn())
        async def pool(): return Pool()
        monkeypatch.setattr(routes.db, 'get_pool', pool)
        monkeypatch.setattr(routes, '_schema_ready', False)
        monkeypatch.setattr(routes, '_schema_lock', asyncio.Lock())
        await asyncio.gather(*(routes.ensure_schema() for _ in range(10)))
        assert 'pg_advisory_xact_lock' in statements[0]
        assert sum('CREATE TABLE powerx_announcements' in sql for sql in statements) == 1
        assert sum('CREATE TABLE powerx_announcement_retractions' in sql for sql in statements) == 1
    asyncio.run(run())


def test_invalidated_inflight_feed_retries_and_excludes_retraction(monkeypatch):
    async def run():
        monkeypatch.setattr(routes, 'postgres_configured', lambda: True)
        monkeypatch.setattr(routes, '_schema_ready', True)
        monkeypatch.setattr(routes, '_cache', {'until': 0.0, 'posts': [], 'generation': 0})
        monkeypatch.setattr(routes, '_cache_lock', asyncio.Lock())
        started, release = asyncio.Event(), asyncio.Event()
        calls = 0
        post = {'id': 1, 'title': 'Retracted', 'body': 'old', 'created_at': datetime.now(timezone.utc)}
        async def fetch(_query):
            nonlocal calls
            calls += 1
            if calls == 1:
                started.set()
                await release.wait()
                return [post]  # snapshot taken before retraction
            return []
        async def retract(*_args):
            return {'announcement_id': 1}
        monkeypatch.setattr(routes.db, 'fetch_all', fetch)
        monkeypatch.setattr(routes.db, 'fetch_one', retract)
        pending = asyncio.create_task(routes.list_announcements())
        await started.wait()
        await routes.retract_announcement(1, {'id': 'admin'})
        release.set()
        assert await pending == []
        assert calls == 2
        assert await routes.list_announcements() == []
        assert calls == 2
    asyncio.run(run())


def test_feed_fails_closed_after_two_invalidated_reads(monkeypatch):
    async def run():
        monkeypatch.setattr(routes, 'postgres_configured', lambda: True)
        monkeypatch.setattr(routes, '_schema_ready', True)
        monkeypatch.setattr(routes, '_cache', {'until': 0.0, 'posts': [], 'generation': 0})
        monkeypatch.setattr(routes, '_cache_lock', asyncio.Lock())
        calls = 0
        async def fetch(_query):
            nonlocal calls
            calls += 1
            routes.invalidate_cache()
            return [{'id': 1, 'title': 'stale', 'body': 'old', 'created_at': datetime.now(timezone.utc)}]
        monkeypatch.setattr(routes.db, 'fetch_all', fetch)
        assert await routes.list_announcements() == []
        assert calls == 2
        assert routes._cache['until'] == 0.0
    asyncio.run(run())
