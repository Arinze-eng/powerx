import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from fastapi.responses import JSONResponse

from app.ai import server_compile
from app.api.routes.compile import CompileResponse


def snapshot(kind="arduino-uno", path="sketch.ino", content="edited"):
    return {
        "active_board_id": "board",
        "boards_json": json.dumps([{
            "id": "board", "boardKind": kind, "activeFileGroupId": "active",
            "languageMode": "arduino", "libraries": ["Wire"],
        }]),
        "files": [{"name": "wrong.ino", "content": "old"}],
        "file_groups": [{"groupId": "active", "files": [{"name": path, "content": content}]}],
    }


def test_compiles_current_board_files_without_storing_firmware(monkeypatch):
    compile = AsyncMock(return_value=CompileResponse(success=True, stdout="x" * 5_000,
                                                     stderr="", hex_content="firmware"))
    monkeypatch.setattr(server_compile, "compile_for_user", compile)
    ws = snapshot("arduino-nano")
    before = json.dumps(ws)
    result = asyncio.run(server_compile.compile_snapshot(ws, "{}", "owner"))
    assert result == {"ok": True, "data": {"board": "arduino-nano", "stdout": "x" * 4_000}}
    request, user_id = compile.await_args.args
    assert user_id == "owner"
    assert request.board_fqbn == "arduino:avr:nano:cpu=atmega328"
    assert request.files[0].model_dump() == {"name": "sketch.ino", "content": "edited"}
    assert request.libraries == ["Wire"]
    assert json.dumps(ws) == before


@pytest.mark.parametrize(("kind", "path", "content", "args"), [
    ("esp32", "sketch.ino", "edit", "{}"),
    ("arduino-uno", "../sketch.ino", "edit", "{}"),
    ("arduino-uno", "/absolute.ino", "edit", "{}"),
    ("arduino-uno", "sketch.ino", "x" * 256_001, "{}"),
    ("arduino-uno", "sketch.ino", "edit", '{"fqbn":"esp32:esp32:esp32"}'),
])
def test_unsupported_requests_never_reach_compiler(monkeypatch, kind, path, content, args):
    compile = AsyncMock()
    monkeypatch.setattr(server_compile, "compile_for_user", compile)
    result = asyncio.run(server_compile.compile_snapshot(snapshot(kind, path, content), args, "owner"))
    assert not result["ok"] and result["error"]
    compile.assert_not_awaited()


def test_compile_failure_and_policy_refusal_are_not_success(monkeypatch):
    compile = AsyncMock(side_effect=[
        CompileResponse(success=False, stdout="", stderr="syntax error"),
        JSONResponse(status_code=403, content={"success": False, "error": "Denied"}),
    ])
    monkeypatch.setattr(server_compile, "compile_for_user", compile)
    first = asyncio.run(server_compile.compile_snapshot(snapshot(), "{}", "owner"))
    assert not first["ok"] and first["data"]["stderr"] == "syntax error"
    second = asyncio.run(server_compile.compile_snapshot(snapshot(), "{}", "owner"))
    assert not second["ok"] and "refused" in second["error"]


def test_attiny_build_matches_editor_source_filter_and_manifest(monkeypatch):
    compile = AsyncMock(return_value=CompileResponse(success=True, stdout='', stderr=''))
    monkeypatch.setattr(server_compile, 'compile_for_user', compile)
    ws = snapshot('attiny85')
    boards = json.loads(ws['boards_json'])
    boards[0]['libraries'] = []
    ws['boards_json'] = json.dumps(boards)
    ws['libraries'] = ['OtherBoardLibrary']
    ws['components_json'] = json.dumps([
        {'metadataId': 'custom-chip', 'properties': {'programFile': ' chip.c '}},
        {'metadataId': 'led', 'properties': {'programFile': 'helper.c'}},
    ])
    ws['file_groups'][0]['files'].extend({'name': n, 'content': 'source'} for n in (
        'chip.c', 'helper.c', 'chip.S', 'chip.ASM', 'firmware.hex', 'rom.BIN', 'header.h',
    ))
    result = asyncio.run(server_compile.compile_snapshot(ws, '{}', 'owner'))
    assert result['ok']
    request, owner = compile.await_args.args
    assert owner == 'owner'
    assert request.board_fqbn == 'ATTinyCore:avr:attinyx5:chip=85,clock=16pll'
    assert request.initiated_by == 'agent'
    assert request.libraries == []
    assert [f.name for f in request.files] == ['sketch.ino', 'helper.c', 'header.h']


def test_compile_returns_editor_error_category(monkeypatch):
    compile = AsyncMock(return_value=CompileResponse(success=False, stdout='', stderr='error',
                                                     error_kind='missing_library'))
    monkeypatch.setattr(server_compile, 'compile_for_user', compile)
    result = asyncio.run(server_compile.compile_snapshot(snapshot(), '{}', 'owner'))
    assert not result['ok']
    assert result['data']['error_kind'] == 'missing_library'
