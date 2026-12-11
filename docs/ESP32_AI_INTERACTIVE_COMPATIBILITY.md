# Dedicated ESP32 AI worker: interactive compatibility gate

No interactive ESP32 AI session is enabled by this patch. Do not put QEMU or guest firmware in the web process, substitute a canned GPIO response, or treat boot ROM output as application success. The existing dedicated worker's `simulate_firmware` remains a finite, input-free UART observation, not a circuit simulation. See `server-ai-board-worker.md` for its deployment, entitlement and isolation requirements.

## Reproduced blocker (classic ESP32, Linux)

On main `cddf2a1`, Arduino CLI 1.2.2 and installed `esp32:esp32@3.3.10` compiled the checked-in probe using the same FQBN options and build properties as the test below. In the **existing sandboxed AI worker runner**, public PICSimLab libqemu (library SHA-256 `7093c53f5a2be82e6b0a4b6488c923a4982e09b7ac3ab412bee575ffe4ba9e1d`) booted the ROM but emitted `Guru Meditation Error ... Cache error`, and did not reach `INTERACTIVE_SETUP_READY` before the emulator exited or the observation window elapsed. Symbolizing its backtrace against that exact build's ELF locates the failure in `esp_dport_access_reg_read` / `cache_hal_resume`, on the `initArduino` → NVS read → SPI flash cache-restore path. This identifies the failing code path, not a proven defect in a particular QEMU source line. The same native runner did boot the repository's separate, prebuilt RTClib fixture to its `BEGIN` / `NOT FOUND` application markers, and its socket-denial integration test passed; old-fixture success does not establish compatibility with fresh builds. The public library exports the PICSimLab UART-receive, GPIO-set and Big QEMU Lock functions, but exports alone do not prove a safe interactive session works.

The repository's standalone image instead specifies the licensed `xtensa-1.2.11` assets, which were **not available for this test**. We cannot conclude they have the same failure. Access to the exact deployed libqemu, its matching ROMs, dependencies and production compiler configuration is needed to continue. Likewise, testing a different QEMU binary with different APIs is not evidence of a working PICSimLab GPIO session.

## Repeatable fresh-build canary

On a separately isolated Linux test worker with trusted emulator/ROMs and installed CLI/core, run:

```sh
cd backend
POWERX_TEST_REAL_PICSIMLAB=1 \
POWERX_TEST_ESP32_CLI=/absolute/path/to/arduino-cli \
POWERX_TEST_ESP32_CLI_CONFIG=/absolute/path/to/arduino-cli.yaml \
QEMU_ESP32_LIB=/absolute/path/to/libqemu-xtensa.so \
PYTHONPATH=. pytest -q tests/test_ai_server_simulation.py
```

Set `LD_LIBRARY_PATH` if required for trusted native dependencies (including `libseccomp.so.2`). The integration canary builds a real merged image, uses the existing sandboxed runner, and fails unless the *new* application reaches its setup marker without a reported panic. Missing dependencies fail closed. This test invokes a local test CLI directly, not the production entitlement-checked compilation service; it therefore does not validate entitlement enforcement, private Actions builder output, the production ESP-IDF build, UI/queue lifecycle, UART input, or GPIO. Test each deployed compiler path and runtime pair separately. Avoid enabling the optional UART capability if its exact staging canary fails.

## Requirements before implementing interaction

A future implementation must prove bidirectional UART and GPIO transitions with a newly compiled firmware, not merely callback exports or boot messages. Host injection needs correct Big QEMU Lock handling and bounded non-blocking output. Keep the emulator in a dedicated service and per-session restricted subprocess with network denial, sanitized environment, finite CPU/memory/process/output/time limits, safe cleanup, and no inherited secrets; do not weaken the current runner's protections. Scope session access to the authenticated owner, job and active lease; close on expiry, cancellation, disconnect or process loss; recheck entitlement using the existing compile policy; bound concurrency and inputs. Add real-firmware end-to-end tests for round-trip I/O, denied cross-owner/lease access, entitlement denial, resource exhaustion, timeouts and cleanup before exposing any session tool. The test in this patch is only a prerequisite, not a claim these requirements are met.
