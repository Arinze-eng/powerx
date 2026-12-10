"""ESP32 flash layout and the GitHub builder's program fields.

- The bootloader offset per chip: S3/C3/C6/H2 boot from 0x0, ESP32 and S2 from
  0x1000. An S3 image merged with the bootloader at 0x1000 fails in QEMU with
  "invalid header" (checked against Espressif QEMU, esp-develop-9.2.2).
- The QEMU subprocess path pads a trimmed image to a size QEMU accepts.
- CompileResponse keeps program_runner / program_error from the builder.
"""

import base64

import pytest

from app.services.arduino_cli import esp32_bootloader_offset
from app.services.esp32_flash_image import pad_to_flash_size
from app.services.esp_qemu_manager import flash_image_bytes


@pytest.mark.parametrize("fqbn", [
    "esp32:esp32:esp32",
    "esp32:esp32:nodemcu-32s",
    "esp32:esp32:esp32s2",
    "esp32:esp32:lolin_s2_mini",
])
def test_xtensa_esp32_and_s2_boot_from_0x1000(fqbn):
    assert esp32_bootloader_offset(fqbn) == 0x1000


@pytest.mark.parametrize("fqbn", [
    "esp32:esp32:esp32s3",
    "esp32:esp32:esp32s3:CDCOnBoot=cdc",
    "esp32:esp32:esp32c3",
    "esp32:esp32:xiao-esp32-c3",
    "esp32:esp32:esp32c6",
    "esp32:esp32:esp32h2",
])
def test_s3_c3_c6_h2_boot_from_0x0(fqbn):
    assert esp32_bootloader_offset(fqbn) == 0x0


def test_bare_variant_without_fqbn_separators_defaults_to_0x1000():
    assert esp32_bootloader_offset("esp32") == 0x1000


def test_flash_image_bytes_pads_a_trimmed_image_to_4mb():
    raw = b"\x01\x02\x03" * 1000
    trimmed = base64.b64encode(raw).decode()
    out = flash_image_bytes(trimmed)
    assert len(out) == 4 * 1024 * 1024
    assert out[: len(raw)] == raw
    assert set(out[len(raw):]) == {0xFF}


def test_flash_image_bytes_matches_pad_to_flash_size():
    raw = bytes(range(256)) * 300
    assert flash_image_bytes(base64.b64encode(raw).decode()) == pad_to_flash_size(raw)


def test_compile_response_keeps_program_runner_and_error():
    from app.api.routes.compile import CompileResponse

    resp = CompileResponse(
        success=True,
        stdout="",
        stderr="",
        program_runner="qemu-espressif",
        program_error="QEMU boot did not reach the loop",
    )
    dumped = resp.model_dump()
    assert dumped["program_runner"] == "qemu-espressif"
    assert dumped["program_error"] == "QEMU boot did not reach the loop"


def test_compile_response_program_fields_default_to_none_and_accept_builder_dict():
    from app.api.routes.compile import CompileResponse

    bare = CompileResponse(success=True, stdout="", stderr="")
    assert bare.program_runner is None and bare.program_error is None

    # The GitHub path builds the response straight from the builder's dict.
    result = {
        "success": True,
        "stdout": "build ok",
        "stderr": "",
        "program_stdout": "POWERX_QEMU_LOOP_OK\n",
        "program_exit": 124,
        "program_runner": "qemu-espressif",
        "program_error": None,
    }
    built = CompileResponse(**result)
    assert built.program_stdout == "POWERX_QEMU_LOOP_OK\n"
    assert built.program_runner == "qemu-espressif"
    assert built.program_error is None
