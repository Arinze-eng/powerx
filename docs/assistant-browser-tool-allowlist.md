# Intermediary browser tool allowlist (design)

Status: decided. Session operations are being built (section 11). Browser project
writes are design-only (section 13) and are refused in code. Background and wait
semantics: `docs/assistant-background-jobs.md` (24 h wait, no refund on timeout or
cancel).

Related: `docs/assistant-background-jobs.md`, `docs/ai-assistant.md`.

## 1. Problem

An Intermediary job runs on the server. Some tools need the user's linked
browser: they read or drive things the server cannot reach (the browser ngspice
worker, the live editor, the serial session, the ESP GitHub Actions handoff).

Today the browser boundary has three hand-written pieces:

- `_READONLY_OPS` and `_readonly_arguments` in `backend/app/ai/jobs.py` (about
  line 1006). They validate arguments for `list_parts`, `describe_part`,
  `list_boards`, `audit_wiring`, `read_live_measurements`, `probe_voltage` and
  `inspect_waveform`.
- The `readonly_v1` step kind, with `_valid_readonly_result` as its result check.
- The switch in `frontend/src/lib/assistantBrowserReadOnly.ts` that maps a step
  name to `executeAssistantTool` or `runAssistantMeasurement`.

Anything outside those lists returns `"Invalid or unavailable browser operation."`
before any wait starts. That is already the "unknown tools are refused" rule.

The goal is one registry that both sides read. It says which browser tools
exist, whether each reads or writes, how its arguments and result are checked,
and when it needs a confirm.

## 2. What the server already does, and what the browser is for

Key fact: in Intermediary mode the server already exposes every project-editing
tool. `SERVER_TOOL_NAMES` in `backend/app/ai/server_tools.py` covers `read_file`,
`write_file`, `add_board`, `move_board`, `remove_board`, `set_active_board`,
`add_component`, `set_property`, `move_component`, `remove_component`,
`add_wire`, `remove_wire`, `list_libraries`, `audit_wiring`, `compile`,
`list_parts`, `list_boards`, `describe_part`, and the skill tool. These run
against the server's offline snapshot. An earlier draft asked whether browser
project writes were needed. They are not needed for any current tool (section 13).

So the browser fallback is needed for operations with no server implementation:

- Analog and measurement work that uses the browser's ngspice worker:
  `probe_voltage`, `inspect_waveform`, and `read_live_measurements`.
- Live simulation and device I/O in the browser: `start_simulation`,
  `stop_simulation`, `read_serial`, `write_serial`, `control_button`. These are
  exposed only outside Intermediary today (`SAVED_UNO_OPERATIONS` in
  `worker_role.py`, gated `not intermediary`). `run_browser_simulation` already
  covers the bounded build-and-observe case.
- The ESP compile-only GitHub Actions step (`esp_compile_v1`, `compile`).

Consequence: the "write" class in this design means session or device effects.
Project writes from the browser are out of scope (section 13).

## 3. Classes

Every browser tool is one of:

| Class | Effect | Runs when | Lease | Confirm |
|---|---|---|---|---|
| `read` | No change to the project, the session, or any device | Automatically, once claimed | Yes (as today) | No |
| `session_write` | Changes browser session or simulation state, or drives a device; project fingerprint must not change | After an explicit user confirm | Yes, same as existing steps | Yes, per step |
| `project_write` | Changes the project | Not allowed (refused) | n/a | n/a |
| unknown | Not in the registry | Never. Refused before any wait starts | n/a | n/a |

## 4. Allowlist

Reads (the existing read path, plus `read_serial`):

