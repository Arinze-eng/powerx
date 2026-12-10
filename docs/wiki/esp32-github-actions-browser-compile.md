# ESP32 GitHub Actions browser compilation

PowerX supports two ESP32 compile backends:

- `server` (default): the existing server-side ESP-IDF compiler.
- `github_actions`: an isolated GitHub-hosted runner using `.github/workflows/esp32-browser-compile.yml`.

The browser never receives a GitHub token. The PowerX backend dispatches the workflow and polls the run and its short-lived result artifact.

## Deployment configuration

Create a **private build repository** containing this workflow, then create a fine-grained GitHub token for that repository with Actions read and write access. Do not dispatch user source to the public `Arinze-eng/powerx` repository: workflow inputs and artifacts can expose source to repository readers. Store the token only in the PowerX backend environment:

```text
POWERX_GITHUB_ACTIONS_TOKEN=***
POWERX_GITHUB_REPOSITORY=your-account/your-private-build-repository
POWERX_GITHUB_REF=main
POWERX_ESP32_WORKFLOW=esp32-browser-compile.yml
```

The workflow file must be present on the selected ref. The token is not sent to the browser and is not included in workflow inputs. The repository must remain private because workflow inputs and result artifacts can contain user source and compiled output.

## Selecting browser mode

The request accepts `compile_backend: "github_actions"`. The admin compiler setting maps `browser` to this backend for ESP32 requests, so normal manual and AI compile callers do not need to add an override. The frontend compile service also exposes an integration seam for deployments that need an explicit override:

```ts
window.__velxio_compile_backend__ = 'github_actions';
```

Set it to `'server'` to restore the normal backend compiler. The default is `'server'`, so deployments without the GitHub token continue using the existing path.

The GitHub workflow supports ESP32 Arduino sketches and pure ESP-IDF projects. Arduino builds install `esp32:esp32@2.0.17`, declared Arduino Library Manager dependencies, and requested board options. Common aliases are normalized for ESP32 DevKitC V4, ESP32-CAM, ESP32-S3 DevKit, and ESP32-C3 Super Mini; these map to the Arduino core's `esp32`, `esp32cam`, `esp32s3`, and `esp32c3` board definitions. ESP-IDF builds install the pinned IDF toolchain, select the target from the FQBN, and run `idf.py build` plus `idf.py merge-bin`. ESP-IDF requests can include SPIFFS files through `spiffs_create_partition_image`; Arduino-mode SPIFFS requests fail with a clear workflow error because they require a different partition-image pipeline. Both modes return a generated `.bin` as a short-lived artifact. Private custom-library uploads and simulator Wi-Fi rewriting remain server-side features.

## Security and limits

The workflow dispatch input contains the submitted source files compressed and base64-encoded. The backend enforces the existing ESP32 entitlement before dispatching. GitHub Actions input and artifact size limits still apply, so unusually large projects may need a repository-object or object-storage handoff in a later iteration.
