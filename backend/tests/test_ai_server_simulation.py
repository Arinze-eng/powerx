import asyncio
import base64
import os
from pathlib import Path
import struct
import sys

import pytest

from app.ai import server_simulation as sim

pytestmark = pytest.mark.skipif(sys.platform != 'linux', reason='Linux-only simulation lane')


def _esp_image(chip=0, size_code=2):
    header = bytearray(24)
    header[:4] = bytes((0xE9, 1, 2, size_code << 4))
    struct.pack_into('<H', header, 12, chip)
    segment = struct.pack('<II4s', 0x40080000, 4, b'abcd')
    return header + segment + bytes(11) + bytes((0xEF ^ 97 ^ 98 ^ 99 ^ 100,))


def _merged(chip=0, size_code=2):
    flash = bytearray(b'\xff' * 0x10000)
    boot = _esp_image(chip=chip, size_code=size_code)
    flash[0x1000:0x1000 + len(boot)] = boot
    struct.pack_into('<HBBII16sI', flash, 0x8000, 0x50AA, 0, 0x10,
                     0x10000, 0x100000, b'ota_0', 0)
    return flash + _esp_image()


def _b64(raw):
    return base64.b64encode(raw).decode('ascii')


@pytest.mark.parametrize('size_code', [2, 3, 4])
def test_valid_trimmed_flash_pads_to_declared_size(size_code):
    image = _merged(size_code=size_code)
    padded = sim._merged_flash(_b64(image))
    assert len(padded) == (1024 * 1024) << size_code
    assert padded.startswith(image) and padded[-1] == 0xff


@pytest.mark.parametrize('image', [
    'not base64', 'aé==', _b64(_esp_image()), _b64(_merged()[:-1]),
    _b64(_merged(chip=9)), _b64(_merged()[:0x8000] + bytes(0x8000) + _esp_image()),
    _b64(_merged()[:-1] + b'\xff'),
])
def test_invalid_firmware_never_resolves_or_spawns_runtime(monkeypatch, image):
    def unexpected():
        pytest.fail('invalid flash reached runtime lookup')
    monkeypatch.setattr(sim, 'lib_xtensa_path', unexpected)
    assert not asyncio.run(sim.simulate_firmware('esp32', image, 1))['ok']


def test_caps_and_classic_only(monkeypatch):
    monkeypatch.setattr(sim, '_MAX_B64', 12)
    for board, firmware, duration in (
        ('esp32-c3', 'abcd', 1), ('esp32-s3', 'abcd', 1), ('esp32', 'A' * 13, 1),
        ('esp32', 'abcd', float('nan')), ('esp32', 'abcd', float('inf')),
        ('esp32', 'abcd', True), ('esp32', 'abcd', 0), ('esp32', 'abcd', 16),
    ):
        assert not asyncio.run(sim.simulate_firmware(board, firmware, duration))['ok']


@pytest.fixture
def runtime(monkeypatch, tmp_path):
    lib = tmp_path / 'libqemu-xtensa.so'
    for name in (lib.name, 'esp32-v3-rom.bin', 'esp32-v3-rom-app.bin'):
        (tmp_path / name).touch()
    monkeypatch.setattr(sim, 'lib_xtensa_path', lambda: str(lib))
    monkeypatch.setattr(sim.tempfile, 'tempdir', str(tmp_path))
    return tmp_path


def test_missing_runtime(monkeypatch):
    monkeypatch.setattr(sim, 'lib_xtensa_path', lambda: '')
    result = asyncio.run(sim.simulate_firmware('esp32', _b64(_merged()), 1))
    assert not result['ok'] and 'not installed' in result['error']


