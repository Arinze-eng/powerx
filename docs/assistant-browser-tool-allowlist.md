# Intermediary browser tool allowlist (design)

Status: proposed. Nothing in this document is built yet except the current
read-only path it generalizes. Open questions are at the end and block the build
of write steps.

Related: `docs/assistant-background-jobs.md` (wait semantics, 24 h cap, no refund
on timeout or cancel), `docs/ai-assistant.md`.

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

The goal is one registry that both sides read. It should say which browser tools
exist, whether each reads or writes, how its arguments and result are checked,
and when it needs a confirm.

## 2. What the server already does, and what the browser is for

Key fact: in Intermediary mode the server already exposes every project-editing
tool. `SERVER_TOOL_NAMES` in `backend/app/ai/server_tools.py` covers `read_file`,
`write_file`, `add_board`, `move_board`, `remove_board`, `set_active_board`,
`add_component`, `set_property`, `move_component`, `remove_component`,
`add_wire`, `remove_wire`, `list_libraries`, `audit_wiring`, `compile`,
`list_parts`, `list_boards`, `describe_part`, and the skill tool. These run
against the server's offline snapshot.

So the browser fallback is not needed for project edits. It is needed for
operations with no server implementation:

- Analog and measurement work that uses the browser's ngspice worker:
  `probe_voltage`, `inspect_waveform`, and `read_live_measurements`.
- Live simulation and device I/O in the browser: `start_simulation`,
  `stop_simulation`, `read_serial`, `write_serial`, `control_button`. These are
  exposed only outside Intermediary today (`SAVED_UNO_OPERATIONS` in
  `worker_role.py`). `run_browser_simulation` already covers the bounded
  build-and-observe case.
- The ESP compile-only GitHub Actions step (`esp_compile_v1`, `compile`).

Consequence: the "write" class in this design is mostly device or session
effects, not project edits. A browser write that changes the project would make
the editor diverge from the server snapshot. That needs its own reconciliation
design (section 12, question 1). It is out of scope here.

## 3. Classes

Every browser tool is one of:

| Class | Effect | Runs when | Lease | Confirm |
|---|---|---|---|---|
| `read` | No change to the project, the session, or any device | Automatically, once claimed | Yes (as today) | No |
| `session_write` | Changes browser session or simulation state, or drives a device; project fingerprint must not change | After an explicit user confirm | Yes, same as existing steps | Yes, per step |
| `project_write` | Changes the project | Not allowed in this design (refused) | n/a | n/a |
| unknown | Not in the registry | Never. Refused before any wait starts | n/a | n/a |

## 4. Allowlist

The initial registry has two parts.

Reads, built now (this is the current behavior, expressed as registry entries):

| Tool | Class | Schema source | Result check | Notes |
|---|---|---|---|---|
| `list_parts` | read | `_readonly_arguments` | `_valid_readonly_result` | `query` restricted to `[A-Za-z0-9 ._+/%-]`, max 160; `category` from a fixed set; `limit` 1 to 60 |
| `describe_part` | read | same | same | `type` pattern `[A-Za-z0-9_.:-]{1,128}` |
| `list_boards` | read | same | same | same `query` rule as `list_parts` |
| `audit_wiring` | read | no args | same | |
| `read_live_measurements` | read | `component_id`, same pattern | same | parks for an unverified browser report |
| `probe_voltage` | read | `_valid_browser_analog_args` | same | ngspice worker, bounded window `<= 2 s` |
| `inspect_waveform` | read | `_valid_browser_analog_args` | same | up to 4 signals, up to 256 points each |

Session and device writes, proposed but not yet exposed. Each needs a decision
(section 12, question 2):

| Tool | Class | Effect | Schema proposal |
|---|---|---|---|
| `start_simulation` | session_write | Compile, freeze, start a saved-Uno session | no args |
| `stop_simulation` | session_write | Stop the session | no args |
| `read_serial` | read | Read serial buffer of a running session | `max_bytes` `1..8000` |
| `write_serial` | session_write | Send bytes to a running session | `data` string, max 256 bytes, printable ASCII only |
| `control_button` | session_write | Press or release a simulated button | `component_id` pattern, `state` boolean |

Not on the list, on purpose:

- Every project tool in section 2. The server runs these.
- `compile` for non-ESP boards. The server runs it.
- `install_library` and `search_libraries`. These stay on their server flags.
- `electrical_check` and `set_spec`. These are server analog tools outside Intermediary.

## 5. Registry shape

One source of truth, used by the backend gate and the frontend dispatch. Sketch:

```
BROWSER_TOOLS = {
  "list_parts": {"class": "read", "kind": "readonly_v1", "args": <validator>, "result": "readonly"},
  "probe_voltage": {"class": "read", "kind": "readonly_v1", "args": <validator>, "result": "readonly"},
  "write_serial": {"class": "session_write", "kind": "write_v1", "args": <validator>, "result": "serial_write", "max_args_bytes": 512},
  ...
}
```

- Backend: a new module `backend/app/ai/browser_tools.py` holds the registry. `_READONLY_OPS`, `_readonly_arguments` and `_valid_readonly_result` move into it, and `jobs.py` imports them. The existing tests keep passing as a behavior check.
- Frontend: `assistantBrowserReadOnly.ts` replaces its switch with a lookup in a registry module that has the same names and classes. Unknown names return `Unsupported browser read-only request.` without running.
- Drift guard: a checked-in fixture `backend/tests/fixtures/browser_tools.json` lists each name, class and kind. The backend test and a frontend vitest both load it. Adding a tool to one side without the other fails CI.

