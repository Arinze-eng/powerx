from pathlib import Path


WORKFLOW = Path(__file__).parents[2] / ".github" / "workflows" / "esp32-browser-compile.yml"


def merge_classic_esp32(bootloader: bytes, partitions: bytes, app: bytes) -> bytes:
    """Mirror the workflow contract for a 4 MB classic ESP32 image."""
    flash = bytearray(b"\xff" * (4 * 1024 * 1024))
    for offset, payload in ((0x1000, bootloader), (0x8000, partitions), (0x10000, app)):
        flash[offset : offset + len(payload)] = payload
    return bytes(flash)


def test_workflow_assembles_all_arduino_esp32_flash_parts():
    workflow = WORKFLOW.read_text()

    assert "**/*.bootloader.bin" in workflow
    assert "**/*.partitions.bin" in workflow
    assert "0x8000" in workflow
    assert "0x10000" in workflow
    assert "bootloader, partition table, and application binaries" in workflow
    assert "'arduino'" in workflow
    assert "root_sketches[0].rename(sketch / 'powerx-sketch.ino')" in workflow


def test_classic_image_places_boot_partition_and_app_and_erases_coredump_region():
    bootloader = bytes([0xE9, 1, 0, 0x20]) + b"BOOT"
    partitions = b"PARTITIONS"
    app = b"APP_IMAGE_WITH_SETUP_AND_GPIO2_BLINK"

    image = merge_classic_esp32(bootloader, partitions, app)

    assert len(image) == 4 * 1024 * 1024
    assert image[0x1000 : 0x1000 + len(bootloader)] == bootloader
    assert image[0x8000 : 0x8000 + len(partitions)] == partitions
    assert image[0x10000 : 0x10000 + len(app)] == app
    # The coredump partition is near the end of the default 4 MB layout. It
    # must remain erased; writing the app-only artifact cannot initialize it.
    assert image[0x3F0000 : 0x400000] == b"\xff" * 0x10000


def test_workflow_does_not_exclude_only_named_bootloader_files():
    workflow = WORKFLOW.read_text()

    # The Arduino core prefixes these files with the sketch name, so matching
    # only bootloader.bin/partitions.bin would accidentally package them.
    assert "'bootloader' not in p.name" in workflow
    assert "'partitions' not in p.name" in workflow


def test_ai_uses_powerx_sketch_entrypoint_for_esp32():
    root = WORKFLOW.parents[2]
    store = (root / 'backend/app/ai/store.py').read_text()
    routes = (root / 'backend/app/ai/routes.py').read_text()
    skill = (root / 'backend/app/ai/skills/component_skill.txt').read_text()
    snapshot = (root / 'backend/app/ai/snapshot_tools.py').read_text()
    for text in (store, routes, skill, snapshot):
        assert 'powerx-sketch.ino' in text
    assert 'never sketch.ino' in routes
    assert "else 'powerx-sketch.ino' if kind.startswith('esp32')" in snapshot


def test_ai_does_not_dismiss_esp32_boot_loops():
    root = WORKFLOW.parents[2]
    store = (root / 'backend/app/ai/store.py').read_text()
    routes = (root / 'backend/app/ai/routes.py').read_text()
    for prompt in (store, routes):
        assert 'do not call it pre-existing without evidence' in prompt
        assert 'firmware simulation' in prompt
        assert 'report exactly' in prompt
        assert 'what was' in prompt
        assert 'verified' in prompt
    assert 'do not replace' in store
    assert 'substitute electrical-only validation' in routes
