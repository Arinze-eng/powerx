"""Flashing an ESP32 over esptool, instead of `arduino-cli upload`.

Why not arduino-cli
-------------------
`arduino-cli upload -i <file>` hands ONE file to the core's upload pattern.
The esp32 core's pattern (tools.esptool_py.upload.pattern in its platform.txt)
writes four things and reads the other filenames from the build directory:

    esptool --chip {build.mcu} ... write_flash -z
        0xe000 "{runtime.platform.path}/tools/partitions/boot_app0.bin"
        0x1000 "{build.path}/{build.project_name}.bootloader.bin"
        0x10000 "{build.path}/{build.project_name}.bin"
        0x8000 "{build.path}/{build.project_name}.partitions.bin"

With `-i` those `{build.path}` paths do not exist, so the pattern stops at
`FileNotFoundError: ...sketch.ino.bootloader.bin` (the reported failure mode in
arduino-cli discussions of this flag). Passing the *merged* image instead fails
differently: the merge already contains bootloader + partitions + app, and the
pattern would write it to 0x10000 on top of the app - plus boot_app0 at 0xe000
out of a stale build dir. Neither reaches the board correctly.

So: the merged image the compile step already produces is written in one pass,
exactly as the ESP32 core does it (same offsets, same chip table), and the
ota_data (boot_app0) slice is filled in from the core's own file when it can be
found - an image built without it still has the erase-state 0xFF there, which
is what a factory-fresh board has, and otadata falls back to the factory app.

The uploader never needs a pyserial: esptool's ELF2 image goes to a STUB that
brings up a serial port by itself. The legacy one uses pyserial.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import sysconfig
from pathlib import Path
from typing import Iterable

# ESP32 flash layout, from the esp32 core's platform.txt / partitions docs.
OTA_DATA_OFFSET = 0xE000
PARTITION_TABLE_OFFSET = 0x8000
APP_OFFSET = 0x10000
# Classic ESP32 and S2 put the 2nd-stage bootloader at 0x1000; S3 / C3 / C6 / H2
# at 0x0. Must match esp32_flash_image._BOOTLOADER_OFFSETS and the frontend's
# esp32Upload/image.ts.
BOOTLOADER_OFFSETS = (0x1000, 0x0)

# esptool's --chip values per FQBN menu option, as the core's platform.txt
# passes {build.mcu}. Kept explicit: guessing from the FQBN suffix silently
# picks the wrong chip for the many variants (esp32-s3-devkitc-1, etc.).
_CHIP_BY_BOARD_ID = {
    'esp32': 'esp32',
    'esp32da': 'esp32',
    'esp32-cam': 'esp32',
    'esp32-s2': 'esp32s2',
    'esp32-s2-kaluga': 'esp32s2',
    'esp32-s3': 'esp32s3',
    'esp32-s3-devkitc-1': 'esp32s3',
    'esp32-c3': 'esp32c3',
    'esp32-c6': 'esp32c6',
    'esp32-h2': 'esp32h2',
    'arduino-nano-esp32': 'esp32s3',
}

# Chip families whose bootloader lives at 0x0 (RISC-V / S3 and later).
_BOOT_AT_ZERO = ('esp32s3', 'esp32c3', 'esp32c6', 'esp32h2')


def chip_for_fqbn(fqbn: str) -> str:
    """esptool --chip value for an esp32:esp32:<board-id>[:...] FQBN.

    Falls back to reading the board id's family prefix when the exact id is
    not in the table, and finally to 'esp32' (the classic chip).
    """
    parts = fqbn.split(':')
    board_id = parts[2] if len(parts) > 2 else ''
    known = _CHIP_BY_BOARD_ID.get(board_id)
    if known:
        return known
    lowered = board_id.lower()
    for family, chip in (
        ('esp32s3', 'esp32s3'),
        ('esp32s2', 'esp32s2'),
        ('esp32c6', 'esp32c6'),
        ('esp32c3', 'esp32c3'),
        ('esp32h2', 'esp32h2'),
    ):
        if family in lowered:
            return chip
    return 'esp32'


def bootloader_offset_for_chip(chip: str) -> int:
    return 0x0 if chip in _BOOT_AT_ZERO else 0x1000


def image_looks_merged(image: bytes) -> bool:
    """True when `image` carries the bootloader or partition table, not just the app.

    An app-only .bin starts with the esp_image_header magic 0xE9 at offset 0.
    A merged image has the real headers at the bootloader / partition-table
    offsets instead. Flashing an app-only file at 0x0 would overwrite the
    bootloader and brick the boot, so the two are never mixed up.

    The offset-0 bootloader (S3/C3/C6/H2) is deliberately NOT used as the
    marker: an app-only image also starts with 0xE9 there, so it would read as
    merged. The partition table and the app header are unambiguous instead.
    """
    if not image:
        return False
    has_partition_table = (
        len(image) > PARTITION_TABLE_OFFSET + 1
        and image[PARTITION_TABLE_OFFSET] == 0xAA
        and image[PARTITION_TABLE_OFFSET + 1] == 0x50
    )
    has_app = len(image) > APP_OFFSET and image[APP_OFFSET] == 0xE9
    has_classic_boot = len(image) > 0x1000 and image[0x1000] == 0xE9
    # A flash image starts erased (0xFF) at 0; an app image starts with 0xE9.
    starts_erased = image[0] != 0xE9
    return has_partition_table or has_app or has_classic_boot or starts_erased


def _safe_dirs(root: Path, suffix: tuple[str, ...]) -> list[Path]:
    """Entries under `root/suffix`, newest first; [] when it cannot be read.

    A data directory the process may not read (a root-owned ~/.arduino15 while
    running as another user) must not break the upload: the next candidate is
    tried instead.
    """
    path = root.joinpath(*suffix)
    try:
        if not path.is_dir():
            return []
        return sorted(path.iterdir(), reverse=True)
    except (OSError, PermissionError):
        return []


def _safe_is_file(path: Path) -> bool:
    try:
        return path.is_file()
    except (OSError, PermissionError):
        return False


def _esptool_candidates() -> Iterable[list[str]]:
    """Ways to run esptool, most specific first."""
    explicit = os.environ.get('ESPTOOL_BIN', '').strip()
    if explicit and _safe_is_file(Path(explicit)):
        yield [explicit]

    # ESP-IDF's venv (the toolchain image installs esptool there).
    for env_name, relative in (
        ('IDF_PYTHON_ENV_PATH', 'bin/python'),
        ('IDF_TOOLS_PATH', 'python_env/idf5.5_py3.11_env/bin/python'),
    ):
        base = os.environ.get(env_name, '').strip()
        if not base:
            continue
        python = Path(base) / relative
        if _safe_is_file(python):
            yield [str(python), '-m', 'esptool']

    # A module install in this interpreter (pip install esptool).
    try:
        import esptool  # noqa: F401

        yield [sys.executable, '-m', 'esptool']
    except Exception:  # noqa: BLE001 - any import failure just means "not here"
        pass

    # The arduino core ships its own esptool binary under the data dir.
    data_dir = os.environ.get('ARDUINO_DIRECTORIES_DATA', '').strip()
    roots = [Path(data_dir)] if data_dir else []
    roots.append(Path.home() / '.arduino15')
    roots.append(Path('/root/.arduino15'))
    for root in roots:
        for version in _safe_dirs(root, ('packages', 'esp32', 'tools', 'esptool_py')):
            for exe in ('esptool', 'esptool.py', 'esptool.exe'):
                candidate = version / exe
                if _safe_is_file(candidate):
                    yield [str(candidate)]

    on_path = shutil.which('esptool') or shutil.which('esptool.py')
    if on_path:
        yield [on_path]

    # Last resort: the venv the backend itself runs in may have it.
    scripts = sysconfig.get_path('scripts')
    if scripts:
        for exe in ('esptool', 'esptool.py'):
            candidate = Path(scripts) / exe
            if _safe_is_file(candidate):
                yield [str(candidate)]


def resolve_esptool() -> list[str] | None:
    """The command prefix that runs esptool, or None when it is not installed."""
    for candidate in _esptool_candidates():
        try:
            result = subprocess.run(
                [*candidate, 'version'],
                capture_output=True,
                timeout=20,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            continue
        if result.returncode == 0:
            return candidate
    return None


def find_boot_app0(chip: str, data_dir: str | None = None) -> Path | None:
    """The core's tools/partitions/boot_app0.bin for `chip`, when installed.

    Its content is the same otadata pair for every ESP32 family, so the first
    copy found is used. Absent is fine: the image already has 0xFF there.
    """
    roots: list[Path] = []
    if data_dir:
        roots.append(Path(data_dir))
    env_dir = os.environ.get('ARDUINO_DIRECTORIES_DATA', '').strip()
    if env_dir:
        roots.append(Path(env_dir))
    roots.extend([Path.home() / '.arduino15', Path('/root/.arduino15')])
    for root in roots:
        for version in _safe_dirs(root, ('packages', 'esp32', 'hardware', 'esp32')):
            candidate = version / 'tools' / 'partitions' / 'boot_app0.bin'
            if _safe_is_file(candidate):
                return candidate
    return None


def apply_boot_app0(image: bytes, chip: str, data_dir: str | None = None) -> bytes:
    """Fill the otadata slice from the core's boot_app0.bin, when available.

    Skipped when the slice already holds data: a caller that merged its own
    otadata knows better than we do. A flash image shorter than the slice is
    padded, never truncated.
    """
    source = find_boot_app0(chip, data_dir)
    if source is None:
        return image
    try:
        payload = source.read_bytes()
    except OSError:
        return image
    end = OTA_DATA_OFFSET + len(payload)
    current = image[OTA_DATA_OFFSET:end]
    if current and current != b'\xff' * len(current):
        return image
    padded = bytearray(image)
    if len(padded) < end:
        padded.extend(b'\xff' * (end - len(padded)))
    padded[OTA_DATA_OFFSET:end] = payload
    return bytes(padded)


def build_command(
    esptool: list[str],
    chip: str,
    port: str,
    image_path: Path,
    *,
    baud: int = 460800,
    erase_all: bool = False,
) -> list[str]:
    """The esptool command line that writes the merged image.

    -z compresses; --flash_size detect keeps whatever the header says;
    'keep' for mode/freq matches the merge the compile step already made.
    """
    cmd = [
        *esptool,
        '--chip', chip,
        '--port', port,
        '--baud', str(baud),
        '--before', 'default_reset',
        '--after', 'hard_reset',
        'write_flash',
        '-z',
        '--flash_mode', 'keep',
        '--flash_freq', 'keep',
        '--flash_size', 'detect',
    ]
    if erase_all:
        cmd.append('--erase-all')
    # One pass: the image is already laid out from 0, so a single offset works
    # for every family (the merge put the bootloader at the right place).
    cmd.extend(['0x0', str(image_path)])
    return cmd


_PROGRESS = re.compile(r'\((\d+)\s*%\)')


def progress_from_line(line: str) -> float | None:
    """0-1 from an esptool progress line, or None when the line carries none."""
    match = _PROGRESS.search(line)
    if not match:
        return None
    try:
        return max(0.0, min(1.0, int(match.group(1)) / 100.0))
    except ValueError:  # pragma: no cover - regex only yields digits
        return None