@pytest.mark.parametrize(('program', 'error_text'), [
    ("import time; time.sleep(30)", 'did not initialize'),
    ("import os; os.write(2, b'S')", 'network filter'),
    ("import os; os.write(2, b'R'); os._exit(7)", 'exited'),
])
def test_timeout_filter_failure_and_crash_clean_up(monkeypatch, runtime, program, error_text):
    monkeypatch.setattr(sim, '_RUNNER', program)
    result = asyncio.run(sim.simulate_firmware('esp32', _b64(_merged()), .5))
    assert not result['ok'] and error_text in result['error']
    assert not list(runtime.glob('ai-esp32-*'))


def test_stdout_is_capped_and_control_sequences_do_not_reach_caller(monkeypatch, runtime):
    monkeypatch.setattr(sim, '_RUNNER', r"""
import os
assert os.read(0, 1) == b''
assert 'PRIVATE_WORKER_TOKEN' not in os.environ
os.write(2, b'R')
os.write(1, b'BOOT\x1b\x00\n' + b'x' * 16384)
""")
    monkeypatch.setenv('PRIVATE_WORKER_TOKEN', 'secret')
    result = asyncio.run(sim.simulate_firmware('esp32', _b64(_merged()), 2))
    assert result['ok'] and result['data']['stop_reason'] == 'uart_output_limit'
    assert result['data']['uart_truncated']
    output = result['data']['uart_output']
    assert output.startswith('BOOT\n') and len(output) <= sim._MAX_UART
    assert '\x1b' not in output and '\x00' not in output
    assert not list(runtime.glob('ai-esp32-*'))


def test_cancellation_during_spawn_reaps_child_and_releases_slot(monkeypatch, runtime):
    field = runtime / 'pid'
    monkeypatch.setattr(sim, '_RUNNER', f"""
import os, time
with open({str(field)!r}, 'w') as f:
    f.write(str(os.getpid()))
os.write(2, b'R')
time.sleep(30)
""")
    original = asyncio.create_subprocess_exec

    async def exercise():
        begun, allow_spawn = asyncio.Event(), asyncio.Event()

        async def delayed_spawn(*args, **kwargs):
            begun.set()
            await allow_spawn.wait()
            process = await original(*args, **kwargs)
            # Preserve the cancellation/spawn race deterministically.
            for _ in range(200):
                if field.exists() and field.stat().st_size:
                    break
                await asyncio.sleep(.01)
            return process

        monkeypatch.setattr(asyncio, 'create_subprocess_exec', delayed_spawn)
        image = _b64(_merged())
        task = asyncio.create_task(sim.simulate_firmware('esp32', image, 10))
        await asyncio.wait_for(begun.wait(), 2)
        assert 'busy' in (await sim.simulate_firmware('esp32', image, 1))['error']
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        allow_spawn.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 5)
        with pytest.raises(ProcessLookupError):
            os.kill(int(field.read_text()), 0)
        assert not sim._SLOT.locked()

    asyncio.run(exercise())
    assert not list(runtime.glob('ai-esp32-*'))


@pytest.mark.integration
def test_public_picsimlab_boots_known_classic_firmware_with_no_fixtures():
    if os.environ.get('POWERX_TEST_REAL_PICSIMLAB') != '1':
        pytest.skip('set POWERX_TEST_REAL_PICSIMLAB=1 and configure QEMU_ESP32_LIB plus native dependencies')
    fixture = (Path(__file__).resolve().parents[2] / 'frontend/src/__tests__/fixtures'
               / 'esp32-rtclib-ds3231/esp32-rtclib-ds3231.ino.bin')
    result = asyncio.run(sim.simulate_firmware('esp32', _b64(fixture.read_bytes()), 6))
    assert result['ok'], result
    text = result['data']['uart_output']
    # The firmware, not merely the boot ROM, reached Serial.println. The probe
    # MUST report absent hardware; this test wires and injects nothing.
    assert 'BEGIN' in text and 'NOT FOUND' in text, text


