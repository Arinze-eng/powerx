# Boot assets for the experimental browser ESP32 image

Two binaries needed to make a classic ESP32 app image bootable. Both are the
official Arduino-ESP32 3.1.1 outputs, not built here.

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `bootloader_dio_40m.arduino-3.1.1.bin` | 23440 | `1294edb6fcd0721b55aec788eaf6b8ff41d766dd2e5b4e0df4522205ae259939` |
| `huge_app.arduino-3.1.1.bin` | 3072 | `aaae2888c5a6a348004b5b436f47abb25ae32e72d9003902955a998eda723edd` |

## Source

* SDK: `esp32-arduino-libs-idf-release_v5.3-cfea4f7c-v1`, from the Arduino-ESP32 3.1.1 core package (`esp32:esp32@3.1.1`), installed with `arduino-cli`.
  Upstream zip: https://github.com/espressif/esp32-arduino-lib-builder/releases/download/idf-release_v5.3/esp32-arduino-libs-idf-release_v5.3-cfea4f7c-v1.zip (SHA-256 `1099291229a9be453c771c5867b8487a0266db9246b672417337b8f511d7f820`).
* Bootloader: `esp32/bin/bootloader_dio_40m.elf` (SHA-256 `afe8d0992025784331cfa9723dd70fde9bb8a025c76f68535cb5989ce537eeb0`), converted with esptool 4.8.1 using `elf2image --flash_mode dio --flash_freq 40m --flash_size 4MB`. The flash settings match the 3.1.1 boards.txt defaults for classic ESP32.
* Partition table: `huge_app.csv` (SHA-256 `46c75a0243c80cae6a1a95cc28b47a29ff6c8239d370986c39332596758c17de`) through `tools/gen_esp32part.py` (SHA-256 `6b5b2348e2dfe1809df3cff27752fd9c74c60fd61958746ca3eca9d8a3dfde28`), both from the 3.1.1 core.
* Hashes reproduced from these inputs in the sandbox on 2026-12-09.

## Licence

The bootloader is built from ESP-IDF source, which is Apache-2.0. The partition generator and CSV come from the Arduino-ESP32 core, which is LGPL-2.1. These binaries are not covered by the counsel review of the GPL compiler tools, but that review has not been done. Confirm before shipping. Upstream licence texts are not copied here.

## Scope

These are bootloader and partition inputs for the image path only. They do not make the browser compiler available. Routing stays off and the capability flag stays False. The QEMU evidence in `LOCAL-QEMU-EVIDENCE.md` covers one serial-marker sketch on one classic ESP32 profile. It does not cover the simulator, libraries, or hardware.
