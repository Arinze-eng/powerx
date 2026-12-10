"""The new bulk override table is initialized safely across worker processes."""
import asyncio
import importlib.util

import pytest

from app.billing import service


class FakeDatabase:
    def __init__(self, exists=False, fail_create=False):
        self.exists = exists
        self.fail_create = fail_create
        self.lock = asyncio.Lock()
        self.waiter_arrived = asyncio.Event()
        self.events = []

    def acquire(self):
        return FakeConnection(self)


class FakeConnection:
    def __init__(self, database):
        self.db = database
        self.in_transaction = False
        self.has_lock = False
        self.pending_create = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        pass

    def transaction(self):
        conn = self

        class Transaction:
            async def __aenter__(self):
                assert not conn.in_transaction
                conn.in_transaction = True
                conn.db.events.append('begin')

            async def __aexit__(self, exc_type, _exc, _tb):
                if exc_type is None and conn.pending_create:
                    conn.db.exists = True
                conn.db.events.append('rollback' if exc_type else 'commit')
                if conn.has_lock:
                    conn.db.lock.release()
                conn.in_transaction = False

        return Transaction()

    async def execute(self, sql, *_args):
        if 'pg_advisory_xact_lock' in sql:
            assert sql == "SELECT pg_advisory_xact_lock(hashtext('powerx_esp32_bulk_overrides_schema_v1'))"
            assert self.in_transaction
            if self.db.lock.locked():
                self.db.waiter_arrived.set()
            await self.db.lock.acquire()
            self.has_lock = True
            self.db.events.append('lock')
        elif 'CREATE TABLE powerx_esp32_bulk_overrides' in sql:
            assert self.in_transaction and self.has_lock
            assert not self.db.exists
            self.db.events.append('create')
            if self.db.fail_create:
                self.db.fail_create = False
                raise RuntimeError('create failed')
            self.pending_create = True
            # Force a second worker to attempt the lock before this one commits.
            if not self.db.waiter_arrived.is_set():
                await self.db.waiter_arrived.wait()
        else:
            # This narrow transaction must not encompass existing migrations.
            assert not self.in_transaction

    async def fetchval(self, sql):
        assert sql == "SELECT to_regclass('powerx_esp32_bulk_overrides') IS NULL"
        assert self.in_transaction and self.has_lock
        self.db.events.append('check')
        return not self.db.exists


def other_worker():
    spec = importlib.util.spec_from_file_location('billing_other_worker', service.__file__)
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    return worker


@pytest.mark.parametrize('already_exists', [False, True])
def test_workers_serialize_table_check_and_creation(monkeypatch, already_exists):
    async def run():
        database = FakeDatabase(exists=already_exists)
        async def get_pool():
            return database
        monkeypatch.setattr(service.db, 'get_pool', get_pool)
        monkeypatch.setattr(service, '_schema_ready', False)
        monkeypatch.setattr(service, '_schema_lock', asyncio.Lock())
        worker = other_worker()
        await asyncio.wait_for(asyncio.gather(service.ensure_schema(), worker.ensure_schema()), timeout=2)
        assert database.exists
        assert service._schema_ready and worker._schema_ready
        assert database.events.count('create') == (0 if already_exists else 1)
        assert database.events.count('lock') == database.events.count('check') == 2
        if not already_exists:
            assert database.events.index('create') < database.events.index('commit')
            assert database.events.index('commit') < len(database.events) - 1 - database.events[::-1].index('check')
        assert database.events.count('commit') == 2

    asyncio.run(run())


def test_failed_create_rolls_back_and_does_not_cache_ready(monkeypatch):
    async def run():
        database = FakeDatabase(fail_create=True)
        # No other worker is required to exercise a retry.
        database.waiter_arrived.set()
        async def get_pool():
            return database
        monkeypatch.setattr(service.db, 'get_pool', get_pool)
        monkeypatch.setattr(service, '_schema_ready', False)
        monkeypatch.setattr(service, '_schema_lock', asyncio.Lock())
        with pytest.raises(RuntimeError, match='create failed'):
            await service.ensure_schema()
        assert not service._schema_ready
        assert not database.exists
        assert 'rollback' in database.events
        assert not database.lock.locked()
        await service.ensure_schema()
        assert service._schema_ready and database.exists
        assert database.events.count('create') == 2
        assert database.events[-1] == 'commit'

    asyncio.run(run())
