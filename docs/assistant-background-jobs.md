# Background assistant jobs (experimental)

The admin AI settings include an execution selector. The top-left Assistant tasks menu opens the current or latest job, including after a browser restart. Browser is the default and keeps the existing editor assistant path. Server mode sends a workspace snapshot to a PostgreSQL-backed queue. One job at a time per account may be active; each API process runs at most one worker, without a separate browser, Node runtime, Redis, or extra worker container. This limits concurrency but is **not a measured 512 MB memory guarantee**; container memory also includes the web server, simulation and compile processes.

This is an experimental implementation, not a full replacement for browser mode. Before enabling it on a deployment, run the frontend suite, real PostgreSQL tests including concurrent leases and restarts, and representative memory/load tests using the actual Northflank plan. Confirm `DATABASE_URL`/`AUTH_DATABASE_URL` supplies PostgreSQL and that the existing AI configuration and key storage are persistent. Do not turn off the browser path until the server path has been validated.

## Behavior

- Any signed-in, unblocked account can submit a complete snapshot, context and chat when the admin selects Server mode. No per-user server-task grant or paid plan is required; ordinary AI usage credits still apply. A unique request ID allows safe submission retries; concurrent active jobs are limited per account.
- The worker claims a queued job, saves progress and uses leases and fenced writes. Results, partial results, and messages are available by authenticated owner-scoped endpoints. Closing the browser does not request cancellation. A linked browser receives committed checkpoints while the editor remains unchanged and continues polling even when the chat panel is closed. On reload it reconnects the job and restores an unsaved workspace only into a pristine empty editor. If the project changes, the user edits independently, or simulation is running, live updates pause instead of overwriting; the owner may explicitly load a terminal result after confirmation. Local browser storage retains the job link and baseline (not the authentication token); if storage is unavailable or the user switches devices, manual recovery remains available.
- Provider/model requests and billing are external effects that cannot be made exactly-once by a database lease. A job interrupted during an ambiguous operation fails with its last committed snapshot rather than silently repeating it. An in-flight provider request can require billing reconciliation. Cancellation cannot guarantee an upstream provider stopped processing the request.
- The queue table contains user circuits, chat and potentially image attachments. Jobs cascade when the associated account is deleted, but finished jobs are not automatically purged. Set appropriate database access controls, encryption, backups and retention controls before production use.
- Completed server jobs are exported to the owner's Simulation History as **Server task result (not a simulation)**, even when the browser is closed. The entry contains the committed workspace and a bounded, image-redacted conversation. A retryable outbox separates completion from history availability; deleting an entry does not cause it to reappear. Existing completed jobs are not automatically backfilled. History restore still asks before replacing the current workspace.
- The execution switch is stored in PostgreSQL so it survives an ephemeral container restart. Initial setup requires permission to create the new feature tables, including `powerx_ai_history_outbox`; billing tables must already be provisioned by the existing application. Deployments using a restricted runtime role must have the new outbox and its index pre-provisioned before upgrading; existing shared tables are not altered.

## Intermediary mode (experimental)

Select **Intermediary (Server + Browser)** under the admin AI execution setting to use it for new jobs. Browser and Server modes remain available. A Browser-mode conversation already open when an admin switches to Intermediary can be interrupted: its next direct completion request receives HTTP 409 and the user must reload the page before continuing. A direct request that checked the setting before the switch may still complete. The server remains the owner of an Intermediary job: it saves circuit and code checkpoints while the editor is closed. In Act mode, after reading the component skill, the assistant can request a bounded browser simulation without changing the deployment-wide setting.

A requested browser operation saves the exact workspace revision and puts the job in **Waiting for browser**. It releases the server worker and still counts as an active job for the owner. The linked editor must reconnect with the same account and reach that revision without overwriting newer editor changes. A single tab can claim the step. An expired or interrupted claim does not automatically rerun the operation; the assistant receives an interruption instead. Closing the browser does not cancel the job by itself.

While a linked editor can act on a parked step, it renews the step's presence about every 10 seconds. Each renewal keeps the step alive for 60 seconds. If no browser is open, or none renews presence within that window, the job stops with a "browser not available" reason. The model is not called again for that step, and the job's usage is not refunded automatically. A browser that is open but busy with another operation keeps the job waiting; it does not stop it.

