import asyncio
import copy
import json
import os
from pathlib import Path
import tempfile

import pytest

from app.ai import server_compile, server_libraries
from app.ai.worker_role import dedicated_worker
from app.core import hooks

LIBRARY = 'PowerX Fixture'
PIN = 'PowerX Fixture@1.2.3-0123456789ab'
DEP = 'PowerX Dependency@2.0.1-0123456789ac'
ARGS = '{"name":"PowerX Fixture"}'


def snapshot(kind='arduino-uno', mode='arduino', libraries=None):
    boards = [{'id': 'inactive', 'boardKind': 'arduino-mega', 'libraries': ['Keep@3.0.0']},
              {'id': 'target', 'boardKind': kind, 'languageMode': mode, 'libraries': libraries,
               'activeFileGroupId': 'sources'}]
    files = [{'name': 'sketch.ino', 'content': '#include <PowerXFixture.h>\nvoid setup(){pinMode(fixturePin(),OUTPUT);}\nvoid loop(){}\n'}]
    return {'boards_json': json.dumps(boards), 'active_board_id': 'target', 'libraries': ['Legacy'],
            'file_groups': [{'groupId': 'sources', 'files': files}]}


@pytest.fixture
def provisioned(tmp_path, monkeypatch):
    root = tmp_path / 'cache'
    root.mkdir()
    catalogue = tmp_path / 'vetted.json'
    rows = [{'name': LIBRARY, 'version': '1.2.3', 'sha12': '0123456789ab', 'default': True,
             'architectures': ['avr'], 'summary': 'Vetted fixture', 'dependencies': [DEP]},
            {'name': 'PowerX Dependency', 'version': '2.0.1', 'sha12': '0123456789ac', 'default': True,
             'architectures': ['*']},
            {'name': LIBRARY, 'version': '0.9.0', 'sha12': '0123456789ad', 'architectures': ['avr']}]
    catalogue.write_text(json.dumps({'schema': 1, 'libraries': rows}))
    for row in rows:
        name = row['name']
        folder = root / f"{name.lower().replace(' ', '')}@{row['version']}-{row['sha12']}"
        folder.mkdir()
        (folder / 'src').mkdir()
        is_main = name == LIBRARY
        deps = 'depends=PowerX Dependency\n' if is_main else ''
        (folder / 'library.properties').write_text(
            f'name={name}\nversion={row["version"]}\nauthor=Test\nmaintainer=Test\nsentence=Fixture\n'
            f'paragraph=Fixture\ncategory=Other\nurl=https://example.test\narchitectures=*\n{deps}')
        header = 'PowerXFixture.h' if is_main else 'PowerXDependency.h'
        (folder / 'src' / header).write_text('#pragma once\n#include <PowerXDependency.h>\n'
                                            'inline int fixturePin() { return pinValue(); }\n' if is_main else
                                            '#pragma once\ninline int pinValue() { return 13; }\n')
    calls = []
    def resolver(allowed, owner):
        scratch = Path(tempfile.mkdtemp(dir=tmp_path)) / 'libraries'
        scratch.mkdir()
        calls.append((allowed, owner, scratch))
        entries, _ = server_libraries._load_catalogue()
        for spec in allowed & entries.keys():
            entry = entries[spec]
            (scratch / entry.name.replace(' ', '_')).symlink_to(root / entry.cache_key, target_is_directory=True)
        return scratch, 'scope fingerprint', {'unresolved_deps': []}

    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_ARDUINO_LIBRARY_CATALOGUE', str(catalogue))
    monkeypatch.setenv('VELXIO_LIBCACHE_DIR', str(root))
    monkeypatch.setattr(hooks, '_materialize_library_scope_hook', resolver)
    token = dedicated_worker.set(True)
    try:
        yield root, calls
    finally:
        dedicated_worker.reset(token)


def test_vetted_search_exact_activation_and_durable_board_manifest(provisioned):
    _, calls = provisioned
    matches = server_compile.search_snapshot_libraries('{"query":"Fixture"}')['data']['matches']
    assert matches[0]['default_version'] == '1.2.3' and matches[0]['versions'] == ['0.9.0', '1.2.3']
    ws = snapshot(libraries=['Wire', LIBRARY])
    before = copy.deepcopy(ws)
    plan = server_compile.install_snapshot_library(ws, ARGS, 'verified-owner')
    assert plan['ok'], plan
    assert ws == before
    assert len(calls) == 2 and all(owner == 'verified-owner' and not scratch.exists() for _, owner, scratch in calls)
    assert calls[0][0] == {PIN, DEP}
    assert calls[1][0] == {PIN, DEP, 'Wire'}
    result = server_libraries.apply_snapshot_library_install(ws, ARGS, plan)
    assert result['data']['changed'] and result['data']['activated'] == [PIN, DEP]
    saved = json.loads(json.dumps(ws))
    assert saved['libraries'] == ['Legacy']
    assert json.loads(saved['boards_json'])[0] == json.loads(before['boards_json'])[0]
    assert server_compile.list_snapshot_libraries(saved, '{}')['data']['declared'] == ['Wire', PIN, DEP]
    request, _, _ = server_compile._request(saved, '{}')
    assert request.libraries == ['Wire', PIN, DEP]
    assert not server_libraries.apply_snapshot_library_install(ws, ARGS, plan)['data']['changed']


