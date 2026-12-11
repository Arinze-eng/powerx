# Server AI: optional offline Pico MicroPython package cache

This is a **provisioning contract, not a package distribution**. No packages or cache are included. Enable only after the operator has reviewed the code, sources, licenses and exact dependency closure for the deployed firmware. Search is limited to the configured catalogue, not a network index. A search match is not proof that a blob is present, that a module imports on MicroPython, or that it works with a board or peripheral. Nothing downloads at request time.

## Provision outside the request path

1. In a private staging environment, curate source-only UTF-8 `.py` files and choose their exact board-relative destination paths. Do not include unreviewed packages or trust a hash as a review. No version selection is supported; use a single approved release per name. Declare **every** dependency in the catalogue. There is no dynamic import analysis or automatic dependency discovery. Test the exact closure on the target MicroPython firmware and hardware.
2. Create an operator-owned, read-only directory of regular files, each named exactly its lowercase SHA-256 digest (64 hex characters) and containing the verified source bytes. Files and directory must not be symlinks. The worker checks the digest again when planning the install. Mount the catalogue and cache read-only in the board worker, and prevent untrusted writers from replacing them while jobs are running. Give no write access to the web/job-runner process. Cache trust ultimately depends on operator review and secure provisioning.
3. Write a UTF-8 JSON catalogue, for example (replace the digest with the real `sha256sum` of the locally vetted source):

```json
{"schema":1,"packages":[
  {"name":"example-sensor","summary":"Reviewed sensor helper", "dependencies":["example-helper"],
   "files":[{"path":"example_sensor.py","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]},
  {"name":"example-helper","files":[{"path":"example_helper.py","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]}
]}
```

The name is case-sensitive and limited to ASCII alphanumerics, `_`, `-`, `.`; `files` are destinations relative to the board filesystem, not cache paths. Paths are `.py` only, with up to eight safe ASCII path segments; absolute paths, backslashes, dot traversal, and root `main.py`/`boot.py` are forbidden. Dependencies name other catalogue entries exactly; missing entries, cycles, duplicate target paths, case collisions, and conflicting project files fail closed. The complete dependency closure is limited to 16 packages, 32 source files and 16,000 UTF-8 source bytes; the JSON delta must fit the existing worker queue result limit. Existing identical files are left unchanged; different files are never overwritten. No package ownership or upgrade metadata is added, so replacing/removing an installed version is a manual editor operation.

4. Configure the **assistant job runner and board worker** with `POWERX_AI_BOARD_TOOLS=external` and the same nonempty `POWERX_AI_MPY_CATALOGUE` path. Only the dedicated board worker reads that file; mount the catalogue there. Set `POWERX_AI_MPY_CACHE_DIR` to its read-only cache directory in the board worker. The two variables are independent of `POWERX_AI_ARDUINO_LIBRARY_CATALOGUE`/`VELXIO_LIBCACHE_DIR`; either or both caches can be provisioned. `POWERX_AI_JOB_RUNNER` retains its existing deployment setting. The catalogue flag alone exposes the install tool; an absent or malformed cache fails closed. Keep the flag unset in both processes until a staging canary passes.
5. On a saved Pico or Pico W in MicroPython mode with an unshared active file group, run `search_libraries` followed by `install_library` with an exact name and no `version`. Confirm the dependency files appear only in that board group, that imports run on the actual target, and that a conflicting user file remains untouched. No other target is supported by this cache. Test cancellation, expired lease and locked-hardware scenarios using the deployment's PostgreSQL before rollout. Remove the catalogue flag on both processes to disable the feature.

The current design lock protects hardware, not library source; library install remains allowed under it, consistent with the current browser/server policy. The source delta is applied to a private snapshot and its checkpoint is atomic and conditioned on the same live lease, tool index/phase and no cancellation as Arduino activation. Account access is checked again before commit. Result application to the live editor still uses the normal server-job snapshot acceptance flow and its existing concurrency checks; no worker edits a live project directly. No runtime compatibility is asserted by the server.

## Tests

Run `pytest backend/tests/test_ai_server_micropython.py backend/tests/test_ai_server_libraries.py backend/tests/test_ai_board_queue_postgres.py` with the repository's normal backend environment and import path. Set `TEST_AI_JOBS_DATABASE_URL` to a disposable PostgreSQL database to exercise real queue fences. Set `TEST_MICROPYTHON_BIN` to a preinstalled MicroPython Unix executable to run the optional actual MicroPython import test. The always-on isolated CPython source import test exercises dependency/source semantics but does **not** prove MicroPython compatibility.
