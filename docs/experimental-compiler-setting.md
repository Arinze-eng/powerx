# Experimental compiler location

`GET` and `PUT /api/admin/compiler-settings` require the existing admin bearer token. The setting is stored in its own PostgreSQL singleton table, independently of assistant execution. An absent row means `server`. PostgreSQL is required; reads and writes report an error if unavailable. Initial schema creation needs CREATE permission; runtime needs SELECT, INSERT and UPDATE.

## Build capability

Browser selection is governed by one build-time constant, `BROWSER_ESP32_COMPILER_AVAILABLE` in `backend/app/ai/build_capabilities.py`. It is not an environment variable. The backend reports it as `browser_available` in the GET response, and the admin UI enables the Browser option only when that value is true. In the current release, Browser selects the isolated GitHub Actions ESP32 workflow. The frontend does not contain a second copy of the capability flag.

With the constant `False`:

- `PUT` of `browser` returns 409.
- A stored `browser` value is reported as unavailable (503). A `PUT` of `server` recovers that state.
- ESP32 compile requests are not affected by the setting. The server toolchain is still used.

With the constant `True` (the current release):

- `PUT` of `browser` is accepted and stored.
- ESP32 compile requests (`POST /api/compile` and `POST /api/compile/start`) use `compile_backend: "github_actions"` while the stored location is `browser`. The GitHub Actions path remains behind the ESP32 entitlement check. Non-ESP32 boards are never affected.
- If the setting cannot be read, ESP32 compile requests fail closed with 503 `esp32_compiler_setting_unavailable`. Without PostgreSQL (auth disabled) the location is `server`.

## Validation

The backend test suite covers admin persistence, entitlement enforcement, browser-to-GitHub-Actions routing, compressed request inputs, workflow polling, and artifact result decoding. A deployment must also provide a private repository and a fine-grained Actions token as described in `docs/wiki/esp32-github-actions-browser-compile.md`; without them, an entitled browser-mode compile returns a configuration error rather than falling back to the server compiler.