| Tool | Class | Schema source | Result check | Notes |
|---|---|---|---|---|
| `list_parts` | read | `_readonly_arguments` | `_valid_readonly_result` | `query` restricted to `[A-Za-z0-9 ._+/%-]`, max 160; `category` from a fixed set; `limit` 1 to 60 |
| `describe_part` | read | same | same | `type` pattern `[A-Za-z0-9_.:-]{1,128}` |
| `list_boards` | read | same | same | same `query` rule as `list_parts` |
| `audit_wiring` | read | no args | same | |
| `read_live_measurements` | read | `component_id`, same pattern | same | parks for an unverified browser report |
| `probe_voltage` | read | `_valid_browser_analog_args` | same | ngspice worker, bounded window `<= 2 s` |
| `inspect_waveform` | read | `_valid_browser_analog_args` | same | up to 4 signals, up to 256 points each |
| `read_serial` | read | `max_chars` integer `1..8000` (default 2000 in the browser) | `_valid_readonly_result` (`session_v1`) | Returns the serial buffer tail. It does not advance time or change the session. |

Session writes (confirm per step). Schemas match the model-facing `_SIM_TOOLS`
in `backend/app/ai/tools.py`, with `additionalProperties: false` added for
Intermediary:

| Tool | Class | Effect | Schema |
|---|---|---|---|
| `start_simulation` | session_write | Start the compiled project in the linked browser | no args |
| `stop_simulation` | session_write | Stop the running simulation | no args |
| `write_serial` | session_write | Type into the serial input of a running simulation | `text` string, 1 to 512 printable ASCII characters; `newline` optional boolean (browser default: append `\n`) |
| `control_button` | session_write | Press or release a pushbutton on the canvas | `component_id` `[A-Za-z0-9_.:-]{1,128}`; `action` `press` or `release` |

Notes on the browser side: `writeSerial` needs a running simulation and caps text
at 2000 characters. The server cap of 512 is stricter on purpose. `controlButton`
needs a mounted `wokwi-pushbutton`. Both return `ok: false` with a reason when
those are missing; that is a normal result, not an error in the step.

Not on the list, on purpose:

- Every project tool in section 2. The server runs these.
- `compile` for non-ESP boards. The server runs it.
- `install_library` and `search_libraries`. These stay on their server flags.
- `electrical_check` and `set_spec`. These are server analog tools outside Intermediary.
- The saved-Uno server semantics (`advance_ms`, server-side session in
  `saved_uno_session.py`). Intermediary never routes to them. The browser
  `read_serial` does not advance time, so the two sets of names do not mean the same thing.

## 5. Registry shape

One source of truth, used by the backend gate and the frontend dispatch. Sketch:

```
BROWSER_TOOLS = {
  "list_parts": {"class": "read", "kind": "readonly_v1", "args": <validator>, "result": "readonly"},
  "probe_voltage": {"class": "read", "kind": "readonly_v1", "args": <validator>, "result": "readonly"},
  "read_serial": {"class": "read", "kind": "session_v1", "args": <validator>, "result": "readonly"},
  "write_serial": {"class": "write", "kind": "session_v1", "args": <validator>, "result": "readonly", "max_args_bytes": 512},
  ...
}
```

- Backend: `backend/app/ai/browser_tools.py` holds the session names, validators,
  classes and the model-facing definitions. The read validators stay in `jobs.py`
  for now (see section 11, step 1).
- Frontend: `frontend/src/lib/assistantBrowserSession.ts` holds the session
  validators and runner. `assistantBrowserReadOnly.ts` keeps the read switch.
- Drift guard: a checked-in fixture `backend/tests/fixtures/browser_tools.json`
  lists each name, class and kind. The backend test and a frontend vitest both
  load it. Adding a tool to one side without the other fails CI.

## 6. Lease and revision (reused, not changed)

Step fields: `id`, `revision` (md5 of the workspace snapshot, added by the
view), `kind`, `name`, `arguments`, `seconds` (3, as for read steps), and for
session steps `class`. Two additions for writes:

- `args_digest`: sha256 of the canonical JSON of `arguments`
  (`json.dumps(args, sort_keys=True, separators=(",", ":"))`), set by the server
  when the step is created. The UI shows the arguments the user confirms, and
  the claim must echo this digest. The server recomputes it from the stored
  arguments and rejects a mismatch with 409.
