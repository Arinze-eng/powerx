import pytest

from app.simulation_history.service import MAX_SNAPSHOT_BYTES, encode_snapshot


def test_snapshot_serializes_json_without_changing_content():
    source = {"name": "Blink", "files": [{"name": "main.ino", "content": "void setup() {}"}]}

    encoded = encode_snapshot(source)

    assert '"name":"Blink"' in encoded
    assert '"content":"void setup() {}"' in encoded


def test_oversize_snapshot_is_rejected():
    with pytest.raises(ValueError, match="5 MB limit"):
        encode_snapshot({"large": "x" * (MAX_SNAPSHOT_BYTES + 1)})
