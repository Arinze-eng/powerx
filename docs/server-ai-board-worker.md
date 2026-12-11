# Dedicated board worker for server-mode assistant jobs

**Opt-in.** Merging this code does not start a worker, change the admin settings, or move existing live editor traffic. Keep the Northflank web service on its current plan. Don’t launch the worker in that service’s container or memory allocation.

## What runs where

| Location | Work |
|---|---|
| 512 MB web service | Existing AI loop, saved drawing/wiring tools, job leases, progress and cancellation. With external board tools enabled, it polls for compact results instead of invoking the compiler or emulator for AI jobs. |
| Shared PostgreSQL | Parent job and snapshot, fenced operation requests, and bounded tool results. PostgreSQL never runs a compiler or simulator. |
| Dedicated Linux worker | One board operation at a time: Arduino builds, ESP32 build dispatch/local compilation, compact Arduino library catalogue lookup, or a short classic ESP32 firmware UART observation. |

When the admin chooses **Server** for the **AI assistant**, an accepted AI job continues after its browser disconnects. The separate admin **ESP32 compiler** setting still chooses **Server** (the dedicated worker’s installed toolchain for these AI jobs) or **GitHub Actions** (the configured private firmware builder). GitHub Actions compiles; the worker runs the emulator. Existing owner checks, ESP32 entitlements, and shared compile policy still apply. No implicit fallback runs a failed board operation on the web service.

The worker reads the active board and its saved file group and library manifest. Standard Arduino Uno, Nano, Mega, ATtiny85 and Pico/Pico W builds need installed cores. ESP32 build targets in this path are the classic DevKit, DevKit C V4, S3 DevKit and C3 DevKit; capabilities still depend on the configured compiler. The catalogue search reads the compact local Arduino index; listing shows the board’s saved declarations. Compiling uses the shared library resolver, so the same permitted libraries must be available to the worker. The dedicated worker does not bootstrap board cores. Optional offline library activation is described below. The existing compile resolver can materialize permitted dependencies if the matching overlay is configured. Linux Pi checks still only check host Python syntax.

`simulate_firmware` additionally requires `POWERX_AI_ESP32_UART=1` on both services. It rebuilds the current saved **classic ESP32 DevKit** sketch and accepts a validated merged flash image. It observes UART0 for up to ten seconds in an isolated Linux child using PICSimLab. It does **not** reproduce the editor circuit, wire/pin effects, network, sensors, interactive serial, measurements, GPIO, custom chips, or other board families. No UART is not evidence of firmware success. SPIFFS uploads are not supported in background builds. There is no physical flashing. A GitHub Actions workflow that returns only an application binary cannot simulate; correct the builder rather than treating the partial binary as a successful simulation.

## Roll out safely

1. Start a **separate**, single-replica Linux worker service with **no public port** using the same PowerX code/image version. A sensible initial canary budget is 2 vCPU / 2 GiB, separate from the 512 MB web service. These are starting allocations, not verified minima; measure cold/warm ESP-IDF builds, peak child memory and build-cache disk before relying on them. Apply hard container memory/CPU/PID limits. Run unprivileged, without host mounts or Docker socket. Give the compiler a separate writable cache and a reviewed isolation configuration for untrusted source; a native subprocess and syscall filter are not a full user-code sandbox. Do not share the web service’s SQLite AI config volume or model keys.
2. Configure `AUTH_DATABASE_URL` (or `DATABASE_URL`) to the same database/schema with direct or session-pooled PostgreSQL access (transaction pooling is incompatible with session advisory locks), and `POWERX_AI_BOARD_TOOLS=external` on the worker. Provision the allowed board cores, matching trusted PICSimLab `libqemu-xtensa`, matching ROMs next to the library or in `fw/`, native dependencies including `libseccomp.so.2`, and the compact catalogue. The worker uses `QEMU_ESP32_LIB` to point to the trusted native library when needed. The matching ESP-IDF/Arduino and vetted library cache or private GitHub Actions configuration are needed as appropriate. The shared ESP32 service requires secure JWT configuration; configure a strong **worker-local** `JWT_SECRET` (it does not authenticate browser tokens; do not copy the web signing key). Scope database and builder credentials to this service. Ship the same optional compiler/library overlay where applicable; any required library cache initialization must be provisioned separately. The worker deliberately does not run web startup hooks or seed jobs.
3. Set the worker’s run command to `python -m app.ai.run_worker` from the image’s backend working directory (`/app` in the standalone image), **not** the web entrypoint. For an in-repo Linux environment, use `PYTHONPATH=backend python -m app.ai.run_worker`. Verify the worker acquires its PostgreSQL singleton lock. Ensure graceful container termination long enough for a protected compile to drain; do not share writable build caches across rolling worker instances.
4. In staging, set `POWERX_AI_BOARD_TOOLS=external` on the web service, select Server for AI execution, submit an Arduino and an ESP32 task in Act mode, close the browser, then reopen and check job results. Validate both ESP32 compiler settings, entitlement denial, cancellation, and an offline worker. Separately canary `POWERX_AI_ESP32_UART=1` on both services with a fresh serial-output build and the exact deployed ESP-IDF/PICSimLab pair. Leave this flag unset if that canary fails. Only then enable the web flag in production. Manual editor compile/simulation endpoints are unchanged by this flag.

