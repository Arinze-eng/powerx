"""Dedicated Linux AI worker only: offline classic ESP32 UART0 observation.

No simulator is loaded in the API process. Install a trusted PICSimLab
libqemu-xtensa with its classic ESP32 ROMs and native dependencies, plus
libseccomp.so.2, on the dedicated worker. Keep it unprivileged, isolated from
secrets and other services, with its own container memory/CPU/pid limits.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
from functools import reduce
import hashlib
import math
import os
from operator import xor
from pathlib import Path
import signal
import struct
import sys
import tempfile
import threading

from app.services.arduino_cli import esp32_bootloader_offset
from app.services.esp32_flash_image import pad_to_flash_size
from app.services.esp32_lib_manager import lib_xtensa_path
from app.services.partition_table import APP_OFFSET

_MIB = 1024 * 1024
_MAX_FLASH = 16 * _MIB
_MAX_B64 = 4 * ((_MAX_FLASH + 2) // 3)
_BOOT_OFFSET = esp32_bootloader_offset('esp32:esp32:esp32')
_PARTITION_OFFSET = 0x8000
_PARTITION_TABLE_END = _PARTITION_OFFSET + 0xC00
_MAX_SECONDS = 15.0
_MAX_UART = 8192
_SLOT = threading.Lock()  # no queue or multiple native guests within this process
_SCOPE = 'Classic ESP32 UART0 smoke test only; no circuit, peripherals, or network are tested.'
_MERGED_ERROR = ('Expected a complete classic ESP32 merged flash image with a bootloader at '
                 '0x1000, partition table at 0x8000, and boot app at 0x10000; no app-only images.')

# EspLibManager is for interactive sessions: it always attaches a slirp NIC on
# classic ESP32, queues callbacks, and uses synchronous pipes. Launch the same
# native runtime here with fixed UART-only arguments and no command channel.
# fd 2 is reserved for ONE trusted readiness byte; native diagnostics are not
# returned. stdout carries only PICSimLab UART0 callback bytes; stdin is /dev/null.
_RUNNER = r"""
import ctypes as c
import errno
import os
import resource as r
import signal
import sys

status = os.dup(2)
with open(os.devnull, 'wb') as null:
    os.dup2(null.fileno(), 2)
try:
    libc = c.CDLL(None, use_errno=True)
    # Terminate even if the dedicated worker dies without running its finally.
    if libc.prctl(1, signal.SIGKILL, 0, 0, 0) or os.getppid() != int(sys.argv[3]):
        raise RuntimeError('parent lost')
    for key, limit in ((r.RLIMIT_CPU, 16), (r.RLIMIT_AS, 1024**3),
                       (r.RLIMIT_FSIZE, 16 * 1024**2), (r.RLIMIT_CORE, 0),
                       (r.RLIMIT_NOFILE, 64)):
        _, hard = r.getrlimit(key)
        limit = min(hard, limit) if hard != r.RLIM_INFINITY else limit
        r.setrlimit(key, (limit, limit))

    # Deny creation of network sockets at the OS boundary, even if a runtime
    # defaults to networking. A local socketpair for QEMU internals is fine;
    # no network descriptors are inherited. io_uring could bypass this filter.
    sec = c.CDLL('libseccomp.so.2')
    sec.seccomp_init.argtypes = [c.c_uint32]
    sec.seccomp_init.restype = c.c_void_p
    sec.seccomp_rule_add.argtypes = [c.c_void_p, c.c_uint32, c.c_int, c.c_uint]
    sec.seccomp_syscall_resolve_name.argtypes = [c.c_char_p]
    sec.seccomp_load.argtypes = [c.c_void_p]
    sec.seccomp_release.argtypes = [c.c_void_p]
    ctx = sec.seccomp_init(0x7fff0000)  # SCMP_ACT_ALLOW
    if not ctx:
        raise RuntimeError('sandbox unavailable')
    try:
        for name in (b'socket', b'socketcall', b'io_uring_setup', b'pidfd_getfd'):
            num = sec.seccomp_syscall_resolve_name(name)
            # libseccomp uses negative pseudo numbers on architectures without
            # a syscall (socketcall is specific to older 32-bit ABIs).
            if name == b'socketcall' and num < 0:
                continue
            if num < 0 or sec.seccomp_rule_add(ctx, 0x00050000 | errno.EPERM, num, 0):
                raise RuntimeError('sandbox rule failed')
        if sec.seccomp_load(ctx):
            raise RuntimeError('sandbox unavailable')
    finally:
        sec.seccomp_release(ctx)
