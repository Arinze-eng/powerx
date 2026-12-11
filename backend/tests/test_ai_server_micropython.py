"""Offline MicroPython cache and board-scoped delta tests (no network)."""
import asyncio
import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from app.ai import jobs, server_compile, server_micropython as mpy
from app.ai.worker_role import dedicated_worker


def snapshot(kind='raspberry-pi-pico'):
    return {'active_board_id': 'pico', 'boards_json': json.dumps([
        {'id': 'pico', 'boardKind': kind, 'languageMode': 'micropython', 'activeFileGroupId': 'g'},
        {'id': 'other', 'boardKind': 'pi-pico-w', 'languageMode': 'micropython', 'activeFileGroupId': 'h'}]),
        'file_groups': [{'groupId': 'g', 'files': [{'name': 'main.py', 'content': 'print(1)\n'}]},
                        {'groupId': 'h', 'files': [{'name': 'main.py', 'content': 'other\n'}]}],
        'files': [{'name': 'main.py', 'content': 'print(1)\n'}], 'code': 'print(1)\n'}


@pytest.fixture
def cache(tmp_path, monkeypatch):
    root = tmp_path / 'cache'; root.mkdir()
    cat = tmp_path / 'catalogue.json'
    def blob(source):
        raw = source.encode(); digest = hashlib.sha256(raw).hexdigest()
        (root / digest).write_bytes(raw)
        return digest
    entries = [
        {'name': 'sensor', 'summary': 'sensor driver', 'dependencies': ['helper'], 'files': [
            {'path': 'sensor.py', 'sha256': blob('from helper import double\ndef read():\n    return double(21)\n')}]},
        {'name': 'helper', 'files': [{'path': 'helper.py', 'sha256': blob('def double(x):\n    return 2*x\n')}]}]
    def save(): cat.write_text(json.dumps({'schema': 1, 'packages': entries}))
    save()
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_MPY_CATALOGUE', str(cat))
    monkeypatch.setenv('POWERX_AI_MPY_CACHE_DIR', str(root))
    monkeypatch.delenv('POWERX_AI_ARDUINO_LIBRARY_CATALOGUE', raising=False)
    token = dedicated_worker.set(True)
    try: yield root, entries, save
    finally: dedicated_worker.reset(token)


def test_real_files_import_and_idempotent_board_scope(cache, tmp_path):
    ws = snapshot(); old = copy.deepcopy(ws)
    search = server_compile.search_snapshot_libraries('{"query":"sensor"}', ws)
    assert search['ok'] and search['data']['matches'][0]['name'] == 'sensor'
    result = server_compile.install_snapshot_library(ws, '{"name":"sensor"}', 'owner')
    assert result['ok'], result
    assert ws == old
    applied = mpy.apply(ws, '{"name":"sensor"}', result)
    assert applied['ok'] and applied['data']['changed']
    assert ws['file_groups'][1] == old['file_groups'][1]
    assert ws['files'] == ws['file_groups'][0]['files']
    assert ws['code'] == old['code']
    assert not mpy.apply(ws, '{"name":"sensor"}', result)['data']['changed']
    listed = server_compile.list_snapshot_libraries(ws, '{}')
    assert set(listed['data']['python_files']) == {'main.py', 'helper.py', 'sensor.py'}
    # Materialize exactly the resulting board file group and import the real
    # dependency chain in an isolated interpreter. This checks source semantics,
    # not MicroPython port/hardware compatibility.
    for f in ws['file_groups'][0]['files']:
        dest = tmp_path / f['name']; dest.parent.mkdir(parents=True, exist_ok=True); dest.write_text(f['content'])
    proc = subprocess.run([sys.executable, '-I', '-c',
        'import sys; sys.path.insert(0, sys.argv[1]); import sensor; assert sensor.read() == 42', str(tmp_path)],
        capture_output=True, text=True, timeout=5)
    assert proc.returncode == 0, proc.stderr


