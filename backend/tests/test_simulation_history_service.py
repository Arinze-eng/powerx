import asyncio
import uuid

import pytest

from app.auth import db
from app.simulation_history import service
from app.simulation_history.service import MAX_SNAPSHOT_BYTES, encode_snapshot


def test_snapshot_serializes_json_without_changing_content():
    source = {"name": "Blink", "files": [{"name": "main.ino", "content": "void setup() {}"}]}

    encoded = encode_snapshot(source)

    assert '"name":"Blink"' in encoded
    assert '"content":"void setup() {}"' in encoded


def test_oversize_snapshot_is_rejected():
    with pytest.raises(ValueError, match="5 MB limit"):
        encode_snapshot({"large": "x" * (MAX_SNAPSHOT_BYTES + 1)})


def test_delete_for_user_deletes_only_the_matching_owner(monkeypatch):
    class FakeConnection:
        async def execute(self, query, entry_id, user_id):
            self.args = (query, entry_id, user_id)
            return "DELETE 1"

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_):
            return False

    class FakePool:
        def __init__(self):
            self.connection = FakeConnection()

        def acquire(self):
            return self.connection

    pool = FakePool()
    monkeypatch.setattr(service, "ensure_schema", lambda: asyncio.sleep(0))
    monkeypatch.setattr(db, "get_pool", lambda: asyncio.sleep(0, result=pool))
    entry_id = uuid.uuid4()

    assert asyncio.run(service.delete_for_user("user-1", entry_id)) is True
    query, deleted_id, deleted_user = pool.connection.args
    assert "WHERE id = $1::uuid AND user_id = $2::uuid" in query
    assert deleted_id == entry_id
    assert deleted_user == "user-1"
