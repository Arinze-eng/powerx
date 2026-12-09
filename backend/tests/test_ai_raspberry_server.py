import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from app.ai import server_compile, snapshot_tools
from app.api.routes.compile import CompileResponse


def workspace(kind, source='print("hello")', path='script.py', mode='arduino'):
    return {'active_board_id':'b', 'boards_json':json.dumps([{'id':'b','boardKind':kind, 'languageMode':mode, 'activeFileGroupId':'g'}]),
            'files':[{'name':'wrong.py','content':'bad syntax !'}],
            'file_groups':[{'groupId':'g','files':[{'name':path,'content':source}]}]}

@pytest.mark.parametrize(('kind','fqbn'), [('raspberry-pi-pico','rp2040:rp2040:rpipico'), ('pi-pico-w','rp2040:rp2040:rpipicow')])
def test_pico_compiles_through_owner_policy(monkeypatch, kind, fqbn):
    compiler = AsyncMock(return_value=CompileResponse(success=True, stdout='ok', stderr='', binary_content='secret'))
    monkeypatch.setattr(server_compile,'compile_for_user',compiler)
    monkeypatch.setattr(server_compile, '_pico_core_ready', AsyncMock(return_value=True))
    result = asyncio.run(server_compile.compile_snapshot(workspace(kind, 'void setup() {}\nvoid loop() {}', 'sketch.ino'), '{}', 'owner'))
    assert result['ok'], result
    request, owner = compiler.await_args.args
    assert (request.board_fqbn,request.board_kind,request.initiated_by,owner) == (fqbn,kind,'agent','owner')
    assert 'binary_content' not in str(result)


def test_linux_pi_python_check_not_execution(monkeypatch, tmp_path):
    sentinel = tmp_path / 'never'
    compiler = AsyncMock()
    monkeypatch.setattr(server_compile,'compile_for_user',compiler)
    result = asyncio.run(server_compile.compile_snapshot(workspace('raspberry-pi-3',f'open({str(sentinel)!r}, "w").write("bad")'), '{}', 'owner'))
    assert result['ok'], result
    assert 'syntax' in str(result).lower() and 'not' in str(result).lower()
    assert not sentinel.exists()
    compiler.assert_not_awaited()
    invalid = asyncio.run(server_compile.compile_snapshot(workspace('raspberry-pi-3','if :\n pass'), '{}', 'owner'))
    assert not invalid['ok'] and 'syntax' in str(invalid).lower()


def test_pi3_offline_gpio_geometry():
    assert snapshot_tools._board_pin({'boardKind':'raspberry-pi-3'}, 'GPIO2') == pytest.approx((44.69,15.2))
    assert snapshot_tools._board_pin({'boardKind':'raspberry-pi-3'}, 'GPIO14') == pytest.approx((62.47,6.3))

@pytest.mark.parametrize('kind', ['raspberry-pi-zero','raspberry-pi-1','raspberry-pi-2','raspberry-pi-3','raspberry-pi-4','raspberry-pi-5'])
def test_linux_pi_board_source_and_wiring(kind):
    ws = {'boards_json':'[]', 'components_json':'[]', 'wires_json':'[]', 'files':[], 'file_groups':[]}
    board = snapshot_tools.execute_tool('add_board', json.dumps({'type':kind,'x':10,'y':20}), ws)
    assert board['ok'], board
    bid = board['data']['id']
    assert ws['files'][0]['name'] == 'script.py'
    assert json.loads(ws['boards_json'])[0]['languageMode'] == 'arduino'
    listed = snapshot_tools.execute_tool('list_boards', '{}', ws)
    assert listed['data']['boards'][0]['language'] == 'arduino'
    result = asyncio.run(server_compile.compile_snapshot(ws, '{}', 'owner'))
    assert result['ok'] and result['data']['files_checked'] == ['script.py']
    assert snapshot_tools.execute_tool('write_file', json.dumps({'path':'script.py','content':'print(1)'}), ws)['ok']
    led = snapshot_tools.execute_tool('add_component', json.dumps({'type':'led','x':400,'y':200}), ws)
    assert led['ok'], led
    wire = snapshot_tools.execute_tool('add_wire', json.dumps({'from_component_id':bid,'from_pin':'GPIO2','to_component_id':led['data']['id'],'to_pin':'A'}), ws)
    assert wire['ok'], wire
    saved = json.loads(ws['wires_json'])[0]['start']
    local = snapshot_tools._board_pin({'boardKind':kind}, 'GPIO2')
    assert (saved['x'], saved['y']) == pytest.approx((10+local[0], 20+local[1]))
    assert snapshot_tools._board_pin({'boardKind':kind}, 'P3') is None