Supported handoffs include bounded Uno, Nano and Mega serial observation (the Mega image must fit the AVR browser loader’s 64 KiB address range); live electrical-snapshot reads; isolated analog voltage probes and waveform captures; selected read-only catalogue lookups when the server reports a typed unsupported condition; and an ESP32 compile-only check. The ESP32 check runs the admin-selected GitHub Actions compile from the linked editor. It does not run a firmware simulation, and it stops without an open browser. These are not a generic fallback for all browser tasks: the server does not run arbitrary tools in the browser. ESP32 firmware simulation, interactive controls and browser-only project mutations are not supported by this handoff. The stock ESP editor bridge opens a remote QEMU session, which this mode does not silently start. Browser reports are unverified client data and do not establish firmware correctness, electrical behavior, or hardware safety.

For installations with a DML-only runtime role, the job-table owner must pre-provision these additive columns before upgrading:

```sql
ALTER TABLE powerx_ai_jobs
    ADD COLUMN IF NOT EXISTS intermediary boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS browser_step jsonb;
```

After the owner applies these columns, restart every application and assistant-worker process: an already running DML-only process caches whether the handoff columns exist. On installations still using the original execution-location check, the table owner must also replace that specific check before a DML-only runtime role can select Intermediary. If the legacy constraint has its original name, the owner can run the following once after verifying its definition:

```sql
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('powerx_ai_execution_location_schema_v1'));
ALTER TABLE powerx_ai_execution_location_v1
    DROP CONSTRAINT powerx_ai_execution_location_v1_execution_location_check,
    ADD CONSTRAINT powerx_ai_execution_location_v1_location_modes_check
    CHECK (execution_location IN ('browser', 'server', 'intermediary'));
COMMIT;
```

An application role that owns the table performs the legacy-check upgrade when the admin first saves Intermediary. Finish deploying and drain all older API and worker replicas **before enabling Intermediary**: older APIs do not understand its setting or active-job statuses. Before rolling back, switch the admin setting back to Browser or Server, finish or cancel **all active Intermediary jobs** (including queued, running and waiting), and verify they are no longer active before starting older replicas.

## Offline tools

Server-mode Act jobs can compile the active board's Arduino sketch for Uno, Nano (ATmega328), Mega, ATtiny85, Pico and Pico W using the live editor's build queue and compiler policy. The job only uses installed cores. It sends the saved board's source group and library manifest, excluding custom-chip ROM source and binary files, and saves bounded diagnostics and the failure category when available. It does not publish a firmware artifact. Full Raspberry Pi boards receive a host CPython syntax check only, not guest execution. MicroPython and ESP32 are outside the server-job compile path.

Parts, boards, files, and wires can be edited in the saved snapshot. The structural `audit_wiring` tool flags dangling or duplicate wire endpoints and unwired LED and resistor pins; it does not verify all pins, circuit continuity, voltage, or safety. Offline wire routing uses known geometry and unambiguous saved endpoints. Simulation, live serial and button control, electrical measurements, custom-chip ROM builds, and other browser-only tools still require the live editor. Verify the finished circuit there.

The worker uses a maximum of 40 model rounds for a task, bounded request/state size and one task at a time per API process. It checks newly added LEDs and resistors for missing pin connections and may request up to two model follow-ups; those calls use normal AI credits. A missing-endpoint check is not an electrical audit and cannot establish whether a circuit is safe or correct. Additional replicas add additional workers, so deploy replica count must be considered when budgeting memory and model usage.

## Small-host deployment

- Run one API process and one replica; the assistant uses the in-process worker with PostgreSQL state and no headless browser or separate worker service. Keep both compiler lanes at one slot, disable priority bursts, and set `VELXIO_ARDUINO_JOBS=1` (see `small-host.env`). Lanes are independent; these settings do not prevent a manual heavy build or simulation from competing for RAM.
- Polls request job status and a workspace digest while jobs are active, fetching the full owner-scoped checkpoint only when that digest changes. A completed/failed/cancelled job returns its saved result; closing the browser does not cancel the job. Cancellation ends the assistant job promptly. An AVR build already dispatched to the shared compiler may continue in its protected build slot to avoid corrupting the shared cache; its result is discarded.
- On a 512 MB host, prefer light AVR targets and validate any Pico build against the actual memory budget. Heavy builds or emulation may require a separate higher-memory service or the browser path where supported. Validate peak RSS with a representative sketch and concurrent traffic before rollout. Switching assistant mode does not move or cancel an existing job; the Intermediary switch can interrupt an existing Browser-mode conversation as described above.

The existing workspace loader must rebuild canvas state for structural circuit changes; file-only changes update the editor file groups in place so the active file stays open. If local edits diverge or a different project is open, the app pauses live synchronization; it does not merge changes automatically. Changes made in another browser tab are not detected by a shared server-side project revision, so concurrent saved-project editing still needs a revision/CAS mechanism before it can be considered conflict-safe across devices.
