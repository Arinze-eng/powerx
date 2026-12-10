# ESP32 compiler location

`GET` and `PUT /api/admin/compiler-settings` require the existing admin bearer token. The setting is stored in a PostgreSQL singleton independently of assistant execution. An absent row means `server`.

- **Server** uses PowerX's local ESP32 toolchain.
- **GitHub Actions** queues ESP32 builds on a configured private builder. For compatibility, the stored/API value is still `browser` and `browser_available` means the GitHub Actions runner has configuration. It does **not** mean the downloadable browser compiler is enabled. The bundle remains disabled.
- The editor submits to `/api/compile/start` and polls job status. The legacy synchronous endpoint also honors Actions mode rather than compiling locally, but the editor job route is preferred for long builds. The usual ESP32 access checks still apply before dispatch and on ESP32 job output.
- To enable selection, configure `POWERX_GITHUB_ACTIONS_TOKEN` and `POWERX_GITHUB_REPOSITORY` on the backend; the runtime verifies the repository is private before dispatching sources. See [builder setup](wiki/esp32-github-actions-browser-compile.md). If an existing Actions selection loses its configuration, requests fail explicitly until it is restored or an administrator selects Server.
- Raspberry Pi has its own GitHub Actions workflow and does not use this selector. Its admin indicator only reports whether builder configuration is present, not whether a live workflow run has succeeded.