To roll back, stop submitting new external operations (remove the flag from the web process; or select Browser to keep new tasks client-driven), let active operations finish or cancel, then stop the worker gracefully. Removing the web flag restores the legacy embedded Arduino compile checks for server AI jobs; it does not start embedded ESP32 simulation. Interrupted board operations are not automatically replayed. Cross-process results are fenced to the parent job and operation, and deleting the owning account cascades the queue row. A worker that is not picking up requests produces a bounded error; no firmware is put into PostgreSQL or supplied to the AI.

## Local verification boundary

The database handoff was exercised with real PostgreSQL and a disconnected submit client. A separate Linux worker process built real Uno (including Wire) and classic ESP32 sketches. The public PICSimLab v0.9.3 runtime successfully observed application UART on the repository’s known-good ESP32 fixture. Fresh builds from the local Arduino CLI fallback cores (2.0.17 and 3.3.10) did **not** boot to their application markers with that public runtime; 3.3.10 emitted a cache panic. This is not a production ESP-IDF test or proof that the private Actions builder’s images match the deployed emulator. Production activation requires the staged compatibility check above.

## Optional: move the whole server Assistant loop off web

`POWERX_AI_JOB_RUNNER=external` (in addition to `POWERX_AI_BOARD_TOOLS=external`) prevents the web lifespan from starting an AI job consumer. The web continues to authenticate, validate and enqueue requests; serve status, cancellation and results; and perform admission checks using its own AI configuration. Browser-mode requests still use the existing model endpoint. The dedicated assistant service runs `python -m app.ai.run_assistant_worker` with no HTTP listener; the separate board service continues to run `python -m app.ai.run_worker`. Use direct or session-pooled Postgres; each service uses its own singleton advisory lock. Singleton safety does not cover a mixed rollout where a web replica still has the embedded runner enabled. Neither external role falls back to heavy work on the web service.

The assistant service needs its own worker-owned `DATA_DIR` containing an encrypted, consistent SQLite backup of the AI configuration and its matching encryption key. Deploy them via protected storage/secrets; never share the writable SQLite file across replicas. Keep model routes/settings and key rotations synchronized with web, and restart the assistant runner after replacing its backup. The *board* service still does not require AI keys. Stage with the same configuration and the versioned image. Verify both workers acquire their locks, then submit a job and close the client. Confirm that the web starts no embedded consumer and that both workers finish the job. In a production cutover, pause new admissions and drain existing jobs, roll all web replicas to external mode, start/verify dedicated consumers, then resume admissions. Keep manual editor routes out of this verification; they are unchanged. Provision worker compute independently and monitor age of queued jobs, role health, and peak RSS. A stopped runner leaves accepted work queued until a runner is available. This change adds no schema migration and changes no default setting.


## Optional: activate pre-provisioned Arduino libraries

In staging, set `POWERX_AI_ARDUINO_LIBRARY_CATALOGUE` in the assistant and board-worker environments, in addition to external board routing. Only the board worker reads the trusted catalogue file and cache. `install_library` activates an exact approved release and its approved dependencies for the active board; it does **not** download code. This requires the real pin-aware library scope overlay and a curated, immutable cache (`VELXIO_LIBCACHE_DIR`). It supports local AVR and RP2040 Arduino targets and ESP32 Arduino DevKit, S3 and C3 when the admin-selected ESP32 compiler is the local server lane. ESP32 requires active compile entitlement, an available local ESP-IDF compiler or installed Arduino ESP32 core, and the same compiler admission and pin-aware scope resolver used by that worker’s actual build. The assistant and board-worker processes must both be able to read the same compiler setting and entitlement state; either failure refuses activation. It does not support ESP-IDF language mode or MicroPython. The lookup switches to this curated catalogue when the capability is enabled. Keep the flag unset if the matching overlay/cache is unavailable or has not passed a staging compile canary.

