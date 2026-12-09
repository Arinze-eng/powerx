# ESP32 WASM compiler POC

This local, disposable prototype compiles user-entered C++ in a browser Worker using the **actual** separately supplied ESP32 WebAssembly GCC frontend, Xtensa assembler and linker. The browser pipeline outputs a freshly linked ELF; it does **not** itself output an ESP bootable `.bin` or flash a device. A separate experimental image-packaging prototype is described in [image/README.md](image/README.md). No precompiled sketch result is used: the harvested sketch object listed in the release manifest is deliberately **not loaded**; the freshly assembled user sketch object replaces it at the exact path referenced by the captured linker recipe. The SDK/core/libraries are precompiled inputs from the release.

## Provenance and scope

- Independently supplied `/tmp/powerx-wasm-assets/esp32wasm.tar`, SHA-256 `ce2bdd62c0a0bde5876b941679ec6c626e0b54de28e1e7bdbeddc34220aad5e1`; extracted files in `/tmp/powerx-wasm-assets/unpacked`. `verify-bundle.py` checks the digest and byte-for-byte SHA-256 equivalence of all 783 manifest-selected files and manifest against archive members.
- Supplied upstream checkout `https://github.com/begeistert/wasm-toolchains` commit `66af4dcbaa49c2f16699ac88b4b16fc697683ca5`. Recipes inspected: `tools/pico-wasm/make-pico-dist.cjs`, `recipe-pico.js`, `verify-pico.cjs`, and ESP counterparts `tools/esp-wasm/make-esp-dist.cjs` and `targets/esp32.json`. The approach follows their captured argv, header-closure, isystem, assembler flags, linker input and MEMFS model; the Pico recipe itself is **not** an ESP recipe. The ESP manifest says `chip=esp32`, `arch=xtensa`, board `esp32`; template FQBN macros indicate ESP32 Dev Module and its harvested core paths are **Arduino ESP32 3.1.1**, not 3.3.10. The 3.3.10 application SDK has not been tested and compatibility is not claimed. The supplied upstream ESP target metadata includes both 14.2 and explanatory 13.2 references; do not assume a compiler version from the contradictory metadata without independently inspecting the actual release/build provenance.
- Only this classic Xtensa ESP32 board and this captured SDK/configuration are addressed; not ESP32-C3, other variants, arbitrary board settings or libraries. The 539 headers are a captured closure, not a general Arduino SDK, and the template references prebuilt third-party objects. The simple preprocessing here prepends `Arduino.h` and `#line`; it does not reproduce Arduino prototype generation or library resolution. Define functions before use and do not assume arbitrary sketches work.

## Run

Requires Python 3 and Node.js for tests. A Chromium-based browser is sufficient for the UI. No account, credentials, remote service or deployment is used.

```sh
cd /tmp/powerx-browser-compiler/tools/esp32-browser-poc
python3 verify-bundle.py
node test-node.cjs
python3 serve.py --assets /tmp/powerx-wasm-assets/unpacked --port 8765
# Open http://127.0.0.1:8765/index.html locally and click Compile to ELF.
```

The server is bound to `127.0.0.1` and maps `/assets/` to the external, unchanged extracted release. It serves only files below the POC directory and the selected assets directory. Browser testing can use `node test-browser.cjs` while the server is running; optionally set `CHROME` and `PUPPETEER_CORE` to installed paths. The browser test uses sandbox-specific defaults and `--no-sandbox`, solely for this isolated testing environment; do not use that flag in production.

## Evidence

Evidence logs are local and ignored by git, not part of the distribution; reproduce the checks with the commands above rather than relying on committed logs. In separate successful runs, both Node 24.23.0 and Chrome for Testing 159 compiled two different sketches through cc1plus → as → ld. ELF machine type 94 (Xtensa) is verified by the Node test. The two outputs match across runtimes but differ from one another:

| Blink | Assembly SHA-256 | Object SHA-256 | ELF SHA-256 |
|---|---|---|---|
| pin 2, 1000/1000 ms | `3df364dbb30f4eb9e5f20405a9c77f25092597170f1a67d39b68f8622c92dea4` | `dc82a2ebf9c17e0089bcd7f29219756198ad7250f6862fe499a4bdb86a57c16b` | `f6611f08ee84ced01065324fed4cb79689ab062dd9993632b9ba09f59c301def` |
| pin 4, 333/777 ms | `70c17b832b85188d824ce46570e5393176e544ba1d328df47b94903186d21478` | `9f1df730ccb61ba6cd9127d5c6b9adf70772bcaa4f01eb388a2d11ca622e0b0c` | `1fdfb6eba29a4aa79f43fe8f4eb7d6a5829455db49127b27c06deaa6d0b52c0a` |

Both linked ELFs are 16,136,248 bytes; the assembly and object hashes prove distinct frontend and assembler output. Invalid C++ is rejected with real `sketch.ino` compiler diagnostics and exit 1 before assembly. Initial concurrent Node and browser tests exceeded the 4 GB shared sandbox limit and were killed; subsequent independent runs succeeded. Large memory/HTTP-request cost is not optimized.

A separate serial-marker sketch built by this POC and independently assembled with the official Arduino 3.1.1 bootloader and `huge_app` partition table ran setup and repeated loop on public Espressif QEMU 9.2.2: UART0 showed `POWERX_QEMU_SETUP_OK` and 25 `POWERX_QEMU_LOOP_OK` lines in a 30-second run, ending with the expected timeout (exit 124). See [image/QEMU-EVIDENCE.md](image/QEMU-EVIDENCE.md) for provenance, limitations, and the reproducible procedure; its log references are local, git-ignored evidence, not distributed artifacts. This separate sketch does not demonstrate Blink GPIO behavior. No hardware or PowerX custom QEMU runtime was tested.

Generated ELF, app and merged flash image files (including the Blink and serial-test outputs) are local test artifacts and **are not part of the distribution**. The external compiler bundle and separately sourced bootloader and partition assets are not included; obtain and verify them as described in the linked procedures.

## Remaining work before a usable device workflow

1. Harden and integrate the separate **ESP image** conversion prototype for supported builds. For the tested configuration its output matched independent `esptool` bytes for both ELFs; this is not general validation. Do not assume raw `objcopy -O binary` is an ESP boot image.
2. Generate/select and validate matching bootloader, partition table, configuration and flash offsets for each target; reconcile the 40 MHz test with the release sdkconfig's 80 MHz setting. Validate on actual hardware and the PowerX custom QEMU runtime separately. Neither was tested here; no assumptions about 3.3.10 compatibility.
3. Replace the single harvested closure with supported board/core/library manifests and a proper Arduino preprocessing/library-resolution/build strategy; add negative and multidirectory tests. Optimize caching, load and peak memory and test target browsers/mobile environments.
4. Validate signed release integrity, threat model and origin/CSP; package and serve SDK/toolchain safely. Audit the license for **every** included GCC/binutils/Arduino/ESP-IDF component, preserve all notices and provide required corresponding source and build instructions. `LICENSE.upstream-GPL-3.0.txt` and `UPSTREAM-LICENSING.md` are unchanged copies from the supplied source; the latter contains upstream legal opinions, **not legal advice**. The supplied archive itself has no apparent complete component notice set; copying these two files is not a claim that distribution obligations are met. Tool-bundle licensing and redistribution obligations remain unresolved; obtain counsel review before distribution.
