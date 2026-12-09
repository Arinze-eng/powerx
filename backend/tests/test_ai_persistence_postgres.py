"""Isolation, owner erasure and lazy initialization against disposable PostgreSQL."""
import asyncio
import os
import uuid

import pytest

from app.ai import execution_settings, jobs

URL = os.getenv('TEST_AI_JOBS_DATABASE_URL')


def test_owner_cascade_is_scoped_and_legacy_tables_are_not_modified(monkeypatch):
    if not URL:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')

    async def run():
        admin = await asyncpg.connect(URL)
        name = 'test_ai_cascade_' + uuid.uuid4().hex
        legacy = name + '_legacy'
        pool = old = None
        try:
            await admin.execute(f'CREATE SCHEMA "{name}"')
            await admin.execute(f'CREATE SCHEMA "{legacy}"')
            pool = await asyncpg.create_pool(URL, server_settings={'search_path': name})
            await pool.execute('CREATE TABLE users(id uuid PRIMARY KEY)')
            await pool.execute('CREATE TABLE unrelated(id uuid PRIMARY KEY, payload text)')
            owner, survivor = str(uuid.uuid4()), str(uuid.uuid4())
            await pool.execute('INSERT INTO users VALUES($1::uuid),($2::uuid)', owner, survivor)
            await pool.execute("INSERT INTO unrelated VALUES($1::uuid, 'keep')", owner)
            async def get_pool(): return pool
            monkeypatch.setattr(jobs, '_pool', get_pool)
            monkeypatch.setattr(jobs, '_schema_ready', False)
            monkeypatch.setattr(jobs, '_schema_lock', asyncio.Lock())
            await asyncio.gather(*(jobs.ensure_schema() for _ in range(5)))
            for who in (owner, survivor):
                await pool.execute('''INSERT INTO powerx_ai_jobs
                    (id, owner_id, status, phase, mode, context, workspace, messages)
                    VALUES ($1,$2::uuid,'queued','ready','act','{}','{}','[]')''', who, who)
                await pool.execute('INSERT INTO powerx_ai_design_locks VALUES($1::uuid,true)', who)
            await pool.execute('DELETE FROM users WHERE id=$1::uuid', owner)
            assert [str(r['owner_id']) for r in await pool.fetch('SELECT owner_id FROM powerx_ai_jobs')] == [survivor]
            assert [str(r['owner_id']) for r in await pool.fetch('SELECT owner_id FROM powerx_ai_design_locks')] == [survivor]
            assert await pool.fetchval('SELECT payload FROM unrelated WHERE id=$1::uuid', owner) == 'keep'
            # Recreating an account with the same ID cannot resurrect its previous data.
            await pool.execute('INSERT INTO users VALUES($1::uuid)', owner)
            assert await pool.fetchval('SELECT count(*) FROM powerx_ai_jobs WHERE owner_id=$1::uuid', owner) == 0
            assert await pool.fetchval('SELECT count(*) FROM powerx_ai_design_locks WHERE owner_id=$1::uuid', owner) == 0

            old = await asyncpg.create_pool(URL, server_settings={'search_path': legacy})
            await old.execute('CREATE TABLE users(id uuid PRIMARY KEY)')
            await old.execute('CREATE TABLE powerx_ai_jobs(id text PRIMARY KEY, owner_id uuid NOT NULL, sentinel text)')
            await old.execute("INSERT INTO powerx_ai_jobs VALUES('old',$1::uuid,'untouched')", owner)
            async def old_pool(): return old
            monkeypatch.setattr(jobs, '_pool', old_pool)
            monkeypatch.setattr(jobs, '_schema_ready', False)
            with pytest.raises(RuntimeError, match='manual migration'):
                await jobs.ensure_schema()
            assert await old.fetchval("SELECT sentinel FROM powerx_ai_jobs WHERE id='old'") == 'untouched'
            assert await old.fetchval("SELECT to_regclass('powerx_ai_design_locks')") is None
            assert await old.fetchval("SELECT count(*) FROM pg_constraint WHERE conrelid='powerx_ai_jobs'::regclass AND contype='f'") == 0
        finally:
            if pool: await pool.close()
            if old: await old.close()
            await admin.execute(f'DROP SCHEMA IF EXISTS "{name}" CASCADE')
            await admin.execute(f'DROP SCHEMA IF EXISTS "{legacy}" CASCADE')
            await admin.close()
    asyncio.run(run())


