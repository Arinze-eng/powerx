# Background assistant jobs (experimental)

The admin AI settings include an execution selector. Browser is the default and keeps the existing editor assistant path. Server mode sends a workspace snapshot to a PostgreSQL-backed queue. One job at a time per account may be active; each API process runs at most one worker, without a separate browser, Node runtime, Redis, or extra worker container. This limits concurrency but is **not a measured 512 MB memory guarantee**; container memory also includes the web server, simulation and compile processes.

This is an experimental implementation, not a full replacement for browser mode. Before enabling it on a deployment, run the frontend suite, real PostgreSQL tests including concurrent leases and restarts, and representative memory/load tests using the actual Northflank plan. Confirm `DATABASE_URL`/`AUTH_DATABASE_URL` supplies PostgreSQL and that the existing AI configuration and key storage are persistent. Do not turn off the browser path until the server path has been validated.

## Behavior

- A signed-in account with the existing `server_task` entitlement submits a complete snapshot, context and chat. A unique request ID allows safe submission retries; concurrent active jobs are limited per account.
- The worker claims a queued job, saves progress and uses leases and fenced writes. Results, partial results, and messages are available by authenticated owner-scoped endpoints. Closing the browser does not request cancellation. A returning user can reconnect and explicitly load a result; loading replaces the open workspace after confirmation.
- Provider/model requests and billing are external effects that cannot be made exactly-once by a database lease. A job interrupted during an ambiguous operation fails with its last committed snapshot rather than silently repeating it. An in-flight provider request can require billing reconciliation. Cancellation cannot guarantee an upstream provider stopped processing the request.
- The queue table contains user circuits, chat and potentially image attachments. Jobs cascade when the associated account is deleted, but finished jobs are not automatically purged. Set appropriate database access controls, encryption, backups and retention controls before production use.
- The execution switch is stored in PostgreSQL so it survives an ephemeral container restart. Initial setup requires permission to create the new feature tables; billing tables must already be provisioned by the existing application.

## Offline tools

The server implements a limited snapshot-based subset of editor tools including parts, boards, files and wire operations. Offline wire geometry is limited to known pin geometry for supported parts, boards and rotations and unambiguous previously saved endpoints; it is not a full replacement for the interactive editor's routing. In Act mode, server jobs can also verify Arduino Uno, Nano (ATmega328), and Mega sketches using the existing build queue and compiler policy. The active board’s files are compiled and bounded diagnostics are saved with the job. This does not publish a firmware artifact. ESP32 and other targets, live simulation, live serial/button control, electrical checks and browser-only tools still require the editor and must not be reported as completed offline. Unsupported operations return tool errors. Verify every generated circuit in the editor before relying on it.

The worker uses a maximum of 40 model rounds for a task, bounded request/state size and one task at a time per API process. Additional replicas add additional workers, so deploy replica count must be considered when budgeting memory and model usage.

## Small-host deployment

- Run one API process and one replica; the assistant uses the in-process worker with PostgreSQL state and no headless browser or separate worker service. Keep both compiler lanes at one slot, disable priority bursts, and set `VELXIO_ARDUINO_JOBS=1` (see `small-host.env`). Lanes are independent; these settings do not prevent a manual heavy build or simulation from competing for RAM.
- Polls request only job status and progress while jobs are active. A completed/failed/cancelled job returns its saved result; closing the browser does not cancel the job. Explicit cancellation is observed at a checkpoint: an AVR compile already dispatched to the shared compiler can finish before that checkpoint.
- The 512 MB profile intentionally limits assistant background compiles to light AVR targets. Heavy builds or emulation may require a separate higher-memory service or the browser path where supported. Validate peak RSS with a representative sketch and concurrent traffic before rollout. Switching assistant mode affects new submissions; it does not move or cancel an existing job.