- Lease: 60 s (`_BROWSER_STEP_LEASE_SECONDS`), the same as existing steps. A
  write is never retried after a lost lease. It becomes `_BROWSER_INTERRUPTED`.

Claim rules stay the same: the offer must be live, the revision must match, and
only one claim is accepted. The offer still has the 24 h wait
(`_BROWSER_WAIT_SECONDS`). Expiry still ends in `_BROWSER_TIMEOUT`.

Fingerprint checks in the browser (`matches()`, `liveWorkspaceFingerprint()`)
still run before and after every operation. For `session_write`, the fingerprint
must not change, and the check is strict equality with no baud rebase. If it
changes, the result is `ok: false` with an explanation. Simulator run state is
not part of the fingerprint, so starting a simulation does not count as a
project change.

## 7. Confirm flow for session writes

1. The model asks for a session write. The server does not claim anything. It
   stores the step as `waiting_browser` with `kind: "session_v1"`,
   `class: "write"` and the digest.
2. The panel shows a confirm card. It renders the tool name, the effect text
   from the registry, and the arguments from the server step. It does not use
   the model's prose.
3. The user clicks Run or Decline.
   - Run lets the normal claim run, with `{step_id, revision, args_digest}`. The
     server accepts the claim only if the digest matches the stored step. The
     click is a user gesture in the linked tab.
   - Decline sends `POST /{job_id}/browser-step/decline` with `{step_id, revision}`.
     The server commits `{ok: false, error: "The user declined this browser operation."}`
     as the tool result, with no lease and `browser_report=False`. The job continues.
     Decline is allowed only for session writes.
4. The confirm is per step. A confirm for one step never covers the next one. A
   reload shows the card again; it never runs on its own.
5. If the user does nothing, the card stays until the 24 h wait expires. Then
   the job fails with `_BROWSER_TIMEOUT` and nothing runs.
6. Cancel at any time ends the job. There is no refund (unchanged).

## 8. Budgets and limits

- Arguments: at most 4096 bytes for reads (as today). `write_serial` text is
  capped at 512 characters.
- Result: `serial` at most 8000 bytes, `error` at most 1000 bytes (as today).
  Session results use `data_json` at most 12000 bytes, as the read path does.
- Job state: `MAX_STATE` (3,000,000) is still checked in `_browser_tool_checkpoint`.
- Browser step cap: **20 per job** (decided). The count covers every tool call
  that would wait on the browser across all turns of the job: the read names,
  the session names, and `run_browser_simulation`. The 21st such call is refused
  before any wait, with `Browser tool step limit reached for this job.` ESP
  compile handoffs are limited separately by `_esp_retry_blocked`, and are not
  counted here.

## 9. Failure handling

| Case | Result |
|---|---|
| Unknown tool name | Refused now, no wait, `Invalid or unavailable browser operation.` |
| Arguments fail the validator | Refused now, no wait |
| Step cap reached | Refused now, no wait |
| Browser absent or busy | Waits, up to 24 h (existing) |
| Digest mismatch on claim | 409, not claimed, not retried |
| Lease lost or result lost | `_BROWSER_INTERRUPTED`, not retried |
| Fingerprint changed during a session write | `ok: false`, not retried |
| Confirm declined | `ok: false` result, job continues |
| Wait expires | `_BROWSER_TIMEOUT`, job fails, model not called again for that step |
| Cancel | Job cancelled, no refund (unchanged) |

Browser results stay marked untrusted (`trust_notice`), as today.

## 10. Tests

Backend (`backend/tests/test_ai_browser_session.py`, new):
- Session validators: valid cases accepted; extra keys, duplicate JSON keys,
  non-finite numbers, bool-as-int, oversize and non-printable strings rejected.