def test_setting_init_caches_after_commit_not_caller_rollback(monkeypatch):
    if not URL:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')

    async def run():
        admin = await asyncpg.connect(URL)
        name = 'test_ai_settings_init_' + uuid.uuid4().hex
        pool = None
        try:
            await admin.execute(f'CREATE SCHEMA "{name}"')
            pool = await asyncpg.create_pool(URL, min_size=1, max_size=5, server_settings={'search_path': name})
            async def get_pool(): return pool
            monkeypatch.setattr(execution_settings.db, 'get_pool', get_pool)
            monkeypatch.setattr(execution_settings, '_schema_ready', False)
            monkeypatch.setattr(execution_settings, '_schema_lock', asyncio.Lock())
            original = execution_settings._create_schema
            attempts = []
            async def counted(conn):
                attempts.append(1)
                await original(conn)
            monkeypatch.setattr(execution_settings, '_create_schema', counted)
            # Init inside an external transaction must not poison the process cache.
            async with pool.acquire() as conn:
                tx = conn.transaction()
                await tx.start()
                assert await execution_settings.get_execution_location(conn) == 'browser'
                await tx.rollback()
            assert not execution_settings._schema_ready
            assert await pool.fetchval("SELECT to_regclass('powerx_ai_execution_location_v1')") is None
            assert await asyncio.gather(*(execution_settings.get_execution_location() for _ in range(5))) == ['browser'] * 5
            await execution_settings.set_execution_location('server')
            for _ in range(3):
                assert await execution_settings.get_execution_location() == 'server'
            assert len(attempts) == 2  # rolled back caller DDL plus one committed init
        finally:
            if pool: await pool.close()
            await admin.execute(f'DROP SCHEMA IF EXISTS "{name}" CASCADE')
            await admin.close()
    asyncio.run(run())


def test_preprovisioned_tables_allow_runtime_without_schema_create(monkeypatch):
    from app.simulation_history import service as history
    if not URL:
        pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
    asyncpg = pytest.importorskip('asyncpg')

    async def run():
        conn = await asyncpg.connect(URL)
        name = 'test_ai_priv_' + uuid.uuid4().hex
        role = name + '_role'
        created_role = False
        try:
            try:
                await conn.execute(f'CREATE ROLE "{role}"')
                created_role = True
            except asyncpg.InsufficientPrivilegeError:
                pytest.skip('database role cannot create a disposable test role')
            await conn.execute(f'CREATE SCHEMA "{name}"')
            await conn.execute(f'SET search_path TO "{name}"')
            await conn.execute('CREATE TABLE users(id uuid PRIMARY KEY)')
            class Acquire:
                async def __aenter__(self): return conn
                async def __aexit__(self, *args): pass
            class Pool:
                def acquire(self): return Acquire()
            async def get_pool(): return Pool()
            monkeypatch.setattr(jobs, '_pool', get_pool)
            monkeypatch.setattr(execution_settings.db, 'get_pool', get_pool)
            monkeypatch.setattr(jobs, '_schema_ready', False)
            monkeypatch.setattr(jobs, '_schema_lock', asyncio.Lock())
            monkeypatch.setattr(execution_settings, '_schema_ready', False)
            monkeypatch.setattr(execution_settings, '_schema_lock', asyncio.Lock())
            monkeypatch.setattr(history, '_schema_ready', False)
            monkeypatch.setattr(history, '_schema_lock', asyncio.Lock())
            await jobs.ensure_schema()
            await execution_settings.ensure_schema()
            await history.ensure_schema()
            await conn.execute(f'GRANT USAGE ON SCHEMA "{name}" TO "{role}"')
            await conn.execute(f'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "{name}" TO "{role}"')
            await conn.execute(f'SET ROLE "{role}"')
            monkeypatch.setattr(jobs, '_schema_ready', False)
            monkeypatch.setattr(execution_settings, '_schema_ready', False)
            monkeypatch.setattr(history, '_schema_ready', False)
            assert not await conn.fetchval('SELECT has_schema_privilege(current_user, current_schema(), \'CREATE\')')
            await jobs.ensure_schema()
            await execution_settings.ensure_schema()
            await history.ensure_schema()
            await execution_settings.set_execution_location('server')
            assert await execution_settings.get_execution_location() == 'server'
        finally:
            await conn.execute('RESET ROLE')
            await conn.execute(f'DROP SCHEMA IF EXISTS "{name}" CASCADE')
            if created_role:
                await conn.execute(f'DROP ROLE "{role}"')
            await conn.close()
    asyncio.run(run())