**GitHub Actions limitation:** when the admin selects Browser/GitHub Actions for ESP32, activation fails closed. The checked-in workflow strips the version/hash suffix and calls `arduino-cli lib install` by name, on an ephemeral remote runner: a worker-local cache proof does not prove those remote bytes or dependency closure. This patch does not deploy, change, or certify a private builder workflow. Do not enable Actions activation until the private workflow and dispatcher share a versioned, immutable, verified pin/closure protocol, validate the full board manifest, and have end-to-end canaries. Compile still follows the existing selected route and entitlement checks; this limitation affects library activation only.

A successful activation is a point-in-time cache/scope verification, not a compile or guarantee of future availability. Entitlement and compiler selection are rechecked before the worker returns and immediately before checkpointing; the normal job lease, cancellation and design-lock fences remain in force. These checks are not an atomic reservation across future admin changes, cache changes, or subsequent builds. Keep cache entries immutable and run an ESP32 compile canary in the exact worker image and compiler lane before deployment. A later build may still fail or use another lane if an administrator changes the setting.

For an existing database, the feature expands the board queue operation CHECK under the queue schema advisory lock before processing requests. No existing jobs or results are rewritten. The role performing the upgrade needs ALTER privileges, or a database operator can provision the compatible CHECK constraint before enabling the flag. The migration is not necessary when the optional capability is disabled. Reverting code while a pending library operation exists is not supported; turn the capability off and drain it first.

An independently gated [interactive Uno firmware fixture](server-ai-uno-fixture.md) also runs on the dedicated board worker. The same additive queue constraint upgrade covers both tools; neither flag is enabled by the merge alone.

The worker also supports independently gated [analog snapshot checks, probes, waveforms and job-only specs](OFFLINE_ANALOG_WORKER.md); these do not observe running firmware. With `POWERX_AI_JOB_RUNNER=external`, tool feature flags belong on the dedicated assistant runner and the board worker. A common environment template can also set them on the web process, but it does not run either runtime.

For MicroPython on Pico/Pico W and classic ESP32 (`esp32`), a separately provisioned offline source cache is supported; see [Offline MicroPython packages](OFFLINE_MICROPYTHON_PACKAGES.md). Classic ESP32 requires explicit board approval for the entire package closure. This copies Python source only; no MicroPython runtime or ESP32 Arduino build runs at installation.

A separately gated experimental [Uno resistive co-simulation](OFFLINE_UNO_RESISTIVE_COSIM.md) compiles the current sketch and samples a constrained saved Uno/resistor network. It is not general circuit simulation or interactive live measurements.

### Narrow saved Uno interaction through standard tools

When `POWERX_AI_BOARD_TOOLS=external` and `POWERX_AI_AVR_SESSION=1`, the
server Act assistant also exposes `start_simulation`, `stop_simulation`,
`control_button`, `read_serial` and `write_serial`, routed to the same isolated
Uno fixture worker. Start recompiles the active saved sketch. It **rejects**
every circuit except one unpressed `pushbutton` directly connected by exactly
two wires between Uno pin `2` and `GND`, on opposite contact groups (`1.l` /
`1.r` versus `2.l` / `2.r`). Breadboards, other parts or wiring, other boards,
initially pressed buttons and nonzero wire lengths are not supported. The
fixture forces D2 HIGH when released and LOW when pressed; it does not model a
floating input, electrical safety, other peripherals or a general circuit.

The runtime is frozen between commands and each interaction advances 20 guest
milliseconds; a start also advances 20 ms. This is not real-time execution.
The saved snapshot is frozen, and edits require stop/restart. Reads return a
bounded 8000-character session history (including output from start and other
commands); truncation is reported. UART input is limited to the fixture's ASCII
1–128 bytes per action and 1024 bytes per session. One process has one slot;
it is bound to job, owner and lease and is destroyed on cancellation, lost
lease, timeout, restart or stop. Limitations of the fixture (90 seconds wall,
5 seconds guest, 48 commands) still apply. No action changes the browser editor.

### Saved wiring geometry

Offline `add_wire` can use all four physical `pushbutton-6mm` pads (`1.l`,
`1.r`, `2.l`, `2.r`) on unrotated buttons, with or without a label. Routes around
other 6mm buttons use the measured editor wrapper (about 116.45 × 67.17 CSS px
with bundled Inter), not the 28 × 23 px SVG. The router adds clearance and
conservatively bounds printable ASCII labels. It rejects rotated labeled
obstacles and rotated button endpoints rather than guessing a font- and
label-dependent rotation pivot. Editing a wired unrotated button's label does
not move its pins or reroute existing wires.

