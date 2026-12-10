"""Raspberry Pi Linux is not a Pico; Python is not Arduino firmware."""
import asyncio
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'backend'))
from app.api.routes import compile as routes
from app.services.arduino_cli import ArduinoCLIService

PICO = 'rp2040:rp2040:rpipico'


def service():
    svc = object.__new__(ArduinoCLIService)
    svc.cli_path = 'arduino-cli'
    svc._installed_cores = ''
    return svc


@pytest.mark.parametrize(('fqbn', 'core'), [
    ('rp2040:rp2040:rpipico', 'rp2040:rp2040'),
    ('rp2040:rp2040:rpipicow', 'rp2040:rp2040'),
    ('arduino:mbed_rp2040:nanorp2040connect', 'arduino:mbed_rp2040'),
    ('arduino:avr:uno', None),
    ('esp32:esp32:esp32', 'esp32:esp32'),
    ('ATTinyCore:avr:attinyx5:chip=85', 'ATTinyCore:avr'),
])
def test_core_selection(fqbn, core):
    assert service()._core_id_for_fqbn(fqbn) == core


@pytest.mark.parametrize('kind', sorted(routes._LINUX_PI_KINDS))
@pytest.mark.parametrize('fqbn', ['arduino:avr:uno', PICO])
def test_linux_pi_never_passes_through_arduino_compile(kind, fqbn):
    req = routes.CompileRequest(board_kind=kind, board_fqbn=fqbn, code='print(1)')
    with pytest.raises(HTTPException) as e:
        routes._resolve_files(req)
    assert e.value.status_code == 422
    assert 'Linux' in e.value.detail


def test_pi_fqbn_without_board_kind_is_also_rejected():
    with pytest.raises(HTTPException):
        routes._resolve_files(routes.CompileRequest(board_fqbn='raspberry-pi-4', code='print(1)'))


@pytest.mark.parametrize('fqbn', [PICO, 'arduino:mbed_rp2040:nanorp2040connect'])
def test_python_only_pico_rejected_before_job_dedup(fqbn):
    req = routes.CompileRequest(board_fqbn=fqbn, files=[{'name': 'main.py', 'content': 'print(1)'}])
    with pytest.raises(HTTPException) as e:
        routes._resolve_files(req)
    assert e.value.status_code == 422
    assert 'Python' in e.value.detail


def test_python_only_service_refuses_without_invoking_compiler_or_cache(monkeypatch):
    def fail(*_args, **_kwargs):
        raise AssertionError('must not launch compiler or query cache')
    monkeypatch.setattr('app.services.arduino_cli._fw_cache_dir', fail)
    result = asyncio.run(service().compile([{'name': 'main.py', 'content': 'print(1)'}], PICO))
    assert result['success'] is False
    assert 'Python' in result['error']


def test_pico_and_pico_w_arduino_sketches_still_resolve():
    for kind, fqbn in [('raspberry-pi-pico', PICO), ('pi-pico-w', 'rp2040:rp2040:rpipicow')]:
        req = routes.CompileRequest(board_kind=kind, board_fqbn=fqbn, code='void setup(){} void loop(){}')
        assert routes._resolve_files(req)[0]['name'] == 'sketch.ino'


def test_python_auxiliary_file_does_not_reject_arduino_sketch():
    req = routes.CompileRequest(board_fqbn=PICO, files=[
        {'name': 'sketch.ino', 'content': 'void setup(){} void loop(){}'},
        {'name': 'tool.py', 'content': 'print(1)'},
    ])
    assert len(routes._resolve_files(req)) == 2


@pytest.mark.parametrize('start', [False, True])
def test_pico_python_rejected_before_cache_or_build(monkeypatch, start):
    """A Pico given Python is still refused before any cache/build work."""
    def fail(*_args, **_kwargs):
        raise AssertionError('invalid target must not consult or start a build')
    monkeypatch.setattr(routes, '_artifact_load', fail)
    monkeypatch.setattr(routes, '_job_key', fail)
    compile_request = routes.CompileRequest(
        board_fqbn=PICO, files=[{'name': 'main.py', 'content': 'print(1)'}])
    with pytest.raises(HTTPException) as e:
        if start:
            asyncio.run(routes.compile_start(compile_request, None, None))
        else:
            asyncio.run(routes.compile_for_user(compile_request, None))
    assert e.value.status_code == 422


