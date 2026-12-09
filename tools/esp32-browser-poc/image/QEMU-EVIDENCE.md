# Real ESP32 POC images: independent assembly and QEMU smoke test

## Result and boundaries

**Serial-marker image boots and runs setup and loop on the public Espressif QEMU 9.2.2 classic ESP32 machine.** UART0 showed `POWERX_QEMU_SETUP_OK` followed by 25 `POWERX_QEMU_LOOP_OK` lines in a 30-second run, then GNU timeout stopped QEMU (exit 124). Full transcript: `serial-qemu.log`. This image was independently assembled with esptool from an ELF genuinely compiled by the sibling POC pipeline, the official Arduino 3.1.1 SDK bootloader, and the official 3.1.1 `huge_app` partition table. The QEMU run mounted a disposable COPY of the image, not the deliverable.

The original POC Blink image was also assembled and tested: `blink-qemu.log` shows the ROM loading and entering the bootloader. Blink has no serial marker and no GPIO monitoring was performed, so its application execution and blinking are **not demonstrated** by that log. The serial test is a separately compiled sketch and demonstrates the pipeline/SDK/layout works for that sketch, not Blink GPIO behavior.

This is not a test of actual hardware, Northflank, nor the PowerX customized `libqemu-xtensa.so` / `esp32-picsimlab` runtime. Public upstream QEMU is not asserted to be the same binary as the product runtime. The inspected current `Dockerfile.standalone` uses user-supplied or gated prebuilt QEMU shared libraries; it does not identify this public executable as its exact binary. No credentials or gated download were used. Secure boot, encryption, wireless, GPIO I/O, other boards, and arbitrary sketches remain untested. The bootloader is deliberately DIO/40 MHz/4 MB; the release sdkconfig says 80 MHz and any differing production menu/options need independent reconciliation. No hardware-flash safety or broad runtime compatibility is asserted. QEMU diagnostics in a separate `-d guest_errors,unimp` run included unimplemented device accesses; they alone do not establish a failure, and serial success does not prove their effects absent.

## Exact provenance

