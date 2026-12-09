# Experimental compiler location

`GET` and `PUT /api/admin/compiler-settings` require the existing admin bearer token. The setting is stored in its own PostgreSQL singleton table, independently of assistant execution. An absent row means `server`. PostgreSQL is required; reads and writes report an error if unavailable. Initial schema creation needs CREATE permission; runtime needs SELECT, INSERT and UPDATE.

## Build capability

Browser selection is governed by one build-time constant, `BROWSER_ESP32_COMPILER_AVAILABLE` in `backend/app/ai/build_capabilities.py`. It is not an environment variable. The backend reports it as `browser_available` in the GET response, and the admin UI enables the Browser option only when that value is true. The frontend has no copy of the flag.

With the constant `False` (the current value in this repository):

- `PUT` of `browser` returns 409.
- A stored `browser` value is reported as unavailable (503). A `PUT` of `server` recovers that state.
- ESP32 compile requests are not affected by the setting. The server toolchain is still used.

With the constant `True` (only in a release that ships a validated browser compiler):

- `PUT` of `browser` is accepted and stored.
- ESP32 compile requests (`POST /api/compile` and `POST /api/compile/start`) are refused with 409 `esp32_browser_compiler_required` while the stored location is `browser`. Non-ESP32 boards are never affected. Paid entitlement checks are unchanged for `server`.
- If the setting cannot be read, ESP32 compile requests fail closed with 503 `esp32_compiler_setting_unavailable`. Without PostgreSQL (auth disabled) the location is `server`.

## Verified in a real browser

`frontend/src/services/browserEsp32/__tests__/real-local-browser.cjs` passed on Google Chrome 157 with the local archive (`/tmp/powerx-wasm-assets/esp32wasm.tar`, SHA-256 `ce2bdd62…aad5e1`). Two different sketches compiled to 16,136,248-byte Xtensa ELFs, a corrupted archive was rejected before any tool loaded, a syntax error was reported from cc1plus, and the test server received only GET requests with no source or archive upload. Reproduce with `ESP32_ARCHIVE=… PUPPETEER_CORE=… CHROME=… VITE_MODULE=… TEST_OPFS=1 node frontend/src/services/browserEsp32/__tests__/real-local-browser.cjs`. The test uses `--no-sandbox`, which is for the isolated sandbox only.

This shows the pipeline works. It does not show that users can reach it: the bundle is not hosted, and the POC accepts only single-file, Arduino.h-only sketches.

## Not yet done

The frontend does not yet route ESP32 compiles to the browser compiler when the setting is `browser`. The browser POC accepts only a single `sketch.ino`, and the editor sends multi-file projects, so routing would break them. Server-side enforcement is the gate that matters. Browser compilation must not be enabled until that routing exists and has been tested in a real browser.

## Before setting the capability to `True`

A future change must integrate and validate the actual browser ESP32 compiler and its assets, and serve them from the same deployment. It must also ensure the server and frontend agree on the same immutable build capability across all replicas, route ESP32 compiles according to the setting, and test upgrades, rollbacks and mixed deployments. Never treat an environment variable or the presence of a PostgreSQL row as proof that a working compiler exists.