@pytest.mark.parametrize('start', [False, True])
def test_linux_pi_is_dispatched_to_the_github_actions_builder(monkeypatch, start):
    """A Linux Pi request must reach the builder, not be 422'd on the way.

    It used to be refused by `_resolve_files` before /compile/start could
    dispatch the workflow, so Pi boards could never compile in the browser.
    The request must now be accepted and routed to the Pi compiler — while
    still never reaching arduino-cli.
    """
    seen = {}

    class _Compiler:
        configured = True

        async def compile(self, files, board_fqbn, board_kind, language, job_id, **_kw):
            seen.update(files=files, fqbn=board_fqbn, kind=board_kind,
                        language=language)
            return {'success': True, 'stdout': 'Syntax OK', 'stderr': '', 'error': None}

    def fail(*_args, **_kwargs):
        raise AssertionError('a Linux Pi must never reach the Arduino compiler')

    async def fake_run_compile(request, files, progress_callback=None,
                               requester_id=None, scope=None, cpu_nice=None):
        result = await routes._run_raspberry_pi_compile(request, files, progress_callback)
        return routes.CompileResponse(**result)

    monkeypatch.setattr(routes, 'raspberry_pi_compiler', _Compiler())
    # arduino-cli must never be consulted for a Linux Pi.
    monkeypatch.setattr(routes.arduino_cli, 'compile', fail)
    monkeypatch.setattr(routes.arduino_cli, 'ensure_core_for_board', fail)
    monkeypatch.setattr(routes, '_run_compile', fake_run_compile)
    monkeypatch.setattr(routes, '_resolve_files', fail)

    compile_request = routes.CompileRequest(
        board_kind='raspberry-pi-4',
        board_fqbn='raspberry-pi:linux:raspberry-pi-4',
        language='python',
        code='print(1)',
    )
    result = (asyncio.run(routes.compile_start(compile_request, None, None)) if start
              else asyncio.run(routes.compile_for_user(compile_request, None)))
    assert result is not None
    # compile_start only queues a job and returns its id; the dispatch itself
    # is verified through compile_for_user above.
    if not start:
        assert seen['fqbn'] == 'raspberry-pi:linux:raspberry-pi-4'
        assert seen['kind'] == 'raspberry-pi-4'
        assert seen['language'] == 'python'


def test_ensure_installs_mbed_core_not_earlephilhower_core(monkeypatch):
    svc = service()
    import subprocess
    seen = []
    svc._fw_cache_gen = 0
    monkeypatch.setattr(svc, '_is_core_installed', lambda core: False)
    def install(cmd, **kwargs):
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout='', stderr='')
    monkeypatch.setattr(subprocess, 'run', install)
    status = asyncio.run(svc.ensure_core_for_board('arduino:mbed_rp2040:nanorp2040connect'))
    assert seen == [['arduino-cli', 'core', 'install', 'arduino:mbed_rp2040']]
    assert status['core_id'] == 'arduino:mbed_rp2040'


@pytest.mark.parametrize(('kind', 'fqbn'), [
    ('raspberry-pi-pico', 'arduino:avr:uno'),
    ('pi-pico-w', 'arduino:avr:uno'),
    ('pi-pico-w', 'rp2040:rp2040:rpipico'),
    ('raspberry-pi-pico', 'rp2040:rp2040:rpipicow'),
])
def test_pico_board_kind_rejects_wrong_fqbn(kind, fqbn):
    with pytest.raises(HTTPException) as e:
        routes._resolve_files(routes.CompileRequest(board_kind=kind, board_fqbn=fqbn, code='void setup(){}'))
    assert e.value.status_code == 422
    assert 'do not match' in e.value.detail


def test_pico_fqbn_menu_options_are_accepted():
    req = routes.CompileRequest(board_kind='raspberry-pi-pico', board_fqbn=PICO + ':freq=125', code='void setup(){}')
    assert routes._resolve_files(req)[0]['name'] == 'sketch.ino'

@pytest.mark.parametrize(('kind', 'fqbn'), [
    ('raspberry-pi-pico', 'arduino:mbed_rp2040:nanorp2040connect'),
    ('pi-pico-w', 'arduino:mbed_rp2040:nanorp2040connect'),
    ('pi-pico-w', 'arduino:mbed_rp2040:pico'),
    ('raspberry-pi-pico', 'rp2040:rp2040:adafruit_feather'),
    ('raspberry-pi-pico', 'notrp2040:wrong:rpipico'),
])
def test_pico_kind_rejects_other_rp2040_boards(kind, fqbn):
    with pytest.raises(HTTPException) as exc:
        routes._resolve_files(routes.CompileRequest(board_kind=kind, board_fqbn=fqbn, code='x'))
    assert exc.value.status_code == 422


@pytest.mark.parametrize(('kind', 'fqbn'), [
    ('raspberry-pi-pico', 'rp2040:rp2040:rpipico:freq=125'),
    ('raspberry-pi-pico', 'arduino:mbed_rp2040:pico'),
    ('raspberry-pi-pico', 'arduino:mbed_rp2040:pico:foo=bar'),
    ('pi-pico-w', 'rp2040:rp2040:rpipicow:freq=125'),
])
def test_exact_pico_targets_and_options_allowed(kind, fqbn):
    req = routes.CompileRequest(board_kind=kind, board_fqbn=fqbn, code='x')
    assert routes._resolve_files(req)[0]['content'] == 'x'


def test_other_mbed_board_remains_usable_without_pico_kind():
    req = routes.CompileRequest(board_kind='arduino-nano-rp2040-connect',
                                board_fqbn='arduino:mbed_rp2040:nanorp2040connect', code='x')
    assert routes._resolve_files(req)[0]['content'] == 'x'