Use exact board pad names. The one supported alias is the editor assistant's
`GND` → `GND.1` on a supported board that exposes `GND.1` but no exact `GND`.
The saved wire uses the actual pad name. Geometry-only aliases such as Pico
`D13` → `GP13` and `5V` → `VBUS` are not accepted. This does not extend the Uno
simulation fixture to the 6mm part. Offline routing still does not avoid board
bodies or existing wires and does not validate electrical safety. The hardware
lock still blocks wiring and label edits.

### Optional saved Uno traffic-light co-simulation

With the worker-only analog overlay and `POWERX_AI_SAVED_UNO_COSIM=1` in
addition to `POWERX_AI_BOARD_TOOLS=external` and `POWERX_AI_AVR_SESSION=1`, the
standard saved Uno tools use AVR8js plus the existing ngspice WASM DC model.
Set matching feature flags on the assistant tool-routing process and the board
worker. Only the board worker needs the new bundle (`savedUnoCosim.mjs` next to
`ngspice/`, built by `frontend/scripts/build-analog-worker.mjs`) and the normal
AVR compiler. The separate `avr_session` tool still uses the old forced D2
fixture; if the new co-simulation is enabled but unavailable, the standard
tools fail, not fall back to forced levels.

Supported: one active saved Uno; one to six independent conventional LEDs with
one 100 Ω–100 kΩ series resistor per LED. Connect each branch directly from its
own D2–D13 GPIO pin to GND (common cathode) or 5 V (common anode). The wiring
sets the polarity. The resistor can be on either side of the LED. An optional
`pushbutton` or `pushbutton-6mm` can be used alone or with the lamps: connect a
separate D2–D13 pin configured as `INPUT_PULLUP` to one contact group and GND
to the other. Both groups must be wired; start released. LED pins must be
configured as `OUTPUT` in the first 20 guest ms and remain outputs. The child
feeds the solved button voltage back to the AVR as a digital input; the
voltage comes from the modeled contact and the AVR pull-up, not a forced D2
state. This is a direct-wiring subset, not a breadboard or general circuit
simulator. We do not support external pull resistors for the button, other
parts, shared signal branches, PWM, floating inputs, transient/thermal effects,
contact bounce, current-limit/safety certification, or live browser behavior.

`read_serial` optionally advances 0–1000 guest ms (`20` by default); `0`
observes without advancing. Start, button, and write advance 20 guest ms. A
successful step returns `reading.leds` with signed diode current (A) and
anode-to-cathode voltage (V), and `reading.button` with the modeled input voltage
and digital level if present. Per-call `transitions` records changes at 1 ms
samples (up to eight per call; excess counted in `transitions_dropped`). Each
`led_current_a` array is ordered like `reading.leds`. Sub-ms events can be
missed. Saved editor brightness/value fields are not measurements. Serial
output is an independent firmware observation; no UART does not prove failure
or success. `probe_voltage` in the analog snapshot lane does not see this session.

The single worker slot is still owned by job, account and lease, expires after
90 wall seconds, and is destroyed on cancellation, lost lease, timeout,
restart or stop. This opt-in mode allows up to 30 guest seconds and 48
post-start actions, caches at most 64 solved DC states for the frozen wiring,
and uses the same 4-second per-RPC wall deadline and 64 MiB V8 old-space
setting as the fixture. The heap setting is not an RSS cap. There is no new
schema, UI, or default deployment change. Use a separate hard-limited worker
and profile the exact image and workload. Other compilation jobs can consume
more memory than this Uno workload; validate those separately.

Opt-in local canary (from the repository root after building the worker bundle):
set `POWERX_TEST_NODE`, `POWERX_TEST_ANALOG_BUNDLE` (directory),
`TEST_AI_LIBRARY_ARDUINO_ROOT` (installed local CLI/core), and
`TEST_AI_JOBS_DATABASE_URL` (disposable PostgreSQL); then run
`PYTHONPATH=backend pytest -s backend/tests/test_ai_saved_uno_cosim.py`.
The standalone-worker canary checks a complete three-lamp timed cycle and a
button-accelerated cycle. Its Linux `/proc` metrics separate simulation runtime,
compiler and worker; no web server, assistant runner, or database RSS is
included. Sampled process-tree RSS is not a container memory high-water mark.

One local standalone-worker run (Linux x86-64, Node 24.23, PostgreSQL 15,
Arduino CLI 1.2.2/AVR core 1.8.8) completed both cycles in about 41 seconds wall time.
Peak sampled RSS was 229,740 KiB (235 MB) for worker plus simulation child and
305,988 KiB (313 MB) for worker plus compiler subtree, measured in separate
phases. Node's individual RSS high-water mark was 168,684 KiB; the Python
worker's was 61,336 KiB. This shows the canary run under 500 MB, not a hard RSS
bound or verification of another workload, host, deployment, or combined web
allocation.