@pytest.mark.integration
def test_real_child_network_filter_denies_socket_before_emulator_load(monkeypatch, runtime):
    if os.environ.get('POWERX_TEST_REAL_PICSIMLAB') != '1':
        pytest.skip('set POWERX_TEST_REAL_PICSIMLAB=1 and install native dependencies')
    sandbox_setup, _ = sim._RUNNER.split('lib = c.CDLL(sys.argv[1])', 1)
    monkeypatch.setattr(sim, '_RUNNER', sandbox_setup + r'''
import socket
import time
try:
    socket.socket(socket.AF_INET, socket.SOCK_STREAM)
except PermissionError as exc:
    assert exc.errno == errno.EPERM
else:
    raise RuntimeError('network socket was not blocked')
os.write(status, b'R')
os.write(1, b'SOCKET_DENIED\n')
time.sleep(30)
''')
    result = asyncio.run(sim.simulate_firmware('esp32', _b64(_merged()), 1))
    assert result['ok'], result
    assert result['data']['uart_output'] == 'SOCKET_DENIED\n'


def test_early_exit_returns_partial_uart_as_a_failure(monkeypatch, runtime):
    monkeypatch.setattr(sim, '_RUNNER', r"""
import os
os.write(2, b'R')
os.write(1, b'BOOT\x1b\x00\r\n')
os._exit(3)
""")
    result = asyncio.run(sim.simulate_firmware('esp32', _b64(_merged()), 2))
    assert not result['ok']
    assert result['data']['uart_output'] == 'BOOT\r\n'
    assert result['data']['stop_reason'] == 'emulator_exited'

@pytest.mark.integration
def test_real_fresh_arduino_esp32_firmware_reaches_application(tmp_path):
    """Operator canary: the old prebuilt image alone cannot prove toolchain compatibility.

    Opt in only on a dedicated test worker with the provisioned Arduino CLI/core,
    native library, ROMs and sandbox dependencies. This compiles trusted test
    source locally; it is not a replacement for the entitlement-checked build path.
    """
    import shutil
    import subprocess

    cli = os.environ.get('POWERX_TEST_ESP32_CLI')
    config = os.environ.get('POWERX_TEST_ESP32_CLI_CONFIG')
    if os.environ.get('POWERX_TEST_REAL_PICSIMLAB') != '1' or not cli or not config:
        pytest.skip('set POWERX_TEST_REAL_PICSIMLAB=1, POWERX_TEST_ESP32_CLI and POWERX_TEST_ESP32_CLI_CONFIG')
    source = Path(__file__).parent / 'fixtures/esp32-interactive-probe/esp32-interactive-probe.ino'
    sketch = tmp_path / 'esp32-interactive-probe'
    sketch.mkdir()
    shutil.copyfile(source, sketch / source.name)
    build = tmp_path / 'build'
    proc = subprocess.run([
        cli, 'compile', '--config-file', config,
        '--fqbn', 'esp32:esp32:esp32:PartitionScheme=huge_app,FlashMode=dio,FlashSize=4M,FlashFreq=40',
        '--build-property', 'build.extra_flags=-DARDUINO_ESP32_LCGAMBOA=1',
        '--build-property', 'compiler.cpp.extra_flags=-DBitOrder=uint8_t',
        '--output-dir', str(build), str(sketch),
    ], capture_output=True, text=True, timeout=300)
    assert proc.returncode == 0, (proc.stdout + '\n' + proc.stderr)[-4000:]
    merged = build / 'esp32-interactive-probe.ino.merged.bin'
    assert merged.is_file(), 'Compiler did not produce a merged flash image; no emulation ran.'
    result = asyncio.run(sim.simulate_firmware('esp32', _b64(merged.read_bytes()), 10))
    uart = result.get('data', {}).get('uart_output', '')
    assert result['ok'] and 'INTERACTIVE_SETUP_READY' in uart, (
        'Fresh compiler output did not reach application setup; UART observation is not proof of success. '
        f'Result: {result}'
    )
    assert 'Guru Meditation' not in uart and 'assert failed' not in uart, uart
