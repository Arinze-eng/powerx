# ESP32 GitHub Actions browser compilation

PowerX supports two ESP32 compile backends:

- `server` (default): the existing server-side ESP-IDF compiler.
- `github_actions`: an isolated GitHub-hosted runner using `.github/workflows/esp32-browser-compile.yml`.

The browser never receives a GitHub token. The PowerX backend dispatches the workflow and polls the run and its short-lived result artifact.

## Deployment configuration

Create a **private build repository** containing this workflow, then create a fine-grained GitHub token for that repository with Actions read and write access. Do not dispatch user source to the public `Arinze-eng/powerx` repository: workflow inputs and artifacts can expose source to repository readers. Store the token only in the PowerX backend environment:

```text
POWERX_GITHUB_ACTIONS_TOKEN=***
POWERX_GITHUB_REPOSITORY=Arinze-eng/powerx
POWERX_GITHUB_REF=main
POWERX_ESP32_WORKFLOW=esp32-browser-compile.yml
```

The workflow file must be present on the selected ref. The token is not sent to the browser and is not included in workflow inputs.

## Selecting browser mode

The request accepts `compile_backend: "github_actions"`. The frontend compile service also exposes an integration seam for the admin overlay:

```ts
window.__velxio_compile_backend__ = 'github_actions';
```

Set it to `'server'` to restore the normal backend compiler. The default is `'server'`, so deployments without the GitHub token continue using the existing path.

The GitHub workflow currently supports ESP32 Arduino sketches. It installs `esp32:esp32@2.0.17`, installs declared Arduino Library Manager dependencies, compiles the submitted source files, and returns the generated `.bin` as a short-lived artifact. Pure ESP-IDF mode, private custom-library uploads, and simulator Wi-Fi rewriting remain on the server compiler until their workflow equivalents are added.

## Security and limits

The workflow dispatch input contains the submitted source files compressed and base64-encoded. The backend enforces the existing ESP32 entitlement before dispatching. GitHub Actions input and artifact size limits still apply, so unusually large projects may need a repository-object or object-storage handoff in a later iteration.