* Arduino-ESP32 tag 3.1.1: [huge_app.csv](https://raw.githubusercontent.com/espressif/arduino-esp32/3.1.1/tools/partitions/huge_app.csv), [gen_esp32part.py](https://raw.githubusercontent.com/espressif/arduino-esp32/3.1.1/tools/gen_esp32part.py). CSV SHA256 `46c75a0243c80cae6a1a95cc28b47a29ff6c8239d370986c39332596758c17de`; generator `6b5b2348e2dfe1809df3cff27752fd9c74c60fd61958746ca3eca9d8a3dfde28`. The generator binary output verifies and decodes as `nvs@0x9000`, `otadata@0xe000`, `app0 ota_0@0x10000` size `0x300000`, `spiffs@0x310000`, `coredump@0x3f0000`. This is not a synthetic table. The table generator's MD5 is enabled by default; its own reverse conversion and verification passed.
* Official SDK archive `esp32-arduino-libs-idf-release_v5.3-cfea4f7c-v1.zip`, [Espressif release](https://github.com/espressif/esp32-arduino-lib-builder/releases/download/idf-release_v5.3/esp32-arduino-libs-idf-release_v5.3-cfea4f7c-v1.zip), SHA256 `1099291229a9be453c771c5867b8487a0266db9246b672417337b8f511d7f820`, matching the Arduino package index. Archive entry `esp32-arduino-libs/esp32/bin/bootloader_dio_40m.elf` SHA256 `afe8d0992025784331cfa9723dd70fde9bb8a025c76f68535cb5989ce537eeb0`; converted as below to `bootloader_dio_40m.arduino-3.1.1.bin`, SHA256 `1294edb6fcd0721b55aec788eaf6b8ff41d766dd2e5b4e0df4522205ae259939`. Original Arduino 3.1.1 `boards.txt` lists classic `esp32.build.flash_size=4MB`, `.flash_freq=40m`, `.flash_mode=dio`, and maps `PartitionScheme.huge_app` to `huge_app`. POC bundle references this same SDK release.
* Independent Python `esptool.py v4.9.dev3` installed under `/tmp/powerx-esptool-test`; QEMU source/release: [esp-develop-9.2.2-20261109 x86_64 GNU/Linux](https://github.com/espressif/qemu/releases/download/esp-develop-9.2.2-20261109/qemu-xtensa-softmmu-esp_develop_9.2.2_20261109-x86_64-linux-gnu.tar.xz), SHA256 `fbc3bffa9fa71192847969a627a584aabe2e86d85bed4902a096ff06c2b8a815` (matches GitHub release asset digest). Needed shared libraries were downloaded from Debian bookworm packages and extracted under `/tmp/qemu-deps` only; no system installation. The QEMU binary reports `9.2.2 (esp_develop_9.2.2_20261109)`.

## Reproduce in this sandbox

From this directory, with the unpacked bundle and dependencies still in `/tmp`:

```sh
# Real POC blink ELF and distinct serial marker ELF; run compiles separately.
node make-test-elf.cjs
node build-serial-test.cjs

# Regenerate real official table. Its Python generator is downloaded from the
# 3.1.1 upstream URL above; this is NOT the synthetic placement-only table.
python3 /tmp/gen-upstream.py huge_app.arduino-3.1.1.csv /tmp/huge.bin
python3 /tmp/gen-upstream.py /tmp/huge.bin
cmp /tmp/huge.bin huge_app.arduino-3.1.1.bin

export PYTHONPATH=/tmp/powerx-esptool-test
python3 -m esptool --chip esp32 elf2image --flash_mode dio --flash_freq 40m --flash_size 4MB -o /tmp/boot-rebuilt.bin /tmp/bootloader_dio_40m-arduino-3.1.1.elf
cmp /tmp/boot-rebuilt.bin bootloader_dio_40m.arduino-3.1.1.bin
python3 -m esptool --chip esp32 elf2image --flash_mode dio --flash_freq 40m --flash_size 4MB --elf-sha256-offset 0xb0 -o serial-test.app.bin serial-test.elf
python3 -m esptool --chip esp32 image_info serial-test.app.bin
python3 -m esptool --chip esp32 merge_bin --fill-flash-size 4MB -o serial-test.flash.bin 0x1000 bootloader_dio_40m.arduino-3.1.1.bin 0x8000 huge_app.arduino-3.1.1.bin 0x10000 serial-test.app.bin

# QEMU is run on a COPY because it may modify the image.
cp serial-test.flash.bin /tmp/serial-qemu-disposable.bin
export LD_LIBRARY_PATH=/tmp/qemu-deps/usr/lib/x86_64-linux-gnu:/tmp/qemu-deps/usr/lib/x86_64-linux-gnu/pulseaudio
timeout -k 2s 30s /tmp/qemu-esp-9.2.2/qemu/bin/qemu-system-xtensa -L /tmp/qemu-esp-9.2.2/qemu/share/qemu -nographic -machine esp32 -nic none -drive file=/tmp/serial-qemu-disposable.bin,if=mtd,format=raw -no-reboot
# Exit 124 is expected: sketch is an intentional infinite loop.
```

`build-serial-test.cjs` builds `setup(){Serial.begin(115200); Serial.println("POWERX_QEMU_SETUP_OK");}` and a loop printing `POWERX_QEMU_LOOP_OK` with `delay(1000)`. Production code is untouched. Blink follows identical commands with `.test-app.elf`, `blink.app.bin`, `blink.flash.bin`, and `make-test-elf.cjs`.

Prototype comparison: `esp32-image.ts` generated byte-identical app and merged bytes to independent esptool for **both** ELFs using the real bootloader and table, but byte equality on its own is not evidence of boot; the separate UART execution above supplies that evidence for the serial image only. The original POC utility's checks do not validate partition-table semantics.

## SHA-256 inventory

```text
f6611f08ee84ced01065324fed4cb79689ab062dd9993632b9ba09f59c301def  .test-app.elf
1294edb6fcd0721b55aec788eaf6b8ff41d766dd2e5b4e0df4522205ae259939  bootloader_dio_40m.arduino-3.1.1.bin
aaae2888c5a6a348004b5b436f47abb25ae32e72d9003902955a998eda723edd  huge_app.arduino-3.1.1.bin
eef18fde4023f36dc1d85fd3cc51eeefbfce6ea7784dfa2a008c665eff84bf5b  blink.app.bin
576fcf230e4516358311a79f0eafb5af2778056cfdb9d5283b2f462b92dcc48c  blink.flash.bin
8e9ccb997310561b426a2196c5f7558685b051db4dc896904e75afc74942ef55  serial-test.elf
c51bd177fdea22bf36f43ba07b9e037eb527ff4c80bfa83484a7981798e3f62b  serial-test.app.bin
ccc5d0d611bcb4998f31f1c65db125ef987519ced94036ffd3f59e0e6a09767b  serial-test.flash.bin
```
