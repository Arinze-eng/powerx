"""Helpers for ESP32 flash images shared between the in-process bridge and
the subprocess worker.

The ESP-IDF compiler in `espidf_compiler.py` builds a full 4 MB merged flash
image and then **trims the trailing 0xFF padding** before serializing the
binary into the JSON compile response (issue #101 — sending the full 4 MB
gave a ~5.5 MB base64 string that nginx / Cloudflare would buffer-fail with
"No response from server"). The frontend stores the trimmed bytes; this
module re-pads them on the receiving side just before QEMU attaches the
image as an MTD drive — QEMU rejects flash sizes that aren't a power-of-2
megabyte (2 / 4 / 8 / 16 MB).

This is a lossless round trip: bytes after `last_used` in the compiler's
merge are 0xFF by construction, so trim → pad reproduces the original
image byte-for-byte.
"""

from __future__ import annotations

import re

# Sizes QEMU's esp32-picsimlab MTD layer accepts. ESP32 / S3 / C3 builds
# all default to 4 MB (CONFIG_ESPTOOLPY_FLASHSIZE_4MB). We only ever
# round UP — never down.
_VALID_FLASH_SIZES = [s * 1024 * 1024 for s in (2, 4, 8, 16)]
_MIN_FLASH_BYTES = 4 * 1024 * 1024
_MIB = 1024 * 1024
# Classic ESP32 (LX6) second-stage bootloader header; see esp32_bootloader_offset.
_BOOTLOADER_OFFSET = 0x1000


# Bootloader offsets an ESP32 image can carry: classic ESP32 and S2 boot from
# 0x1000, S3 / C3 / C6 / H2 from 0x0. A merged image has 0xFF at the other one.
_BOOTLOADER_OFFSETS = (_BOOTLOADER_OFFSET, 0x0)


def declared_flash_size(fw_bytes: bytes) -> int:
    """Flash size in bytes that the bootloader image header declares, or 0.

    Byte 3 of the esp_image_header (magic 0xE9 at the bootloader offset) carries
    the flash size in its high nibble: 0..4 mean 1, 2, 4, 8, 16 MB. QEMU's flash
    probe compares the drive size with this declaration and aborts when the drive
    is smaller: "Detected size(4096k) smaller than the size in the binary image
    header(8192k)". The header sits at 0x1000 on classic ESP32 and at 0x0 on S3,
    C3, C6 and H2, so both are checked.
    """
    for offset in _BOOTLOADER_OFFSETS:
        if len(fw_bytes) < offset + 24 or fw_bytes[offset] != 0xE9:
            continue
        code = fw_bytes[offset + 3] >> 4
        if code <= 4:
            return _MIB << code
    return 0


def pad_to_flash_size(fw_bytes: bytes) -> bytes:
    """Pad `fw_bytes` with 0xFF up to the flash size QEMU must see.

    The drive is at least 4 MB and at least the size the bootloader header
    declares, so an 8 MB or 16 MB build is not attached as a smaller drive.
    Returns the input unchanged when it's already at or above that size.
    Raises `ValueError` if the firmware exceeds the largest size we accept
    (16 MB) — at that point something is wrong with the upstream merge.
    """
    floor = max(len(fw_bytes), _MIN_FLASH_BYTES, declared_flash_size(fw_bytes))
    target = next((s for s in _VALID_FLASH_SIZES if s >= floor), None)
    if target is None:
        raise ValueError(
            f'ESP32 firmware too large for QEMU: {len(fw_bytes)} bytes (max 16 MB)'
        )
    if len(fw_bytes) >= target:
        return fw_bytes
    return fw_bytes + b'\xff' * (target - len(fw_bytes))


_MICROPYTHON_BANNER = re.compile(rb'MicroPython v\d+\.\d+')


def firmware_is_micropython(image: bytes) -> bool:
    """True when a flash image carries a MicroPython app.

    The REPL banner ("MicroPython v1.28.0 on 2026-04-06; ...") is a string
    literal in every build's .rodata, so its prefix is the signature. The
    `esp_app_desc_t` every ESP-IDF app carries would be the principled place
    to look, but MicroPython builds leave its `version` and `project_name`
    fields all zeros (checked against ESP32_GENERIC v1.28.0: only `time`,
    `date` and `idf_ver` are filled in), so it says nothing there.
    """
    return _MICROPYTHON_BANNER.search(image) is not None
