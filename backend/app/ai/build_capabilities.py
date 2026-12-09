"""Build-time capabilities. These are fixed per release, not read from the environment.

The backend reads this constant when it decides what it will accept, and the
frontend learns the value only from the backend (GET /admin/compiler-settings
`browser_available`), so there is one source of truth per image.

Set BROWSER_ESP32_COMPILER_AVAILABLE to True only in a release that ships a
browser ESP32 compiler which has been validated in a real browser, with its
assets served from this deployment. Until then it must stay False.
"""

BROWSER_ESP32_COMPILER_AVAILABLE = False