def test_no_install_mode_never_registers_or_installs_missing_core(monkeypatch):
    svc = service()
    monkeypatch.setattr(svc, '_is_core_installed', lambda _: False)
    def fail(*args, **kwargs):
        raise AssertionError('no-install must not register an index or install')
    monkeypatch.setattr(svc, '_all_core_urls', fail)
    monkeypatch.setattr('subprocess.run', fail)
    status = asyncio.run(svc.ensure_core_for_board(PICO, allow_install=False))
    assert status == {'needed': True, 'installed': False, 'core_id': 'rp2040:rp2040', 'log': ''}


def test_no_install_mode_allows_installed_core(monkeypatch):
    svc = service()
    monkeypatch.setattr(svc, '_is_core_installed', lambda _: True)
    status = asyncio.run(svc.ensure_core_for_board(PICO, allow_install=False))
    assert status['installed'] is True
    assert status['needed'] is False


def test_agent_preflight_race_does_not_install_at_compile(monkeypatch):
    """A Pico compile must not install cores or launch arduino-cli.

    Since 4cd519d every Raspberry Pi kind — Pico included — compiles through
    the GitHub Actions builder, so `_run_compile` never reaches the local
    toolchain. This test used to assert the pre-builder error text
    ('already-installed core'), which no longer exists on this path.
    """
    svc = service()
    def fail(*args, **kwargs):
        raise AssertionError('agent compile must not install or launch compiler')
    monkeypatch.setattr(svc, '_all_core_urls', fail)
    monkeypatch.setattr(svc, 'compile', fail)
    monkeypatch.setattr(routes, 'arduino_cli', svc)

    class _Compiler:
        configured = True

        async def compile(self, *args, **kwargs):
            return {'success': True, 'stdout': 'Pico build ok', 'stderr': '', 'error': None}

    monkeypatch.setattr(routes, 'raspberry_pi_compiler', _Compiler())
    request = routes.CompileRequest(board_kind='raspberry-pi-pico', board_fqbn=PICO,
                                    code='void setup(){}', initiated_by='agent')
    response = asyncio.run(
        routes._run_compile(request, routes._resolve_files(request), scope=(None, None))
    )
    # Routed to the builder: no core install, no arduino-cli invocation.
    assert response.success is True


@pytest.mark.parametrize('initiated_by', [None, 'user', 'agent'])
def test_run_compile_policy_only_disables_install_for_agent(monkeypatch, initiated_by):
    svc = service()
    seen = []
    async def ensure(fqbn, **kwargs):
        seen.append((fqbn, kwargs))
        return {'needed': False, 'installed': True, 'log': ''}
    async def compile_stub(*args, **kwargs):
        return {'success': True}
    monkeypatch.setattr(svc, 'ensure_core_for_board', ensure)
    monkeypatch.setattr(svc, 'compile', compile_stub)
    monkeypatch.setattr(routes, 'arduino_cli', svc)
    request = routes.CompileRequest(board_fqbn=PICO, code='x', initiated_by=initiated_by)
    response = asyncio.run(routes._run_compile(request, routes._resolve_files(request), scope=(None, None)))
    assert response.success
    assert seen == [(PICO, {'allow_install': False} if initiated_by == 'agent' else {})]

@pytest.mark.parametrize('start', [False, True])
def test_mismatched_pico_rejected_before_cache_and_build(monkeypatch, start):
    def fail(*args, **kwargs):
        raise AssertionError('invalid target must not reach cache or compilation')
    monkeypatch.setattr(routes, '_artifact_load', fail)
    monkeypatch.setattr(routes, '_job_key', fail)
    monkeypatch.setattr(routes, '_run_compile', fail)
    request = routes.CompileRequest(board_kind='raspberry-pi-pico',
        board_fqbn='arduino:mbed_rp2040:nanorp2040connect', code='void setup(){}')
    with pytest.raises(HTTPException) as exc:
        if start:
            asyncio.run(routes.compile_start(request, None, None))
        else:
            asyncio.run(routes.compile_for_user(request, None))
    assert exc.value.status_code == 422


@pytest.mark.parametrize('start', [False, True])
def test_agent_esp32_compile_does_not_bypass_entitlement(monkeypatch, start):
    async def no_entitlement(_user):
        return False
    async def server_location():
        return 'server'
    def fail(*args, **kwargs):
        raise AssertionError('entitlement refusal must precede compile')
    monkeypatch.setattr(routes.billing_service, 'has_entitlement', no_entitlement)
    monkeypatch.setattr(routes.compiler_settings, 'esp32_compile_location', server_location)
    monkeypatch.setattr(routes, '_run_compile', fail)
    request = routes.CompileRequest(board_fqbn='esp32:esp32:esp32', code='x', initiated_by='agent')
    response = (asyncio.run(routes.compile_start(request, None, 'u')) if start
                else asyncio.run(routes.compile_for_user(request, 'u')))
    assert response.status_code == 402
    assert b'esp32_entitlement_required' in response.body
