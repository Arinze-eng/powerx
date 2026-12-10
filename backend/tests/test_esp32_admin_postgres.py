"""Optional real-Postgres tests. Set ESP32_TEST_DATABASE_URL to a disposable DB.

A unique schema is created and dropped; the test role needs CREATE on the DB.
"""
import asyncio
import os
import uuid

import pytest

from app.billing import service


@pytest.mark.skipif(not os.getenv("ESP32_TEST_DATABASE_URL"), reason="no ESP32_TEST_DATABASE_URL")
@pytest.mark.parametrize("bulk_first", [True, False])
def test_postgres_admin_lock_serializes_competing_transactions(monkeypatch, bulk_first):
    import asyncpg

    async def run():
        admin = await asyncpg.connect(os.environ["ESP32_TEST_DATABASE_URL"])
        schema = "esp32_test_" + uuid.uuid4().hex
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        pool = None
        release = None
        first = second = None
        try:
            pool = await asyncpg.create_pool(os.environ["ESP32_TEST_DATABASE_URL"], min_size=3, max_size=3,
                                             server_settings={"search_path": schema})
            async with pool.acquire() as c:
                await c.execute('''
                  CREATE TABLE users (id UUID PRIMARY KEY);
                  CREATE TABLE powerx_entitlements (
                    user_id UUID REFERENCES users(id), entitlement TEXT, source TEXT,
                    payment_transaction_id TEXT, granted_by UUID, active BOOLEAN,
                    expires_at TIMESTAMPTZ, note TEXT, updated_at TIMESTAMPTZ DEFAULT now(),
                    UNIQUE(user_id, entitlement));
                  CREATE TABLE powerx_esp32_bulk_overrides (
                    user_id UUID PRIMARY KEY REFERENCES users(id), allowed BOOLEAN NOT NULL,
                    expires_at TIMESTAMPTZ, actor_id UUID, updated_at TIMESTAMPTZ DEFAULT now());
                  CREATE TABLE powerx_entitlement_audit (
                    user_id UUID REFERENCES users(id), entitlement TEXT, action TEXT, source TEXT,
                    actor_id UUID, payment_transaction_id TEXT, note TEXT);
                ''')
                user, admin_id = uuid.uuid4(), uuid.uuid4()
                await c.execute('INSERT INTO users(id) VALUES($1),($2)', user, admin_id)

            entered, attempted, acquired, release = (asyncio.Event() for _ in range(4))
            class Wrapped:
                def __init__(self, c, first): self.c, self.first = c, first
                def transaction(self): return self.c.transaction()
                def __getattr__(self, name): return getattr(self.c, name)
                async def execute(self, sql, *args):
                    if 'pg_advisory_xact_lock' in sql:
                        if not self.first: attempted.set()
                        result = await self.c.execute(sql, *args)
                        if self.first:
                            entered.set()
                            await release.wait()
                        else: acquired.set()
                        return result
                    return await self.c.execute(sql, *args)
            class Acquire:
                def __init__(self, first): self.first = first
                async def __aenter__(self):
                    self.c = await pool.acquire()
                    return Wrapped(self.c, self.first)
                async def __aexit__(self, *args): await pool.release(self.c)
            class TestPool:
                def __init__(self): self.n = 0
                def acquire(self):
                    self.n += 1
                    return Acquire(self.n == 1)
            test_pool = TestPool()
            async def get_pool(): return test_pool
            async def ensure(): pass
            monkeypatch.setattr(service.db, 'get_pool', get_pool)
            monkeypatch.setattr(service, 'ensure_schema', ensure)
            bulk = lambda: service.set_all_esp32_access(False, str(admin_id))
            individual = lambda: service.grant_esp32_access(str(user), str(admin_id))
            first = asyncio.create_task(bulk() if bulk_first else individual())
            await asyncio.wait_for(entered.wait(), 5)
            second = asyncio.create_task(individual() if bulk_first else bulk())
            await asyncio.wait_for(attempted.wait(), 5)
            async with pool.acquire() as check:
                # The first transaction owns the lock even on an independent connection.
                assert not await check.fetchval('SELECT pg_try_advisory_lock(1886947377, 1163087922)')
            assert not acquired.is_set()
            release.set()
            await asyncio.wait_for(asyncio.gather(first, second), 5)
            assert acquired.is_set()
            async with pool.acquire() as check:
                override = await check.fetchval('SELECT allowed FROM powerx_esp32_bulk_overrides WHERE user_id=$1', user)
                assert override is None if bulk_first else override is False
                assert await check.fetchval('SELECT active FROM powerx_entitlements WHERE user_id=$1 AND entitlement=$2', user, service.ESP32_ENTITLEMENT)
                assert await check.fetchval('SELECT count(*) FROM powerx_entitlement_audit') == (4 if bulk_first else 3)
        finally:
            if release: release.set()
            pending = [task for task in (first, second) if task is not None and not task.done()]
            for task in pending: task.cancel()
            if pending: await asyncio.gather(*pending, return_exceptions=True)
            if pool: await pool.close()
            await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
            await admin.close()
    asyncio.run(run())