@pytest.mark.skipif(not os.environ.get('TEST_MICROPYTHON_BIN'), reason='set TEST_MICROPYTHON_BIN to a locally installed MicroPython unix interpreter')
def test_real_micropython_import(cache, tmp_path):
    ws = snapshot(); plan = mpy.plan(ws, '{"name":"sensor"}', 'owner'); assert plan['ok'], plan
    assert mpy.apply(ws, '{"name":"sensor"}', plan)['ok']
    for f in ws['file_groups'][0]['files']:
        (tmp_path / f['name']).write_text(f['content'])
    run = subprocess.run([os.environ['TEST_MICROPYTHON_BIN'], '-c', 'import sensor; assert sensor.read() == 42'],
                         cwd=tmp_path, capture_output=True, text=True, timeout=5)
    assert run.returncode == 0, run.stderr


@pytest.mark.parametrize('badpath', ['/abs.py', '../evil.py', 'x/../evil.py', 'x\\evil.py', 'x//a.py', 'x/.', 'main\x00.py'])
def test_reject_paths_without_changes(cache, badpath):
    root, entries, save = cache
    entries[0]['files'][0]['path'] = badpath; save()
    ws = snapshot(); before = copy.deepcopy(ws)
    assert not mpy.plan(ws, '{"name":"sensor"}', 'owner')['ok']
    assert ws == before


def test_dependencies_conflicts_corrupt_symlinks_and_limits(cache):
    root, entries, save = cache
    ws = snapshot(); before = copy.deepcopy(ws)
    # Existing user code is never overwritten, including on dependency failure.
    ws['file_groups'][0]['files'].append({'name': 'helper.py', 'content': 'user code'})
    assert not mpy.plan(ws, '{"name":"sensor"}', 'owner')['ok']
    ws = before
    entries[1]['dependencies'] = ['sensor']; save()
    assert 'Cyclic' in mpy.plan(ws, '{"name":"sensor"}', 'owner')['error']
    entries[1]['dependencies'] = ['missing']; save()
    assert not mpy.plan(ws, '{"name":"sensor"}', 'owner')['ok']
    entries[1]['dependencies'] = []; save()
    blob = root / entries[0]['files'][0]['sha256']
    blob.write_text('tampered')
    assert not mpy.plan(ws, '{"name":"sensor"}', 'owner')['ok']
    blob.unlink(); blob.symlink_to(root / entries[1]['files'][0]['sha256'])
    assert not mpy.plan(ws, '{"name":"sensor"}', 'owner')['ok']
    blob.unlink(); blob.write_bytes(b'x' * 16001)
    assert not mpy.plan(ws, '{"name":"sensor"}', 'owner')['ok']
    assert ws == before


def test_reject_shared_group_stale_board_bad_args_and_unprovisioned(cache, monkeypatch):
    ws = snapshot(); plan = mpy.plan(ws, '{"name":"sensor"}', 'owner'); assert plan['ok']
    stale = copy.deepcopy(ws); stale['active_board_id'] = 'other'; before = copy.deepcopy(stale)
    assert not mpy.apply(stale, '{"name":"sensor"}', plan)['ok'] and stale == before
    boards = json.loads(ws['boards_json']); boards[1]['activeFileGroupId'] = 'g'; ws['boards_json'] = json.dumps(boards)
    assert not mpy.plan(ws, '{"name":"sensor"}', 'owner')['ok']
    for args in ['{"name":"sensor","version":"1.0.0"}', '{"name":"../sensor"}', '{"name":"sensor","url":"x"}']:
        assert not mpy.plan(snapshot(), args, 'owner')['ok']
    monkeypatch.delenv('POWERX_AI_MPY_CATALOGUE')
    assert not mpy.plan(snapshot(), '{"name":"sensor"}', 'owner')['ok']


