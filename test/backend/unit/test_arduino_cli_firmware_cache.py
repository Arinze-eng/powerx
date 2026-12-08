"""The compiled-firmware cache in app.services.arduino_cli.

A compile is the burst half of the ESP32 cost, and on a teaching site most
builds repeat the same few sketches. `compile()` therefore looks up its inputs
before shelling out to arduino-cli, and stores a successful result after.

These tests pin the two properties that make that safe:

  * identical inputs skip the compiler entirely (the whole point), and
  * anything that changes the emitted bytes misses the cache, so a hit can
    never serve firmware built from different source or a different toolchain.

The second property is the dangerous one: a stale hit boots the wrong program.
"""

import asyncio
import subprocess
from pathlib import Path

import pytest

from app.services.arduino_cli import ArduinoCLIService, _fw_cache_key

BIN = bytes([0xE9, 0x02, 0x3F, 0xFF]) + b"\x00" * 40
# The ESP32 lane merges bootloader + partitions + app into one flash image, so a
# fake build must produce all three or compile() reports "binary not found".
ESP_OUTPUTS = {
    "sketch.ino.bin": BIN,
    "sketch.ino.bootloader.bin": bytes([0xE9, 0x06, 0x02, 0x20]) + b"\x00" * 60,
    "sketch.ino.partitions.bin": b"\xAA\x50\x01" + b"\x00" * 60,
}
SKETCH = [{"name": "sketch.ino", "content": "void setup() {}\nvoid loop() {}\n"}]
FQBN = "esp32:esp32:esp32"


@pytest.fixture
def isolated_cache(tmp_path, monkeypatch):
    """Each test gets its own cache directory and its own service object."""
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.delenv("VELXIO_FW_CACHE_MB", raising=False)
    return tmp_path / "fw-cache"


def _fake_run(outputs):
    """Stand in for arduino-cli, writing the build artifacts it would emit.

    compile() also shells out for `board details`, which carries no output dir;
    those calls are answered with empty JSON and left to fall back.
    """
    def run(cmd, *a, **kw):
        cmd = [str(c) for c in cmd]
        if "--output-dir" not in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout="{}", stderr="")
        out_dir = Path(cmd[cmd.index("--output-dir") + 1])
        out_dir.mkdir(parents=True, exist_ok=True)
        for name, data in outputs.items():
            (out_dir / name).write_bytes(data)
        return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")

    return run


def _service(monkeypatch):
    svc = ArduinoCLIService.__new__(ArduinoCLIService)   # skip core auto-install
    svc.cli_path = "arduino-cli"
    svc._installed_cores = ""
    svc._fw_cache_gen = 0
    monkeypatch.setattr(svc, "_ensure_board_urls", lambda: None, raising=True)
    return svc


def _compile(monkeypatch, isolated_cache, outputs=None, files=None, fqbn=FQBN, **kw):
    svc = _service(monkeypatch)
    monkeypatch.setattr(subprocess, "run", _fake_run(outputs if outputs is not None
                                                     else ESP_OUTPUTS))
    return svc, asyncio.run(svc.compile(files or SKETCH, fqbn, **kw))


def test_second_identical_build_skips_the_compiler(monkeypatch, isolated_cache):
    calls = []
    svc = _service(monkeypatch)

    def counting_run(cmd, *a, **kw):
        cmd = [str(c) for c in cmd]
        if "--output-dir" not in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout="{}", stderr="")
        calls.append(cmd)
        d = Path(cmd[cmd.index("--output-dir") + 1])
        d.mkdir(parents=True, exist_ok=True)
        for name, data in ESP_OUTPUTS.items():
            (d / name).write_bytes(data)
        return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")

    monkeypatch.setattr(subprocess, "run", counting_run)
    first = asyncio.run(svc.compile(SKETCH, FQBN))
    second = asyncio.run(svc.compile(SKETCH, FQBN))

    assert first["success"] and second["success"]
    assert len(calls) == 1, "identical inputs must not invoke arduino-cli twice"
    assert second.get("cached") is True
    assert second["binary_content"] == first["binary_content"]


def test_changed_source_recompiles(monkeypatch, isolated_cache):
    _, first = _compile(monkeypatch, isolated_cache)
    svc = _service(monkeypatch)
    monkeypatch.setattr(subprocess, "run", _fake_run(ESP_OUTPUTS))
    changed = [{"name": "sketch.ino", "content": "void setup() { pinMode(2, OUTPUT); }\n"}]
    second = asyncio.run(svc.compile(changed, FQBN))
    assert not second.get("cached"), "different source must miss the cache"


