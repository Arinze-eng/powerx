"""The QEMU flash drive must be at least the size the bootloader header declares.

A compile trims trailing 0xFF. With Flash Size 8 MB or 16 MB the bootloader header
declares that size, and attaching a 4 MB drive makes QEMU's flash probe abort with
"Detected size(4096k) smaller than the size in the binary image header(8192k)".
"""

import pytest

from app.services.esp32_flash_image import declared_flash_size, pad_to_flash_size
from app.services.esp_qemu_manager import flash_image_bytes

MIB = 1024 * 1024


def _image(size_code: int, app_bytes: int = 0x40000) -> bytes:
    """Trimmed-looking merged image: bootloader header at 0x1000, app at 0x10000."""
    flash = bytearray(b'\xff' * 0x10000)
    header = bytearray(24)
    header[0] = 0xE9
    header[1] = 1
    header[2] = 0x02  # DIO
    header[3] = (size_code << 4) | 0x0F
    flash[0x1000:0x1000 + 24] = header
    flash[0x8000:0x8020] = b'\xaa' * 0x20
    flash += b'\x42' * app_bytes
    return bytes(flash)


@pytest.mark.parametrize("size_code, size", [(2, 4 * MIB), (3, 8 * MIB), (4, 16 * MIB)])
def test_declared_size_is_read_from_bootloader_header(size_code, size):
    assert declared_flash_size(_image(size_code)) == size


def test_no_header_declares_nothing():
    assert declared_flash_size(bytes(range(256)) * 300) == 0
    assert declared_flash_size(b'') == 0


@pytest.mark.parametrize("size_code, size", [(2, 4 * MIB), (3, 8 * MIB), (4, 16 * MIB)])
def test_trimmed_image_pads_to_declared_size(size_code, size):
    trimmed = _image(size_code).rstrip(b'\xff')
    padded = pad_to_flash_size(trimmed)
    assert len(padded) == size
    assert padded[:len(trimmed)] == trimmed
    assert padded[0x1000] == 0xE9 and padded[0x1003] >> 4 == size_code


def test_small_4mb_image_keeps_minimum_size():
    assert len(pad_to_flash_size(_image(2).rstrip(b'\xff'))) == 4 * MIB


def test_flash_image_bytes_uses_declared_size():
    import base64
    trimmed = _image(3).rstrip(b'\xff')
    assert len(flash_image_bytes(base64.b64encode(trimmed).decode())) == 8 * MIB


def test_micropython_style_headerless_bytes_still_pad_to_4mb():
    assert len(pad_to_flash_size(b'\x01' * (3 * MIB))) == 4 * MIB



def _s3_image(size_code: int, app_bytes: int = 0x40000) -> bytes:
    """S3 / C3 / C6 / H2 layout: bootloader header at 0x0, app at 0x10000."""
    flash = bytearray(b'\xff' * 0x10000)
    header = bytearray(24)
    header[0] = 0xE9
    header[1] = 1
    header[2] = 0x02
    header[3] = (size_code << 4) | 0x0F
    flash[0x0:0x18] = header
    flash += b'\x42' * app_bytes
    return bytes(flash)


@pytest.mark.parametrize("size_code, size", [(2, 4 * MIB), (3, 8 * MIB), (4, 16 * MIB)])
def test_s3_header_at_offset_zero_is_honoured(size_code, size):
    trimmed = _s3_image(size_code).rstrip(b'\xff')
    assert declared_flash_size(trimmed) == size
    padded = pad_to_flash_size(trimmed)
    assert len(padded) == size
    assert padded[:len(trimmed)] == trimmed