def test_fenced_commit_permits_hardware_lock_but_preserves_cancel_lease_index():
    class Pool:
        async def fetchrow(self, query, *args):
            assert 'lease_token=$2' in query and 'lease_until>clock_timestamp()' in query
            assert "phase='tool_running'" in query and 'tool_index=' in query
            assert 'NOT cancel_requested' in query and 'NOT design_locked' not in query
            return {'cancel_requested': False, 'status': 'running'}
    job = {'id': 'job', 'lease_token': 'lease', 'tool_index': 3, 'design_locked': True}
    asyncio.run(jobs._save(Pool(), job, library_commit=True, workspace={'files': []}, phase='tools', tool_index=4))
    assert job['tool_index'] == 4


@pytest.mark.parametrize('kind', ['raspberry-pi-pico', 'esp32'])
def test_full_job_applies_private_delta_and_cancellation_discards(cache, monkeypatch, kind):
    from backend.tests.test_ai_jobs import Service, job, setup
    from app.ai import board_queue

    if kind == 'esp32':
        allow_esp32(cache)

    async def access(*args): pass
    def make_state():
        call = {'id': 'install', 'type': 'function', 'function': {'name': 'install_library', 'arguments': '{"name":"sensor"}'}}
        return job(phase='tools', design_locked=True, workspace=snapshot(kind),
                   messages=[{'role': 'assistant', 'tool_calls': [call]}])

    async def scenario(cancel):
        state = make_state(); original = copy.deepcopy(state['workspace'])
        setup(monkeypatch, Service([{'content': 'done'}]))
        monkeypatch.setattr(jobs, '_check_job_access', access)
        monkeypatch.setattr(jobs, '_skill_loaded', lambda messages: True)
        async def submit(pool, pending, operation, arguments):
            assert operation == 'install_library' and pending['design_locked']
            plan = await server_compile.install_snapshot_library_checked(pending['workspace'], arguments, 'owner')
            assert plan['ok'], plan
            assert pending['workspace'] == original
            return None if cancel else plan
        monkeypatch.setattr(board_queue, 'submit_and_wait', submit)
        await jobs._execute(None, state)
        if cancel:
            assert state['status'] == 'cancelled' and state['workspace'] == original
        else:
            assert state['status'] == 'completed'
            assert 'sensor.py' in {f['name'] for f in state['workspace']['file_groups'][0]['files']}
            assert state['workspace']['file_groups'][1] == original['file_groups'][1]
            response = next(json.loads(m['content']) for m in state['messages'] if m.get('role') == 'tool')
            assert response['ok'] and 'content' not in response['data']
    asyncio.run(scenario(False))
    asyncio.run(scenario(True))


def test_case_and_directory_collisions_and_invalid_delta_are_atomic(cache):
    ws = snapshot(); before = copy.deepcopy(ws)
    plan = mpy.plan(ws, '{"name":"sensor"}', 'owner'); assert plan['ok']
    for path in ['../evil.py', 'main.py', 'BOOT.py']:
        fake = copy.deepcopy(plan); fake['data']['files'][0]['name'] = path
        assert not mpy.apply(ws, '{"name":"sensor"}', fake)['ok'] and ws == before
    case_ws = snapshot(); case_ws['file_groups'][0]['files'].append({'name': 'SENSOR.py', 'content': 'different'})
    assert not mpy.plan(case_ws, '{"name":"sensor"}', 'owner')['ok']
    root, entries, save = cache
    entries[0]['files'][0]['path'] = 'folder/part.py'; save()
    case_ws = snapshot(); case_ws['file_groups'][0]['files'].append({'name': 'folder', 'content': 'user'})
    assert not mpy.plan(case_ws, '{"name":"sensor"}', 'owner')['ok']


def allow_esp32(cache):
    _, entries, save = cache
    for entry in entries:
        entry['board_kinds'] = ['esp32']
    save()