def test_different_board_recompiles(monkeypatch, isolated_cache):
    _compile(monkeypatch, isolated_cache)
    _, other = _compile(monkeypatch, isolated_cache, fqbn="arduino:avr:uno")
    assert not other.get("cached")


def test_core_install_invalidates_previous_builds(monkeypatch, isolated_cache):
    """A new toolchain produces different bytes from the same source."""
    _compile(monkeypatch, isolated_cache)
    svc = _service(monkeypatch)
    svc._fw_cache_gen = 1                      # what ensure_core_for_board does
    monkeypatch.setattr(subprocess, "run", _fake_run(ESP_OUTPUTS))
    out = asyncio.run(svc.compile(SKETCH, FQBN))
    assert not out.get("cached")


def test_failed_build_is_never_stored(monkeypatch, isolated_cache):
    """No artifact => nothing cached, so the next attempt really runs again."""
    svc = _service(monkeypatch)
    monkeypatch.setattr(subprocess, "run", _fake_run({}))   # no .bin produced
    bad = asyncio.run(svc.compile(SKETCH, FQBN))
    assert bad["success"] is False
    assert not list(isolated_cache.glob("*.json"))


def test_cache_disabled_by_zero_budget(monkeypatch, isolated_cache, tmp_path):
    monkeypatch.setenv("VELXIO_FW_CACHE_MB", "0")
    calls = []

    svc = _service(monkeypatch)

    def counting_run(cmd, *a, **kw):
        cmd = [str(c) for c in cmd]
        if "--output-dir" not in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout="{}", stderr="")
        calls.append(cmd)
        d = Path(cmd[cmd.index("--output-dir") + 1])
        d.mkdir(parents=True, exist_ok=True)
        for name, data in ESP_OUTPUTS.items():
            (d / name).write_bytes(data)
        return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")

    monkeypatch.setattr(subprocess, "run", counting_run)
    asyncio.run(svc.compile(SKETCH, FQBN))
    asyncio.run(svc.compile(SKETCH, FQBN))
    assert len(calls) == 2, "with the cache off every build must compile"


def test_corrupt_entry_misses_instead_of_booting_wrong_firmware(monkeypatch, isolated_cache):
    """A half-written cache file must never boot a wrong image.

    The point of the test is the miss and a clean rebuild, not the exact bytes:
    the ESP32 lane returns a merged flash image, so it is not the raw app .bin.
    """
    _, first = _compile(monkeypatch, isolated_cache)
    good = first["binary_content"]
    key = next(p.stem for p in isolated_cache.glob("*.bin"))
    (isolated_cache / f"{key}.bin").write_bytes(b"truncated")
    (isolated_cache / f"{key}.json").write_text('{"succe')

    svc = _service(monkeypatch)
    monkeypatch.setattr(subprocess, "run", _fake_run(ESP_OUTPUTS))
    again = asyncio.run(svc.compile(SKETCH, FQBN))

    assert again["success"] is True
    assert not again.get("cached"), "a torn write must be treated as a miss"
    assert again["binary_content"] == good, "rebuild reproduces the same image"


def test_key_covers_every_byte_changing_input():
    base = _fw_cache_key(SKETCH, FQBN, None, None, "owner1", False, "5.5.4", 0)
    variants = [
        _fw_cache_key(SKETCH, FQBN, None, None, "owner1", False, "5.5.5", 0),  # core ver
        _fw_cache_key(SKETCH, FQBN, None, None, "owner2", False, "5.5.4", 0),  # owner
        _fw_cache_key(SKETCH, FQBN, None, None, "owner1", True, "5.5.4", 0),   # hardware
        _fw_cache_key(SKETCH, FQBN, {"FlashSize": "8M"}, None, "owner1", False, "5.5.4", 0),
        _fw_cache_key(SKETCH, FQBN, None, {"WiFi"}, "owner1", False, "5.5.4", 0),
        _fw_cache_key(SKETCH, FQBN, None, None, "owner1", False, "5.5.4", 1),  # generation
    ]
    assert all(v != base for v in variants), "each input must change the key"
    # ... and stable for identical inputs
    assert _fw_cache_key(SKETCH, FQBN, None, None, "owner1", False, "5.5.4", 0) == base