except Exception:
    os.write(status, b'S')
    sys.exit(1)

lib = c.CDLL(sys.argv[1])
uart = c.CFUNCTYPE(None, c.c_uint8, c.c_uint8)

@uart
def uart_tx(channel, value):
    if channel == 0:
        os.write(uart_fd, bytes((value,)))

# PICSimLab callback ABI (see esp32_worker._CallbacksT). The public runtime
# calls several hooks even with no peripherals attached. Use a zero-length pin
# map, discard those events, and never acknowledge any external bus device.
Pin = c.CFUNCTYPE(None, c.c_int, c.c_int)
I2C = c.CFUNCTYPE(c.c_int, c.c_uint8, c.c_uint8, c.c_uint16)
SPI = c.CFUNCTYPE(c.c_uint8, c.c_uint8, c.c_uint16)
RMT = c.CFUNCTYPE(None, c.c_uint8, c.c_uint32, c.c_uint32)
SPIBatch = c.CFUNCTYPE(None, c.c_uint8, c.POINTER(c.c_uint8), c.c_int)

class Callbacks(c.Structure):
    _fields_ = [('pin_write', Pin), ('pin_dir', Pin), ('i2c', I2C), ('spi', SPI),
                ('uart', uart), ('pinmap', c.POINTER(c.c_int16)), ('rmt', RMT),
                ('matrix', Pin), ('spi_batch', SPIBatch)]

pins = (c.c_int16 * 1)(0)
noop = Pin(lambda *_: None)
callbacks = Callbacks(noop, noop, I2C(lambda *args: 1 if (args[2] & 255) in (0, 1) else 0),
                      SPI(lambda *_: 0xff), uart_tx, pins, RMT(lambda *_: None),
                      noop, SPIBatch(lambda *_: None))
lib.qemu_picsimlab_register_callbacks.argtypes = [c.POINTER(Callbacks)]
lib.qemu_picsimlab_register_callbacks.restype = None
lib.qemu_picsimlab_register_callbacks(c.byref(callbacks))
uart_fd = os.dup(1)
with open(os.devnull, 'wb') as null:
    os.dup2(null.fileno(), 1)
args = [b'qemu', b'-M', b'esp32-picsimlab', b'-L', os.fsencode(sys.argv[2]),
        b'-accel', b'tcg,tb-size=64',
        b'-display', b'none', b'-monitor', b'none', b'-nic', b'none',
        b'-nodefaults', b'-serial', b'null', b'-no-reboot',
        b'-drive', b'file=flash.bin,if=mtd,format=raw']
