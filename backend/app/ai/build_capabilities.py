"""Build-time capabilities. These are fixed per release, not read from the environment.

The backend reads this constant when it decides what it will accept, and the
frontend learns the value only from the backend (GET /admin/compiler-settings
`browser_available`), so there is one source of truth per image.

The browser mode uses the isolated GitHub Actions ESP32 workflow shipped with
this repository. Its GitHub token and private build repository remain backend
configuration; they are never exposed to the browser.
"""

BROWSER_ESP32_COMPILER_AVAILABLE = True
