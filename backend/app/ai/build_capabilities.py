"""Capabilities fixed in this release, not environment toggles.

The browser compiler cannot enforce revocation after its bundle is downloaded.
It is therefore unavailable until a revocable design is provided. GitHub
Actions remains a separate, server-authorized compile backend.
"""

BROWSER_ESP32_COMPILER_AVAILABLE = False