## 6. Lease and revision (reused, not changed)

Step fields stay as they are: `id`, `revision` (md5 of the workspace snapshot,
`workspace_revision`), `kind`, `name`, `arguments`, and `seconds` where it
applies. Two additions for writes:

- `args_digest`: sha256 of the canonical JSON of `arguments`, set by the server
  when the step is created. The UI shows the arguments the user confirms, and
  the claim must echo this digest.
- Lease: 60 s (`_BROWSER_STEP_LEASE_SECONDS`), the same as existing steps. A
  write is never retried after a lost lease. It becomes `_BROWSER_INTERRUPTED`.

Claim rules stay the same: the offer must be live, the revision must match, and
only one claim is accepted. The offer still has the 24 h wait
(`_BROWSER_WAIT_SECONDS`). Expiry still ends in `_BROWSER_TIMEOUT`.

Fingerprint checks in the browser (`matches()`, `liveWorkspaceFingerprint()`)
still run before and after every operation. For `session_write`, the fingerprint
must not change. If it does, the result is `ok: false` with an explanation, and
the runtime-baud rebase that existing steps do is not applied.

## 7. Confirm flow for session writes

1. The model asks for a session write. The server does not claim anything. It
   stores the step as `waiting_browser` with `kind: "write_v1"` and the digest.
2. The panel shows a confirm card. It renders the tool name, the effect text
   from the registry, and the arguments from the server step. It does not use
   the model's prose.
3. The user clicks Run or Decline.
   - Run sends the claim with `{step_id, revision, args_digest}`. The server
     accepts the claim only if the digest matches the stored step. The click is
     a user gesture in the linked tab.
   - Decline sends `POST /browser-step/decline` with `{step_id, revision}`. The
     server writes `{ok: false, error: "The user declined this browser operation."}`
     as the result, with no lease. The job continues.
4. The confirm is per step. A confirm for one step never covers the next one.
5. If the user does nothing, the card stays until the 24 h wait expires. Then
   the job fails with `_BROWSER_TIMEOUT` and nothing runs.
6. Cancel at any time ends the job. There is no refund (unchanged).

## 8. Budgets and limits

- Arguments: at most 4096 bytes for reads (as today). `write_serial` data is
  capped at 512 bytes including encoding.
- Result: `serial` at most 8000 bytes, `error` at most 1000 bytes (as today).
- Job state: `MAX_STATE` (3,000,000) is still checked in `_browser_tool_checkpoint`.
- Proposed new limit (section 12, question 4): at most 20 browser tool steps per job, so a looping model
  cannot make a job wait on the browser indefinitely. Not built yet.

## 9. Failure handling

| Case | Result |
|---|---|
| Unknown tool name | Refused now, no wait, `Invalid or unavailable browser operation.` |
| Arguments fail the validator | Refused now, no wait |
| Browser absent or busy | Waits, up to 24 h (existing) |
| Lease lost or result lost | `_BROWSER_INTERRUPTED`, not retried |
| Fingerprint changed during a session write | `ok: false`, not retried |
| Confirm declined | `ok: false` result, job continues |
| Wait expires | `_BROWSER_TIMEOUT`, job fails, model not called again for that step |
| Cancel | Job cancelled, no refund (unchanged) |

Browser results stay marked untrusted (`trust_notice`), as today.

## 10. Tests

Backend (`backend/tests/test_ai_browser_tools.py`, new):
- Registry matches `browser_tools.json`.
- Every read validator accepts the documented valid cases and rejects extra keys,
  duplicate JSON keys, non-finite numbers, and oversize strings.
- Unknown name and bad arguments are refused with no `waiting_browser` transition.
- A write step is not claimable without the matching `args_digest`.
- Decline commits a `false` result with no lease.
- Lease lost during a write produces `_BROWSER_INTERRUPTED` and no retry.
- Expiry produces `_BROWSER_TIMEOUT`.
- Per-job browser step cap (once built).

Frontend (vitest, new `assistant-browser-registry.test.ts`):
- Registry matches the fixture.
- Dispatch runs only read entries without a confirm.
- The confirm card shows the server arguments, not model text.
- A changed fingerprint makes a session write fail.
- Unknown names are refused.

Real-browser checks (not yet done, needed before enabling): claim and wait
behavior, cancel while waiting, confirm card in the real panel, and a session
write against a real Uno simulation.

## 11. Build order (after this doc is approved)

1. Move the existing read path into `browser_tools.py` and the TS registry with
   the fixture. No behavior change. Existing tests must pass unchanged.
2. Add the confirm and decline endpoints with the digest check, behind a flag
   that is off by default. Tests for the backend rules.
3. Add the confirm card and dispatch in the panel. Frontend tests.
4. Enable only the session writes chosen in section 12, question 2.
5. Real-browser verification, then commit and push.

Rollback: flag off restores the current behavior, where unknown or write
operations are refused.

## 12. Open questions

1. **Project writes from the browser.** Recommendation: keep them refused. The
   server owns the project, so a browser project write needs a separate design
   for reconciling the editor with the server snapshot. Confirm, or ask for that
   design now.
2. **Which session writes to expose first.** Options: none (rely on
   `run_browser_simulation`), or `write_serial` and `control_button` with
   confirm. Recommendation: none until a concrete job needs them.
3. **Confirm lifetime.** Recommendation: per step. The alternative, remembering
   "always allow this tool", weakens the confirm and is not proposed.
4. **Per-job browser step cap.** Proposal: 20. Confirm the number.

Step 1 has no behavior change and can start now. Steps 2 to 4 wait for answers to
questions 1, 2 and 4.
