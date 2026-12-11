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


def test_external_esp32_keeps_board_and_library_options(monkeypatch):
    from app.ai.worker_role import dedicated_worker
    compiler = AsyncMock(return_value=CompileResponse(success=True, stdout='build log', stderr='', binary_content='hidden'))
    monkeypatch.setattr(server_compile, 'compile_for_user', compiler)
    ws = snapshot('esp32-s3')
    board = json.loads(ws['boards_json'])[0]
    board.update(languageMode='espidf', boardOptions={'flashSize': '8MB', 'flagInjection': '-bad'})
    ws['boards_json'] = json.dumps([board])
    scope = dedicated_worker.set(True)
    try:
        result = asyncio.run(server_compile.compile_snapshot(ws, '{}', 'owner'))
    finally:
        dedicated_worker.reset(scope)
    assert result == {'ok': True, 'data': {'board': 'esp32-s3', 'stdout': 'build log'}}
    request, owner = compiler.await_args.args
    assert owner == 'owner' and request.board_fqbn == 'esp32:esp32:esp32s3'
    assert request.board_options == {'flashSize': '8MB'}
    assert request.libraries == ['Wire'] and request.language == 'espidf'
    # The compile service, not the caller, resolves the durable ESP32 mode.
    assert request.compile_backend == 'server'
    assert not request.for_hardware


def test_simulation_uses_current_build_only(monkeypatch):
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_ESP32_UART', '1')
    from app.ai import server_simulation
    from app.ai.worker_role import dedicated_worker
    compiler = AsyncMock(side_effect=[
        CompileResponse(success=True, stdout='', stderr='', binary_content='image', binary_type='bin'),
        CompileResponse(success=True, stdout='', stderr='', binary_content='wrong', binary_type='uf2'),
        JSONResponse(status_code=402, content={'success': False}),
    ])
    simulator = AsyncMock(return_value={'ok': True, 'data': {'uart_output': 'ready'}})
    monkeypatch.setattr(server_compile, 'compile_for_user', compiler)
    monkeypatch.setattr(server_simulation, 'simulate_firmware', simulator)

    async def run():
        abort = asyncio.Event()
        ws = snapshot('esp32', content='current')
        assert not (await server_compile.simulate_snapshot(ws, '{}', 'owner', abort))['ok']
        compiler.assert_not_awaited()
        marker = dedicated_worker.set(True)
        try:
            assert not (await server_compile.simulate_snapshot(snapshot('esp32-s3'), '{}', 'owner', abort))['ok']
            assert not (await server_compile.simulate_snapshot(ws, '{"seconds": 120}', 'owner', abort))['ok']
            compiler.assert_not_awaited()
            assert (await server_compile.simulate_snapshot(ws, '{"seconds": 3}', 'owner', abort))['ok']
            simulator.assert_awaited_once_with('esp32', 'image', 3)
            assert compiler.await_args.args[0].files[0].content == 'current'
            assert 'merged' in (await server_compile.simulate_snapshot(ws, '{}', 'owner', abort))['error']
            assert 'active ESP32' in (await server_compile.simulate_snapshot(ws, '{}', 'owner', abort))['error']
            assert simulator.await_count == 1
        finally:
            dedicated_worker.reset(marker)
    asyncio.run(run())


def test_library_tools_use_declared_board_and_only_compact_index(monkeypatch):
    from app.ai.worker_role import dedicated_worker
    from app.services import library_index
    monkeypatch.setattr(library_index, 'load_compact', lambda: [
        {'name': 'Test LED', 'sentence': 'Library description', 'latest': {'version': '2.0'}},
    ])
    assert server_compile.list_snapshot_libraries(snapshot(), '{}')['data']['declared'] == ['Wire']
    assert not server_compile.search_snapshot_libraries('{"query":"Test"}')['ok']
    marker = dedicated_worker.set(True)
    try:
        result = server_compile.search_snapshot_libraries('{"query":"Test"}')
        assert result['ok'] and result['data']['matches'][0]['latest_version'] == '2.0'
        assert not server_compile.search_snapshot_libraries('{"query":true}')['ok']
        monkeypatch.setattr(library_index, 'load_compact', lambda: None)
        assert not server_compile.search_snapshot_libraries('{"query":"Test"}')['ok']
    finally:
        dedicated_worker.reset(marker)


def test_dedicated_worker_does_not_bootstrap_the_arduino_cli(monkeypatch):
    from unittest.mock import Mock
    from app.ai.worker_role import dedicated_worker
    from app.services.arduino_cli import ArduinoCLIService
    configure = Mock()
    bootstrap = Mock()
    monkeypatch.setattr(ArduinoCLIService, '_ensure_board_urls', configure)
    monkeypatch.setattr(ArduinoCLIService, '_ensure_core_installed', bootstrap)
    role = dedicated_worker.set(True)
    try:
        compiler = ArduinoCLIService()
        assert compiler.cli_path == 'arduino-cli'
    finally:
        dedicated_worker.reset(role)
    configure.assert_not_called()
    bootstrap.assert_not_called()


def test_invalid_worker_mode_does_not_silently_run_local_tools(monkeypatch):
    from app.ai.worker_role import external_tools_enabled
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'externl')
    with pytest.raises(RuntimeError, match='POWERX_AI_BOARD_TOOLS'):
        external_tools_enabled()