def test_linux_pi_saved_snapshot_uses_active_group_and_real_language():
    from app.ai.jobs import _current_context
    # buildSavePayload saves raw board languageMode; the UI's Linux Pi uses
    # "arduino" as its metadata default while the file group is Python.
    ws = workspace('raspberry-pi-3', 'print("active")', 'script.py', 'arduino')
    ws.update({'components_json': '[]', 'wires_json': '[]'})
    context = _current_context({}, ws)
    assert context['project']['boards'][0]['language'] == 'arduino'
    assert context['project']['files'] == [{'path': 'script.py', 'content': 'print("active")'}]
    result = asyncio.run(server_compile.compile_snapshot(ws, '{}', 'owner'))
    assert result['ok'] and result['data']['files_checked'] == ['script.py']


def test_pi_header_rotation_and_shared_pad_selection():
    board = {'boardKind':'raspberry-pi-3', 'rotation':90, 'scale':2}
    assert snapshot_tools._board_pin(board, 'GPIO2') == pytest.approx((334.6, -128.12))
    assert snapshot_tools._board_pin({'boardKind':'raspberry-pi-3'}, 'GND') == pytest.approx((53.58, 6.3))


def test_python_multiple_files_and_rejection_bounds(monkeypatch):
    compiler = AsyncMock()
    monkeypatch.setattr(server_compile, 'compile_for_user', compiler)
    ws = workspace('raspberry-pi-3', 'import missing_module')
    ws['file_groups'][0]['files'].append({'name':'lib.py', 'content':'def broken(: pass'})
    result = asyncio.run(server_compile.compile_snapshot(ws, '{}', 'owner'))
    assert not result['ok'] and result['data']['errors'][0]['file'] == 'lib.py'
    for bad in [workspace('raspberry-pi-3', 'x'*256001),
                workspace('raspberry-pi-3', 'print(1)', '../bad.py'),
                workspace('raspberry-pi-3', 'print(1)', 'main.txt'),
                workspace('raspberry-pi-pico', 'print(1)', 'main.py', 'micropython'),
                workspace('raspberry-pi-pico', 'print(1)', 'main.py'),
                workspace('raspberry-pi-pico', 'int main(){}', 'main.cpp'),
                workspace('esp32', '', 'sketch.ino')]:
        assert not asyncio.run(server_compile.compile_snapshot(bad, '{}', 'owner'))['ok']
    compiler.assert_not_awaited()
    good = asyncio.run(server_compile.compile_snapshot(workspace('raspberry-pi-3', 'import missing_module'), '{}', 'owner'))
    assert good['ok'] and 'not verified' in good['data']['check']


def test_server_advertises_no_simulation_and_clear_compile_scope():
    from app.ai.server_tools import server_tools_for_mode
    tools = server_tools_for_mode('act', True)
    byname = {t['function']['name']:t['function'] for t in tools}
    assert 'start_simulation' not in byname and 'stop_simulation' not in byname
    desc = byname['compile']['description'].lower()
    assert 'syntax' in desc and 'no execution' in desc and 'micropython' in desc


def test_pico_missing_core_fails_closed_without_install_or_compile(monkeypatch):
    compiler = AsyncMock()
    monkeypatch.setattr(server_compile, 'compile_for_user', compiler)
    monkeypatch.setattr(server_compile, '_pico_core_ready', AsyncMock(return_value=False))
    result = asyncio.run(server_compile.compile_snapshot(workspace('raspberry-pi-pico', 'void setup(){}', 'sketch.ino'), '{}', 'owner'))
    assert not result['ok'] and 'already-installed' in result['error']
    compiler.assert_not_awaited()


