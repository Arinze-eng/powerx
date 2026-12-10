"""Unit tests for the /compile/start dedup key (_job_key).

Identical content + board + options should map to the same job_id (a duplicate
click while one build is in flight reuses the existing job). Any meaningful
change — different sketch, different board, different partition scheme,
different SPIFFS file content — must change the key so a fresh build runs.
"""
from __future__ import annotations

import asyncio

import pytest

from app.api.routes import compile as compile_routes
from app.api.routes.compile import CompileRequest, _job_key


def _files() -> list[dict[str, str]]:
    return [{'name': 'sketch.ino', 'content': 'void setup(){} void loop(){}'}]


@pytest.fixture(autouse=True)
def configured_jwt_secret(monkeypatch):
    monkeypatch.setenv("JWT_SECRET", "test-only-configured-secret")


def test_same_inputs_same_key() -> None:
    key1 = _job_key(_files(), 'esp32:esp32:esp32')
    key2 = _job_key(_files(), 'esp32:esp32:esp32')
    assert key1 == key2


def test_different_sketch_changes_key() -> None:
    other_files = [{'name': 'sketch.ino', 'content': '// different'}]
    a = _job_key(_files(), 'esp32:esp32:esp32')
    b = _job_key(other_files, 'esp32:esp32:esp32')
    assert a != b


def test_different_board_changes_key() -> None:
    a = _job_key(_files(), 'esp32:esp32:esp32')
    b = _job_key(_files(), 'esp32:esp32:esp32s3')
    assert a != b


def test_board_options_change_changes_key() -> None:
    a = _job_key(_files(), 'esp32:esp32:esp32',
                 board_options={'partitionScheme': 'huge_app'})
    b = _job_key(_files(), 'esp32:esp32:esp32',
                 board_options={'partitionScheme': 'min_spiffs'})
    assert a != b


def test_board_options_order_does_not_matter() -> None:
    # The hash sorts keys so option-order doesn't perturb dedup.
    a = _job_key(_files(), 'esp32:esp32:esp32',
                 board_options={'partitionScheme': 'huge_app', 'cpuFreqMHz': 240})
    b = _job_key(_files(), 'esp32:esp32:esp32',
                 board_options={'cpuFreqMHz': 240, 'partitionScheme': 'huge_app'})
    assert a == b


def test_spiffs_files_change_changes_key() -> None:
    a = _job_key(_files(), 'esp32:esp32:esp32',
                 spiffs_files=[{'name': 'a.txt', 'content_b64': 'aGVsbG8='}])
    b = _job_key(_files(), 'esp32:esp32:esp32',
                 spiffs_files=[{'name': 'a.txt', 'content_b64': 'd29ybGQ='}])
    assert a != b


def test_spiffs_files_order_does_not_matter() -> None:
    files1 = [
        {'name': 'a.txt', 'content_b64': 'YQ=='},
        {'name': 'b.txt', 'content_b64': 'Yg=='},
    ]
    files2 = [
        {'name': 'b.txt', 'content_b64': 'Yg=='},
        {'name': 'a.txt', 'content_b64': 'YQ=='},
    ]
    assert _job_key(_files(), 'esp32:esp32:esp32', spiffs_files=files1) == \
           _job_key(_files(), 'esp32:esp32:esp32', spiffs_files=files2)


def test_no_options_no_spiffs_legacy_key() -> None:
    # Backwards-compat: calling without the new kwargs yields the same key
    # as explicit None — pre-feature clients keep working.
    a = _job_key(_files(), 'esp32:esp32:esp32')
    b = _job_key(_files(), 'esp32:esp32:esp32', board_options=None, spiffs_files=None)
    assert a == b


def test_free_boards_bypass_esp32_entitlement_gate(monkeypatch):
    async def fail_if_called(*_args, **_kwargs):
        raise AssertionError("free board should not query ESP32 entitlement")

    monkeypatch.setattr(compile_routes.billing_service, "has_entitlement", fail_if_called)

    async def scenario():
        for fqbn in ("arduino:avr:uno", "rp2040:rp2040:rpipico"):
            assert await compile_routes._esp32_compile_refusal(
                CompileRequest(code="void setup(){}", board_fqbn=fqbn), None
            ) is None

    asyncio.run(scenario())


def test_esp32_requires_access_and_accepts_entitled_user(monkeypatch):
    async def no_access(_user_id):
        return False

    async def has_access(_user_id):
        return True

    request = CompileRequest(code="void setup(){}", board_fqbn="esp32:esp32:esp32")
    monkeypatch.setattr(compile_routes.billing_service, "has_entitlement", no_access)
    refusal = asyncio.run(compile_routes._esp32_compile_refusal(request, "user-1"))
    assert refusal is not None
    assert refusal.status_code == 402
    assert refusal.body and b"monthly" in refusal.body

    monkeypatch.setattr(compile_routes.billing_service, "has_entitlement", has_access)
    assert asyncio.run(compile_routes._esp32_compile_refusal(request, "user-1")) is None