- Unknown name and bad arguments are refused with no `waiting_browser` transition.
- Non-intermediary jobs never produce session steps.
- A session write is not claimable without the matching `args_digest`; a read
  session step rejects an `args_digest`.
- Decline commits a `false` result with no lease, and only for session writes.
- Lease lost during a write produces `_BROWSER_INTERRUPTED` and no retry.
- Expiry produces `_BROWSER_TIMEOUT`.
- The 20-step cap refuses the 21st browser call with no wait.
- Registry matches `backend/tests/fixtures/browser_tools.json`.

Frontend (vitest, `assistant-browser-session.test.ts`, new):
- Registry matches the fixture.
- Read session steps dispatch without a confirm; write steps do not dispatch
  without one.
- The confirm card shows the server arguments, not model text.
- A changed fingerprint makes a session write fail.
- Unknown names and invalid arguments are refused before dispatch.

Real-browser checks (not yet done, needed before enabling): claim and wait
behavior, cancel while waiting, confirm card in the real panel, and a session
write against a real Uno simulation.

## 11. Build order

1. **Done in this build, reduced:** session names, validators, model-facing
   definitions, `session_v1` step kind, claim digest, decline endpoint, cap,
   confirm card. The read validators are NOT moved into `browser_tools.py` in
   this change. Moving them touches working read-path code and its tests, with
   no behavior gain. This is a deliberate deviation from the original order, and
   the move can be a separate change.
2. Backend gate, decline and digest check (flag-free, because the tools are
   only offered to Intermediary act-mode jobs that already require the browser).
3. Frontend runner, claim with digest, confirm card, decline.
4. Real-browser verification, then commit and push.

Rollback: removing the session names from `server_tools_for_mode` restores the
current behavior, where those calls are refused.

## 12. Decisions

1. **Browser project writes:** design only, now (section 13). Not built.
2. **Session and device writes exposed first:** all four (`start_simulation`,
   `stop_simulation`, `write_serial`, `control_button`) with confirm. `read_serial`
   is a read and runs without a confirm.
3. **Confirm lifetime:** per step. "Always allow this tool" is not offered.
4. **Per-job cap on browser tool steps:** 20 (section 8).

## 13. Browser project writes (design only)

Question: can a browser tool change the project (the editor's project, which the
server also owns), and how is the editor reconciled with the server snapshot?

Recommendation: do not build browser project writes yet. Most project edits can
be done by the server, and the server already does them.

Option A: the browser applies the edit and returns the post-state snapshot.
- The server validates the returned snapshot against the step's pre-state
  revision `R` and an allowed-change scope for the tool. For example,
  `set_property` may change only the named component's properties, and
  `add_component` may add exactly one component with a new id.
- Any change outside the scope is rejected with `ok: false`, and nothing commits.
- The commit is fenced on `md5(workspace::text) = R` under the row lock, and on
  the live lease. Then the workspace is replaced, and the editor catches up
  through the existing checkpoint path.

Option B: the browser sends the operation, and the server applies it to its own
snapshot. This is the existing server path. The browser then only consumes the
checkpoint.

Option B is preferred. The browser needs to act only for an operation that
depends on browser-only state, such as rendered geometry. None of the current
tools does, so there is nothing to build for this yet.

If Option A is ever built, these risks need a user-visible design first:
- A lost lease after the browser has already edited the editor leaves the editor
  and the server out of sync. The job must surface this as "editor diverged,"
  not quietly retry. The existing `mayApply()` guard blocks the next checkpoint
  while the live draft is dirty, but nothing says why. That message is needed.
- The post-state snapshot is untrusted client data, so it needs the full
  `_valid_*` treatment plus the scope rule, not only a size limit.
- Every such write is a `project_write` and needs its own confirm, and the
  digest must cover the post-state snapshot, not only the arguments.

Open item for the owner: confirm that Option B is acceptable for any future
project operation. If so, no browser project write is needed.