def test_esp32_requires_explicit_approval_for_entire_closure(cache, monkeypatch):
    async def unexpected(*args):
        pytest.fail('A source-only MicroPython activation must not consult the Arduino compiler')
    monkeypatch.setattr(server_compile, '_esp32_compile_refusal', unexpected)
    monkeypatch.setattr(server_compile.compiler_settings, 'esp32_compile_location', unexpected)
    root, entries, save = cache
    ws = snapshot('esp32'); original = copy.deepcopy(ws)

    def install(workspace):
        return asyncio.run(server_compile.install_snapshot_library_checked(workspace, '{"name":"sensor"}', 'owner'))

    def matches(workspace):
        result = server_compile.search_snapshot_libraries('{"query":"sensor"}', workspace)
        assert result['ok'], result
        return result['data']['matches']

    assert matches(snapshot()) and install(snapshot())['ok']
    assert matches(ws) == [] and 'not vetted' in install(ws)['error']
    entries[0]['board_kinds'] = ['esp32']; save()
    assert matches(ws) == [] and 'dependency' in install(ws)['error']
    allow_esp32(cache)
    assert matches(ws) and not matches(snapshot())
    result = install(ws)
    assert result['ok'] and result['data']['board_kind'] == 'esp32' and ws == original
    assert asyncio.run(server_compile.recheck_esp32_library_commit(ws, result, 'owner')) == result
    for kind in ['esp32-devkit-c-v4', 'esp32-s3', 'esp32-c3', 'raspberry-pi-pico']:
        stale = snapshot(kind); before = copy.deepcopy(stale)
        assert not install(stale)['ok']
        assert not mpy.apply(stale, '{"name":"sensor"}', result)['ok'] and before == stale
    unbound = copy.deepcopy(result); del unbound['data']['board_kind']
    assert not mpy.apply(ws, '{"name":"sensor"}', unbound)['ok'] and ws == original
    entries[0]['files'][0]['path'] = '_VLX_MAIN.py'; save()
    assert not install(ws)['ok'] and ws == original
    entries[0]['board_kinds'] = ['esp32', 'esp32']; save()
    assert 'malformed' in install(ws)['error']


@pytest.mark.skipif(not os.environ.get('TEST_AI_MPY_ESP32_QEMU_LIB'), reason='set TEST_AI_MPY_ESP32_QEMU_LIB to a local PICSimLab libqemu-xtensa.so')
def test_esp32_cached_source_imports_on_bundled_firmware(cache, tmp_path):
    allow_esp32(cache)
    root, entries, save = cache
    def blob(path, text):
        digest = hashlib.sha256(text.encode()).hexdigest()
        (root / digest).write_text(text)
        return {'path': path, 'sha256': digest}
    entries[0]['files'] = [blob('sensor.py', 'from cachet_dep.helper import double\ndef read():\n    return double(21)\n')]
    entries[1]['files'] = [blob('cachet_dep/__init__.py', ''), blob('cachet_dep/helper.py', 'def double(x):\n    return 2*x\n')]
    save()
    ws = snapshot('esp32')
    ws['file_groups'][0]['files'][0]['content'] = 'import sensor\nprint("CACHE_IMPORT_RESULT:", sensor.read())\n'
    args = '{"name":"sensor"}'
    result = asyncio.run(server_compile.install_snapshot_library_checked(ws, args, 'owner'))
    assert result['ok'], result
    assert mpy.apply(ws, args, result)['ok']
    project = tmp_path / 'board.json'
    project.write_text(json.dumps(ws['file_groups'][0]['files']))
    repo = Path(__file__).resolve().parents[2]
    run = subprocess.run(['node', str(repo / 'test/backend/e2e/test_cached_micropython_esp32.mjs'), str(project), sys.executable],
                         cwd=tmp_path, capture_output=True, text=True, timeout=45)
    assert run.returncode == 0, run.stdout + run.stderr
    assert 'CACHE_IMPORT_RESULT: 42' in run.stdout
