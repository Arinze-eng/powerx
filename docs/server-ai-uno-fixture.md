# Headless interactive Uno fixture for server assistant jobs

This is a real, **opt-in worker-side Arduino Uno (ATmega328P, 16 MHz) firmware fixture**, not editor or circuit parity. `start` uses the active committed Uno sketch and existing Arduino compiler, then loads the resulting Intel HEX into the same `AVRSimulator` / avr8js engine used by the browser. No browser, web emulator, downloaded firmware endpoint, or network service is added. The worker uses its installed `arduino:avr` core. HEX stays in the worker and its child; neither PostgreSQL nor the model receives it.

| `avr_session.action` | Effect |
|---|---|
| `start` | Compile/load the active Uno snapshot, boot and advance 20 ms of guest time. Subsequent edits or board selections do not change this frozen guest; stop/restart to use the new snapshot. |
| `button` | Required `pressed` boolean. Inject D2 low when pressed, high when released. This is an ideal pin stimulus, not a saved pushbutton component or an electrical switch model. |
| `write_serial` | Required `text` (1–128 printable ASCII bytes or tab/CR/LF). Queue it through the real USART0 receive engine; there is no automatic newline and queued input is not proof the firmware read it. |
| `read_serial` | Advance the guest and return newly observed UART0 output. Set `advance_ms: 0` to leave the CPU paused. |
| `stop` | End the session and reap the worker child. |

Button, write and read take optional `advance_ms` (0–250, default 20). Every successful action reports new serial output (text, not a binary capture), guest time, and whether the session remains open. A quiet UART is not evidence of successful firmware behavior. This is command-stepped, not a real-time passive capture. It does not connect editor parts, emulate arbitrary canvas GPIO wiring, run SPICE, poll browser frame instrumentation, or execute custom-chip ROMs. It is intentionally not exposed as the canvas `start_simulation`, `control_button` or `read_live_measurements` tools.

A single dedicated worker process registers one live child at a time. The handle is implicitly bound to the server-owned `(job_id, owner_id, parent_lease)`, not a model-provided identifier. Other jobs cannot control it; concurrent starts return busy. The fixture expires after 90 wall seconds, 5 seconds of cumulative guest time (rounded to an instruction boundary), or 48 successful post-start actions other than stop. It accepts at most 1,024 serial input bytes per session and retains up to 2,048 UART bytes per operation with a dropped-byte count. An RPC has a four-second budget. Stop, expiry, worker shutdown, failed queue publication, and observed cancellation/job completion/lease loss close or reap the child. Restart does not recover CPU state. Unprivileged container CPU/memory/PID limits and existing compiler isolation are still required. The Node child receives no inherited environment secrets and uses a restricted file-read permission and 64 MiB managed old-space limit; neither is a substitute for an isolated worker container.

## Integration and staging

- `server_tools.server_tools_for_mode`: advertises `avr_session` only in Act after the component skill, with `POWERX_AI_BOARD_TOOLS=external` and `POWERX_AI_AVR_SESSION=1`. The job executor repeats the policy gate before `board_queue.submit_and_wait`. There is no embedded fallback.
- `board_queue.ensure_schema`: expands the allowed operation check in place under the existing migration lock. The current queue's request, tool-index and parent-lease fences remain in place. The worker performs existing owner/access checks; `run_worker._consume` owns and sweeps `UnoSessions`.
- `avr_session.UnoSessions`: `start` reuses `server_compile._request` and `_build` (shared `compile_for_user`), requires the Uno FQBN, then sends HEX only over child stdin. The Node entry point `frontend/scripts/headless-uno.ts` uses `AVRSimulator.loadHex`, `step`, `setPinState`, `serialWrite` and `onSerialData`, without starting the browser animation loop.
- Build the standalone bundle in CI or an isolated build environment with the frontend dependencies installed, not in the web container:
  ```sh
  cd frontend
  ./node_modules/.bin/esbuild scripts/headless-uno.ts --bundle --platform=node \
    --target=node24 --format=esm --outfile=/tmp/powerx-headless-uno.mjs
  ```
  Provision Node 24 and that read-only bundle on the dedicated Linux worker, set absolute `POWERX_AI_AVR_NODE` and `POWERX_AI_AVR_BUNDLE` paths there, and keep the worker entry point `python -m app.ai.run_worker`. After staging verification, set `POWERX_AI_AVR_SESSION=1` on both web and worker. The optional [board-worker image overlay](OFFLINE_ANALOG_WORKER.md) can bundle this runtime alongside analog snapshot analysis. No platform service change is bundled; leave the flag unset on unprovisioned deployments. To roll back, unset the feature flag on both processes; do not narrow the database constraint while running a new worker.

## Outlook, not parity

- **Live measurements:** `frontend/src/components/assistant/assistantTools.ts:liveMeasurements` consumes the latest published `useElectricalStore` snapshot, not an AVR pad boolean or `audit_wiring` result. `simulation/spice/start.ts` wires editor topology and MCU edges to `CircuitSimulationService` / ngspice and feeds solved inputs back to the guest. `liveMeasurements.ts` also requires a valid matched topology, source and ground provenance and supported converged/simultaneous V/I data. A worker implementation needs a separate Node-safe solver adapter, worker-owned topology and electrical snapshot ports, and mixed-mode edge/ADC coupling; a DC/boardless verification would still not prove live mixed-mode parity. No voltage/current/power result is returned here.
- **ESP32:** the existing `server_simulation` worker supports only a classic merged-flash UART0 observation with no input. The editor `esp32_worker.py` already has `set_pin` and `uart_send` using the PICSimLab QEMU IO-thread lock, and queue/callback machinery; it is not the same isolated smoke runner. Do not reuse it wholesale in the Python web process or advertise ESP32 interaction. A follow-on needs compatible staged firmware/ROM/runtime, the IO-thread-safe control loop in a network-denied dedicated child, validated merged flash, output/time caps, and a real D2/GPIO-equivalent interrupt and bidirectional UART fixture. Board variants, canvas effects and measurements remain separate verification, not implied by a UART boot marker.

## Verification

`backend/tests/test_ai_avr_session.py` uses a disposable PostgreSQL schema, real Arduino Uno compile, bundled Node runner and fenced board worker queue. It checks base-schema upgrade, real button transitions and non-canned serial echo, independent accounts, frozen guest time, serial truncation, stop, guest expiry, cancellation and lease rollover. Point `TEST_AI_JOBS_DATABASE_URL` at disposable PostgreSQL and set the two worker runtime paths and local Arduino CLI/core, then run `PYTHONPATH=backend pytest backend/tests/test_ai_avr_session.py`. Without those prerequisites only the tool-surface tests run.