def _fake_cli(tmp_path, body):
    cli = tmp_path / 'arduino-cli'
    cli.write_text('#!/usr/bin/env python3\n' + body)
    cli.chmod(0o755)
    return str(cli)


def test_core_preflight_requires_exact_installed_core(monkeypatch, tmp_path):
    from types import SimpleNamespace
    cli = SimpleNamespace(cli_path=_fake_cli(tmp_path, "print('ID Installed Latest Name\\nrp2040:rp2040x 1.0 1.0 fake')\n"),
                          _installed_cores='rp2040:rp2040')
    monkeypatch.setattr(server_compile, 'arduino_cli', cli)
    assert not asyncio.run(server_compile._pico_core_ready())
    cli.cli_path = _fake_cli(tmp_path, "print('ID Installed Latest Name\\nrp2040:rp2040 3.0 3.0 Raspberry Pi Pico')\n")
    assert asyncio.run(server_compile._pico_core_ready())
    cli.cli_path = _fake_cli(tmp_path, "print('rp2040:rp2040 3.0 3.0 Raspberry Pi Pico'); raise SystemExit(1)\n")
    assert not asyncio.run(server_compile._pico_core_ready())


def test_core_preflight_times_out_and_reaps_each_child(monkeypatch, tmp_path):
    from types import SimpleNamespace
    monkeypatch.setattr(server_compile, 'arduino_cli', SimpleNamespace(cli_path=_fake_cli(tmp_path, 'import time; time.sleep(30)\n')))
    monkeypatch.setattr(server_compile, '_CORE_PREFLIGHT_TIMEOUT', .1)
    original = asyncio.create_subprocess_exec
    children = []
    async def spawn(*args, **kwargs):
        proc = await original(*args, **kwargs)
        children.append(proc)
        return proc
    monkeypatch.setattr(server_compile.asyncio, 'create_subprocess_exec', spawn)
    async def exercise():
        for _ in range(3):
            assert not await server_compile._pico_core_ready()
            assert children[-1].returncode is not None
        assert len(children) == 3
    asyncio.run(exercise())


def test_core_preflight_cancellation_reaps_child(monkeypatch, tmp_path):
    from types import SimpleNamespace
    monkeypatch.setattr(server_compile, 'arduino_cli', SimpleNamespace(cli_path=_fake_cli(tmp_path, 'import time; time.sleep(30)\n')))
    original = asyncio.create_subprocess_exec
    started = asyncio.Event()
    children = []
    async def spawn(*args, **kwargs):
        proc = await original(*args, **kwargs)
        children.append(proc)
        started.set()
        return proc
    monkeypatch.setattr(server_compile.asyncio, 'create_subprocess_exec', spawn)
    async def exercise():
        task = asyncio.create_task(server_compile._pico_core_ready())
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert children[0].returncode is not None
    asyncio.run(exercise())


def test_core_preflight_rejects_oversized_output(monkeypatch, tmp_path):
    from types import SimpleNamespace
    monkeypatch.setattr(server_compile, 'arduino_cli', SimpleNamespace(cli_path=_fake_cli(tmp_path, "print('rp2040:rp2040 ' + 'x' * 100000); import time; time.sleep(30)\n")))
    monkeypatch.setattr(server_compile, '_CORE_LIST_MAX_BYTES', 1024)
    assert not asyncio.run(server_compile._pico_core_ready())


def test_cancellation_reaps_python_checker(monkeypatch):
    monkeypatch.setattr(server_compile, '_PYTHON_CHECK', 'import time; time.sleep(30)')
    original = asyncio.create_subprocess_exec
    started = []
    async def spawn(*args, **kwargs):
        proc = await original(*args, **kwargs)
        started.append(proc)
        return proc
    monkeypatch.setattr(server_compile.asyncio, 'create_subprocess_exec', spawn)
    async def exercise():
        task = asyncio.create_task(server_compile.compile_snapshot(workspace('raspberry-pi-3'), '{}', 'owner'))
        while not started:
            await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert started[0].returncode is not None
    asyncio.run(exercise())
