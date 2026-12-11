"""The desktop ESP32 upload path: chip selection, image sanity and the
esptool command line.

The behaviour these pin is what arduino-cli could not do: `upload -i <one
file>` on an esp32:esp32 FQBN looks for `{build.path}/sketch.ino.bootloader.bin`
and friends, which do not exist when only one uploaded file was handed over.
So the merged image is written in a single esptool pass instead, and these
tests keep the offsets and the chip table honest.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services import esp32_upload as up  # noqa: E402


# ---- chip selection -----------------------------------------------------------


@pytest.mark.parametrize(
    "fqbn,chip",
    [
        ("esp32:esp32:esp32", "esp32"),
        ("esp32:esp32:esp32da", "esp32"),
        ("esp32:esp32:esp32-cam", "esp32"),
        ("esp32:esp32:esp32s3", "esp32s3"),
        ("esp32:esp32:esp32s2", "esp32s2"),
        ("esp32:esp32:esp32-c3", "esp32c3"),
        ("esp32:esp32:esp32c6", "esp32c6"),
        ("esp32:esp32:esp32h2", "esp32h2"),
        ("esp32:esp32:arduino-nano-esp32", "esp32s3"),
        # Menu options after the board id must not confuse the lookup.
        ("esp32:esp32:esp32s3:FlashSize=16M,PSRAM=opi", "esp32s3"),
    ],
)
def test_chip_for_fqbn(fqbn: str, chip: str) -> None:
    assert up.chip_for_fqbn(fqbn) == chip


def test_chip_for_unknown_board_id_falls_back_to_the_family_then_classic() -> None:
    # A vendor board id that still names its family.
    assert up.chip_for_fqbn("esp32:esp32:my-esp32c3-board") == "esp32c3"
    # Nothing recognisable: the classic chip, never a wrong family.
    assert up.chip_for_fqbn("esp32:esp32:something-else") == "esp32"


def test_bootloader_offset_is_family_specific() -> None:
    # Classic ESP32 and S2 boot from 0x1000; S3 / C3 / C6 / H2 from 0x0. This
    # has to agree with esp32_flash_image._BOOTLOADER_OFFSETS and the frontend.
    assert up.bootloader_offset_for_chip("esp32") == 0x1000
    assert up.bootloader_offset_for_chip("esp32s2") == 0x1000
    for riscv_or_s3 in ("esp32s3", "esp32c3", "esp32c6", "esp32h2"):
        assert up.bootloader_offset_for_chip(riscv_or_s3) == 0x0


# ---- image sanity ------------------------------------------------------------


def _merged_image(chip: str = "esp32", app: bool = True) -> bytes:
    """A minimal flash image with the headers a real merge puts in place."""
    size = 0x20000
    image = bytearray(b"\xff" * size)
    boot = up.bootloader_offset_for_chip(chip)
    image[boot] = 0xE9  # esp_image_header magic
    image[up.PARTITION_TABLE_OFFSET] = 0xAA
    image[up.PARTITION_TABLE_OFFSET + 1] = 0x50
    if app:
        image[up.APP_OFFSET] = 0xE9
    return bytes(image)


def test_a_merged_image_is_recognised_for_every_family() -> None:
    for chip in ("esp32", "esp32s2", "esp32s3", "esp32c3", "esp32c6", "esp32h2"):
        assert up.image_looks_merged(_merged_image(chip)) is True, chip


def test_an_app_only_bin_is_rejected() -> None:
    # What `arduino-cli compile` leaves in sketch.ino.bin: the app image alone.
    app_only = bytes([0xE9, 0x03, 0x02, 0x30]) + b"\xff" * 0x100
    assert up.image_looks_merged(app_only) is False


def test_an_empty_payload_is_rejected() -> None:
    assert up.image_looks_merged(b"") is False


# ---- otadata (boot_app0) -----------------------------------------------------


def test_boot_app0_is_written_into_the_otadata_slice(tmp_path: Path, monkeypatch) -> None:
    payload = bytes(range(0x00, 0x40))  # 0x2000-byte file in reality; shape is what matters
    core = tmp_path / "boot_app0.bin"
    core.write_bytes(payload)
    monkeypatch.setattr(up, "find_boot_app0", lambda chip, data_dir=None: core)

    image = _merged_image()
    out = up.apply_boot_app0(image, "esp32")

    assert out[up.OTA_DATA_OFFSET:up.OTA_DATA_OFFSET + len(payload)] == payload
    # Everything outside the slice is untouched.
    assert out[up.PARTITION_TABLE_OFFSET] == 0xAA
    assert out[up.APP_OFFSET] == 0xE9
    assert len(out) == len(image)


def test_an_image_that_already_has_otadata_is_left_alone(tmp_path: Path, monkeypatch) -> None:
    core = tmp_path / "boot_app0.bin"
    core.write_bytes(b"\x01" * 0x100)
    monkeypatch.setattr(up, "find_boot_app0", lambda chip, data_dir=None: core)

    image = bytearray(_merged_image())
    image[up.OTA_DATA_OFFSET] = 0x00  # something is already there
    out = up.apply_boot_app0(bytes(image), "esp32")
    assert out == bytes(image)


def test_a_short_image_is_padded_to_reach_the_otadata_slice(tmp_path: Path, monkeypatch) -> None:
    core = tmp_path / "boot_app0.bin"
    core.write_bytes(b"\x02" * 0x40)
    monkeypatch.setattr(up, "find_boot_app0", lambda chip, data_dir=None: core)

    short = b"\xff" * 0x100  # ends well before 0xE000
    out = up.apply_boot_app0(short, "esp32")
    assert len(out) == up.OTA_DATA_OFFSET + 0x40
    assert out[up.OTA_DATA_OFFSET:] == b"\x02" * 0x40


def test_a_missing_boot_app0_leaves_the_image_alone(monkeypatch) -> None:
    monkeypatch.setattr(up, "find_boot_app0", lambda chip, data_dir=None: None)
    image = _merged_image()
    assert up.apply_boot_app0(image, "esp32") is image


# ---- esptool command line ----------------------------------------------------


def test_the_command_writes_the_merged_image_from_offset_zero() -> None:
    cmd = up.build_command(["esptool"], "esp32s3", "/dev/ttyACM0", Path("/tmp/img.bin"))
    joined = " ".join(cmd)
    assert "--chip esp32s3" in joined
    assert "--port /dev/ttyACM0" in joined
    assert "--before default_reset" in joined
    assert "--after hard_reset" in joined
    assert cmd[-2:] == ["0x0", "/tmp/img.bin"]
    assert "--erase-all" not in cmd


def test_erase_all_is_only_passed_when_asked() -> None:
    cmd = up.build_command(["esptool"], "esp32", "COM4", Path("/tmp/i.bin"), erase_all=True)
    assert "--erase-all" in cmd


def test_flash_mode_and_frequency_are_kept_not_forced() -> None:
    cmd = up.build_command(["esptool"], "esp32", "COM4", Path("/tmp/i.bin"))
    joined = " ".join(cmd)
    assert "--flash_mode keep" in joined
    assert "--flash_freq keep" in joined
    assert "--flash_size detect" in joined
    assert "-z" in cmd


# ---- progress ----------------------------------------------------------------


@pytest.mark.parametrize(
    "line,expected",
    [
        ("Writing at 0x00010000... (42 %)", 0.42),
        ("Writing at 0x00000000... (100 %)", 1.0),
        ("Connecting....", None),
        ("Chip is ESP32-S3 (QFN56) (revision v0.2)", None),
    ],
)
def test_progress_is_read_from_esptool_lines(line: str, expected: float | None) -> None:
    assert up.progress_from_line(line) == expected


# ---- esptool discovery -------------------------------------------------------


def test_an_explicit_esptool_bin_is_preferred(tmp_path: Path, monkeypatch) -> None:
    fake = tmp_path / "esptool"
    fake.write_text("#!/bin/sh\nexit 0\n")
    fake.chmod(0o755)
    monkeypatch.setenv("ESPTOOL_BIN", str(fake))
    assert up.resolve_esptool() == [str(fake)]


def test_no_esptool_anywhere_resolves_to_none(monkeypatch, tmp_path: Path) -> None:
    """An unreadable or absent install must mean "no esptool", never a crash."""
    monkeypatch.delenv("ESPTOOL_BIN", raising=False)
    monkeypatch.delenv("IDF_PYTHON_ENV_PATH", raising=False)
    monkeypatch.delenv("IDF_TOOLS_PATH", raising=False)
    monkeypatch.delenv("ARDUINO_DIRECTORIES_DATA", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(up.shutil, "which", lambda name: None)
    monkeypatch.setattr(up.sysconfig, "get_path", lambda name: str(tmp_path / "nope"))
    # Make the in-interpreter import fail even where esptool is installed.
    monkeypatch.setitem(sys.modules, "esptool", None)

    assert list(up._esptool_candidates()) == []
    assert up.resolve_esptool() is None


def test_an_unreadable_data_dir_is_skipped_not_fatal(tmp_path: Path, monkeypatch) -> None:
    """A root-owned ~/.arduino15 must not break discovery for another user."""
    monkeypatch.setenv("HOME", str(tmp_path))
    locked = tmp_path / ".arduino15"
    locked.mkdir()
    (locked / "packages").mkdir()

    def deny(path: Path):
        raise PermissionError(13, "Permission denied", str(path))

    monkeypatch.setattr(up.Path, "is_dir", lambda self: (_ for _ in ()).throw(PermissionError(13, "denied", str(self))))
    # Discovery still returns (possibly empty) without raising.
    assert isinstance(list(up._esptool_candidates()), list)