@pytest.mark.parametrize('args', ['{"name":"https://bad.example/a.zip"}', '{"name":"Fixture@wokwi:123"}',
    '{"name":"PowerX Fixture","version":null}', '{"name":"PowerX Fixture","url":"x"}',
    '{"name":"PowerX Fixture","version":"9.0.0"}', '{"name":"powerx fixture"}'])
def test_bad_requests_do_not_touch_resolver(provisioned, args):
    _, calls = provisioned
    assert not server_compile.install_snapshot_library(snapshot(), args, 'owner')['ok']
    assert not calls


def test_other_targets_embedded_and_conflict_fail_before_resolution(provisioned):
    _, calls = provisioned
    for ws, expected in [(snapshot('esp32'), 'local Arduino'), (snapshot('raspberry-pi-pico', 'micropython'), 'MicroPython'),
                         (snapshot('pi-pico-w'), 'architecture'), (snapshot(libraries=[LIBRARY + '@0.1.0']), 'conflicting')]:
        assert expected in server_compile.install_snapshot_library(ws, ARGS, 'owner')['error']
    marker = dedicated_worker.set(False)
    try:
        assert not server_compile.install_snapshot_library(snapshot(), ARGS, 'owner')['ok']
    finally:
        dedicated_worker.reset(marker)
    assert not calls


def test_missing_cache_or_scope_and_shadowing_fail_closed(provisioned, monkeypatch):
    root, calls = provisioned
    ws = snapshot()
    before = copy.deepcopy(ws)
    old = root / 'powerxfixture@0.9.0-0123456789ad'
    old.rename(root / 'other')
    assert not server_compile.install_snapshot_library(ws, '{"name":"PowerX Fixture","version":"0.9.0"}', 'owner')['ok']
    assert not calls
    resolver = hooks._materialize_library_scope_hook
    monkeypatch.setattr(hooks, '_materialize_library_scope_hook', None)
    assert 'scope resolver' in server_compile.install_snapshot_library(ws, ARGS, 'owner')['error']

    def shadows_pin(allowed, owner):
        scope, fingerprint, stats = resolver(allowed, owner)
        link = scope / 'PowerX_Fixture'
        link.unlink()
        link.symlink_to(root / 'other')
        return scope, fingerprint, stats

    monkeypatch.setattr(hooks, '_materialize_library_scope_hook', shadows_pin)
    result = server_compile.install_snapshot_library(ws, ARGS, 'owner')
    assert not result['ok'] and not calls[-1][2].exists()
    assert server_libraries.apply_snapshot_library_install(ws, ARGS, result) == result
    assert ws == before


def test_scope_rejects_unvetted_transitive_dependency(provisioned, monkeypatch):
    root, calls = provisioned
    resolver = hooks._materialize_library_scope_hook
    def unvetted(allowed, owner):
        scope, fingerprint, stats = resolver(allowed, owner)
        (scope / 'Extra').symlink_to(root / 'powerxfixture@0.9.0-0123456789ad')
        return scope, fingerprint, stats
    monkeypatch.setattr(hooks, '_materialize_library_scope_hook', unvetted)
    assert not server_compile.install_snapshot_library(snapshot(), ARGS, 'owner')['ok']
    assert not calls[-1][2].exists()


def test_invalid_worker_delta_does_not_change_active_board(provisioned):
    ws = snapshot()
    result = server_compile.install_snapshot_library(ws, ARGS, 'owner')
    ws['active_board_id'] = 'inactive'
    before = copy.deepcopy(ws)
    assert not server_libraries.apply_snapshot_library_install(ws, ARGS, result)['ok']
    assert ws == before


@pytest.mark.skipif(not os.environ.get('TEST_AI_LIBRARY_ARDUINO_ROOT'), reason='set to provisioned Arduino CLI/AVR root')
def test_real_arduino_compiler_resolves_pinned_libraries(provisioned, tmp_path, monkeypatch):
    root = Path(os.environ['TEST_AI_LIBRARY_ARDUINO_ROOT'])
    cli = root / 'bin' / 'arduino-cli'
    assert cli.is_file() and (root / 'data' / 'packages' / 'arduino' / 'hardware' / 'avr').is_dir()
    monkeypatch.setattr(server_compile.arduino_cli, 'cli_path', str(cli))
    monkeypatch.setenv('ARDUINO_DIRECTORIES_DATA', str(root / 'data'))
    monkeypatch.setenv('ARDUINO_DIRECTORIES_DOWNLOADS', str(root / 'downloads'))
    monkeypatch.setenv('ARDUINO_DIRECTORIES_USER', str(tmp_path / 'unscoped'))
    monkeypatch.delenv('VELXIO_FALLBACK_SKETCHBOOK', raising=False)
    ws = snapshot()
    before = asyncio.run(server_compile.compile_snapshot(ws, '{}', 'owner'))
    assert not before['ok'] and 'PowerXFixture.h' in before['data']['stderr'], before
    plan = server_compile.install_snapshot_library(ws, ARGS, 'owner')
    assert plan['ok'], plan
    applied = server_libraries.apply_snapshot_library_install(ws, ARGS, plan)
    assert applied['ok'], applied
    built = asyncio.run(server_compile.compile_snapshot(ws, '{}', 'owner'))
    assert built['ok'], built
    assert 'Sketch uses' in built['data']['stdout']
