# Local archive → browser-compiled firmware → public QEMU

Experimental evidence, not production support or hardware approval. On 2026-12-09, Chromium loaded a locally selected pinned compiler archive, compiled a serial-marker classic ESP32 sketch in the actual bundled Worker, and generated the ESP32 application image in browser JavaScript. Independent esptool merged that image with separately acquired matching Arduino-ESP32 3.1.1 bootloader and `huge_app` partition table. Public Espressif QEMU 9.2.2 booted the merged image and emitted `POWERX_LOCAL_SETUP_OK` once and `POWERX_LOCAL_LOOP_OK` 18 times in 20 seconds. Timeout exit 124 is expected for the infinite loop.

A separate one-sketch headless Chromium run took about 30 seconds and reached an approximate **1,161 MiB summed proportional set size (PSS)** across the Node/Chromium process tree. This includes the browser and test harness, not just incremental compiler memory; a separate raw RSS sum was about 2,068 MiB and double-counts shared pages. These are warning signs for memory-constrained devices, not Northflank server memory measurements. Mobile, concurrent users, low-memory behavior and production performance have not been tested.

A separate end-to-end run imported the full archive into OPFS, reopened its verified file snapshot, compiled from that cache, and produced a byte-identical application image; it then removed the temporary cache. That test also observed no non-GET requests to its local server.

Browser app image: 935,776 bytes, SHA-256 `32360f77e0d81a4b31ff693bff5ba092ab1fadaec296e1ee42726c3b653c53e4`; `esptool image_info` reported valid checksum and hash. The browser test observed only HTTP GETs for its page and bundled Worker, not source or archive uploads. This observation is not a sandbox guarantee: compiler scripts run with Worker origin privileges. The archive is byte-pinned but its identity, licensing and redistribution are unresolved. No external compiler binaries, bootloader, partition table or generated firmware are distributed here.

Reproduce in the provisioned test sandbox, from repository root:

```sh
SERIAL_ONLY=1 TEST_ESP32_APP_OUT=/tmp/powerx-local-browser-serial.app.bin \
  node frontend/src/services/browserEsp32/__tests__/real-local-browser.cjs
cd tools/esp32-browser-poc/image
export PYTHONPATH=/tmp/powerx-esptool-test
python3 -m esptool --chip esp32 image_info /tmp/powerx-local-browser-serial.app.bin
python3 -m esptool --chip esp32 merge_bin --fill-flash-size 4MB \
  -o /tmp/powerx-local-browser-qemu.bin \
  0x1000 bootloader_dio_40m.arduino-3.1.1.bin \
  0x8000 huge_app.arduino-3.1.1.bin \
  0x10000 /tmp/powerx-local-browser-serial.app.bin
export LD_LIBRARY_PATH=/tmp/qemu-deps/usr/lib/x86_64-linux-gnu:/tmp/qemu-deps/usr/lib/x86_64-linux-gnu/pulseaudio
timeout -k 2s 20s /tmp/qemu-esp-9.2.2/qemu/bin/qemu-system-xtensa \
  -L /tmp/qemu-esp-9.2.2/qemu/share/qemu -nographic -machine esp32 -nic none \
  -drive file=/tmp/powerx-local-browser-qemu.bin,if=mtd,format=raw -no-reboot
```

These paths are sandbox-specific and the test uses headless Chromium's `--no-sandbox` only inside the isolated test container. QEMU may modify its drive image: use a disposable copy. For bootloader, partition and QEMU asset provenance see `tools/esp32-browser-poc/image/QEMU-EVIDENCE.md`. This covers one test sketch on one classic ESP32 profile only. It does not test PowerX's custom simulator, any physical board, Wi-Fi, third-party libraries, arbitrary sketches, paid access, security features, or integration into the editor. The app image by itself is not a full merged flash image. The browser image converter and Worker remain experimental and are not connected to PowerX's main compile path.