argv = (c.c_char_p * (len(args) + 1))(*args)
lib.qemu_init.argtypes = [c.c_int, c.POINTER(c.c_char_p), c.c_void_p]
lib.qemu_init.restype = None
lib.qemu_main_loop.argtypes = []
lib.qemu_main_loop.restype = None
lib.qemu_init(len(args), argv, None)
os.write(status, b'R')
os.close(status)
lib.qemu_main_loop()
"""


def _image_end(flash: bytes, offset: int, boundary: int) -> int:
    """Check the ESP image header, bounded segment layout and optional digest."""
    end = offset + 24
    if end > boundary:
        raise ValueError(_MERGED_ERROR)
    header = flash[offset:end]
    if (header[0] != 0xE9 or not 1 <= header[1] <= 16 or header[12:14] != b'\0\0'
            or header[23] not in (0, 1)):
        raise ValueError(_MERGED_ERROR)
    checksum = 0xEF
    view = memoryview(flash)
    for _ in range(header[1]):
        if end + 8 > boundary:
            raise ValueError(_MERGED_ERROR)
        size = struct.unpack_from('<I', flash, end + 4)[0]
        start = end + 8
        end = start + size
        if size % 4 or end > boundary:
            raise ValueError(_MERGED_ERROR)
        checksum = reduce(xor, view[start:end], checksum)
    end = (end | 15) + 1  # includes the checksum byte on the next 16-byte boundary
    digest_end = end + 32 * header[23]
    if digest_end > boundary or flash[end - 1] != checksum:
        raise ValueError(_MERGED_ERROR)
    if header[23] and hashlib.sha256(view[offset:end]).digest() != flash[end:digest_end]:
        raise ValueError(_MERGED_ERROR)
    return digest_end


def _merged_flash(firmware_b64: str) -> bytes:
    if not isinstance(firmware_b64, str) or not 1 <= len(firmware_b64) <= _MAX_B64:
        raise ValueError('Firmware must be standard base64 and at most 16 MiB decoded.')
    try:
        flash = base64.b64decode(firmware_b64, validate=True)
    except (binascii.Error, ValueError):
        raise ValueError('Firmware must be standard base64.') from None
    if len(flash) > _MAX_FLASH:
        raise ValueError('Firmware exceeds the 16 MiB flash limit.')
    if len(flash) <= APP_OFFSET or flash[:_BOOT_OFFSET] != b'\xff' * _BOOT_OFFSET:
        raise ValueError(_MERGED_ERROR)
    _image_end(flash, _BOOT_OFFSET, _PARTITION_OFFSET)
    # Packed bootloader flash-size nibble: 0..4 correspond to 1..16 MiB.
    size_code = flash[_BOOT_OFFSET + 3] >> 4
    if size_code not in (2, 3, 4) or len(flash) > (_MIB << size_code):
        raise ValueError('The merged image must fit its declared 4, 8, or 16 MiB flash.')
    capacity = _MIB << size_code
    previous = 0x9000
    boot_slots = {}
    for pos in range(_PARTITION_OFFSET, _PARTITION_TABLE_END, 32):
        entry = flash[pos:pos + 32]
        if entry == b'\xff' * 32:
            break
        if entry[:2] == b'\xeb\xeb':
            digest = hashlib.md5(flash[_PARTITION_OFFSET:pos], usedforsecurity=False).digest()
            if entry[2:16] != b'\xff' * 14 or entry[16:] != digest:
                raise ValueError(_MERGED_ERROR)
            break
        magic, kind, subtype, offset, size, _, flags = struct.unpack('<HBBII16sI', entry)
        if (magic != 0x50AA or offset < previous or offset % 0x1000
                or size == 0 or size % 0x1000 or offset + size > capacity):
            raise ValueError(_MERGED_ERROR)
        previous = offset + size
        if kind == 0 and subtype in (0, 0x10):  # factory, otherwise ota_0
            if subtype in boot_slots or flags & 1:
                raise ValueError(_MERGED_ERROR)
            boot_slots[subtype] = (offset, previous)
    else:
        raise ValueError(_MERGED_ERROR)
    offset, end = boot_slots.get(0, boot_slots.get(0x10, (0, 0)))
    if offset != APP_OFFSET:
        raise ValueError(_MERGED_ERROR)
    _image_end(flash, offset, min(len(flash), end))
    # Compilation strips erased tail bytes. Pad to the size declared by the
    # bootloader, not merely the smallest power of two holding the app bytes.
    return pad_to_flash_size(flash.ljust(capacity, b'\xff'))


async def _reap(spawn: asyncio.Task) -> None:
    try:
        proc = await spawn
    except OSError:
        return
    if proc.returncode is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    # Drain the bounded residual pipe buffers after kill. Process.wait alone
    # can hang when the asyncio pipe transport is paused at its read limit.
    await proc.communicate()


def _observation(uart: bytearray, seconds: float, stop_reason: str) -> dict:
    # Exclude terminal control bytes. This is guest output, not instructions
    # or evidence by itself that the application reached setup().
    text = bytes(uart[:_MAX_UART]).decode('utf-8', errors='replace')
    return {
        'board': 'esp32', 'check': _SCOPE, 'duration_seconds': seconds,
        'stop_reason': stop_reason, 'uart_truncated': len(uart) > _MAX_UART,
        'uart_output': ''.join(ch for ch in text if ch.isprintable() or ch in '\t\r\n'),
    }


def _early_exit(uart: bytearray, seconds: float) -> dict:
    return {'ok': False, 'error': 'The ESP32 emulator exited before the observation window ended.',
            'data': _observation(uart, seconds, 'emulator_exited')}


async def _run(folder: Path, library: Path, roms: Path, seconds: float) -> dict:
    # A clean environment prevents ambient worker secrets/config from reaching
    # native code. Allow only the operator's native dependency search path.
    env = {'LC_ALL': 'C', 'HOME': str(folder), 'TMPDIR': str(folder), 'MALLOC_ARENA_MAX': '2'}
    if 'LD_LIBRARY_PATH' in os.environ:
        env['LD_LIBRARY_PATH'] = os.environ['LD_LIBRARY_PATH']
    spawn = asyncio.create_task(asyncio.create_subprocess_exec(
        sys.executable, '-I', '-S', '-c', _RUNNER, str(library), str(roms), str(os.getpid()),
        cwd=folder, env=env, start_new_session=True, close_fds=True, limit=4096,
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    ))
    uart = bytearray()
    ready = False
    stop_reason = 'wall_time_limit'
    try:
        async with asyncio.timeout(seconds):
            proc = await asyncio.shield(spawn)
            status = await proc.stderr.read(1)
            if status == b'S':
                return {'ok': False, 'error': 'ESP32 worker could not enable its Linux process limits and network filter.'}
            if status != b'R':
                return {'ok': False, 'error': 'PICSimLab failed to initialize; verify the native library, dependencies and ROMs.'}
            ready = True
            while True:
                chunk = await proc.stdout.read(min(4096, _MAX_UART + 1 - len(uart)))
                if not chunk:
                    return _early_exit(uart, seconds)
                uart.extend(chunk)
                if len(uart) > _MAX_UART:
                    stop_reason = 'uart_output_limit'
                    break
    except TimeoutError:
        if not ready:
            return {'ok': False, 'error': 'PICSimLab did not initialize before the wall-time limit.'}
        if proc.returncode is not None:
            return _early_exit(uart, seconds)
    finally:
        # A cancellation can arrive before spawn returns. Keep ownership of the
        # launch and reap even under repeated cancellation before removing files.
        cleanup = asyncio.create_task(_reap(spawn))
        cancelled = False
        while not cleanup.done():
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                cancelled = True
        cleanup.result()
        if cancelled:
            raise asyncio.CancelledError
    return {'ok': True, 'data': _observation(uart, seconds, stop_reason)}


async def simulate_firmware(board_kind: str, firmware_b64: str, duration_seconds: float) -> dict:
    """Run a wall-clock-bounded, input-free UART0 observation on classic ESP32."""
    if board_kind != 'esp32':
        return {'ok': False, 'error': 'Server UART smoke testing supports classic ESP32 only.'}
    if (type(duration_seconds) not in (int, float) or not 0 < duration_seconds <= _MAX_SECONDS
            or not math.isfinite(duration_seconds)):
        return {'ok': False, 'error': 'Duration must be a finite number greater than 0 and at most 15 seconds.'}
    if sys.platform != 'linux':
        return {'ok': False, 'error': 'Server UART smoke testing requires a dedicated Linux worker.'}
    if not _SLOT.acquire(blocking=False):
        return {'ok': False, 'error': 'The dedicated ESP32 simulation worker is busy.'}
    try:
        flash = _merged_flash(firmware_b64)
        found = lib_xtensa_path()
        if not found:
            return {'ok': False, 'error': 'PICSimLab libqemu-xtensa is not installed on this worker.'}
        library = Path(found).absolute()
        roms = next((directory for directory in (library.parent, library.parent / 'fw')
                     if all((directory / name).is_file() for name in
                            ('esp32-v3-rom.bin', 'esp32-v3-rom-app.bin'))), None)
        if roms is None:
            return {'ok': False, 'error': 'Classic ESP32 PICSimLab ROM files are missing on this worker.'}
        with tempfile.TemporaryDirectory(prefix='ai-esp32-') as folder:
            work = Path(folder)
            (work / 'flash.bin').write_bytes(flash)
            del flash
            return await _run(work, library, roms, float(duration_seconds))
    except ValueError as exc:
        return {'ok': False, 'error': str(exc)}
    except OSError:
        return {'ok': False, 'error': 'The dedicated ESP32 simulation runtime could not be started or cleaned up.'}
    finally:
        _SLOT.release()
