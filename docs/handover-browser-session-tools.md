# Handover: Intermediary browser session tools

Status for the next agent. Read this first, then `docs/assistant-browser-tool-allowlist.md` (the design) and `docs/assistant-background-jobs.md`.

## Where it stands

- Backend is done and pushed in commit `e86f89b` (on top of `c2de572`).
- Frontend is not started. Nothing under `frontend/` was changed for this feature.
- Live behaviour is not safe yet. See "Gap 1" before anything else.

## Backend (done, pushed)

Files:
- `backend/app/ai/browser_tools.py`: the registry. `BROWSER_SESSION_TOOLS`, strict `parse_arguments`, `validate_arguments`, `args_digest`, `session_tool_definitions()`, `registry_fixture()`, `SESSION_KIND = "session_v1"`.
- `backend/app/ai/server_tools.py`: Intermediary act mode and skill_read include `session_tool_definitions()`.
- `backend/app/ai/jobs.py`: claim route takes `args_digest` for writes (422 if missing, 409 if it does not match). New `POST /{job_id}/browser-step/decline`. `_step_matches_call` session branch. `_browser_wait_count` enforces `_BROWSER_STEP_CAP = 20`. Session dispatch sits before `analog_operation =`. `_BROWSER_WAIT_SECONDS` is 24 h, after which the job fails with `_BROWSER_TIMEOUT`.
- Tests: `backend/tests/fixtures/browser_tools.json` (registry drift guard, 30 argument cases), `test_ai_browser_session.py` (82 tests, no DB), `test_ai_browser_session_postgres.py` (1 DB test), and `test_ai_server_tool_surface.py` updated.

Tools:
- READ (runs automatically once a browser claims the step): `read_serial`.
- WRITE (needs an explicit per-step user confirm, bound to `args_digest`): `start_simulation`, `stop_simulation`, `write_serial`, `control_button`.
- Anything else is refused before any wait starts.

Verify:
```
cd backend
PYTHONPATH=/home/user/powerx-main-clone:/home/user/powerx-main-clone/backend \
TEST_AI_JOBS_DATABASE_URL="postgresql://postgres@localhost:5433/powerx_jobs_test" \
/home/user/.tmp/pyvenv/bin/python -m pytest tests/test_ai_*.py tests/test_intermediary_*.py -q -p no:warnings
```
Last result: 631 passed, 13 skipped, 1 failed. The failure is `test_ai_multi_led_history_e2e_postgres.py::test_worker_fixes_unwired_five_leds_and_saves_history_without_browser`. It also fails on the base commit `c2de572`. It is not caused by this work. Do not "fix" it as part of this feature.

If Postgres on port 5433 is not running, the DB tests skip. Check that before trusting a green run.

## Gap 1: old frontends will hang on session steps (fix before or with the frontend)

The current frontend only understands `readonly_v1` and the legacy/ESP kinds. Its `validBrowserStep` routes any step with a `kind` key to `validReadOnlyStep`, which rejects `session_v1`. So a browser on the current build never claims a session step. The job then waits the full 24 h, and the cap does not help.

Pick one before this goes to users:
- (a) Gate session tools off server-side until the frontend ships. Simplest and safe. Remove the session definitions from act mode, or check a client capability flag.
- (b) Ship the frontend below first, and only then let the model see session tools.

Recommendation: (a) now, and (b) as the follow-up.

Also: the cap counts refused calls too. This is deliberately conservative. ESP `compile` steps are not counted toward the cap. They are bounded by `_esp_retry_blocked`.

## Frontend to build (not started)

Read these first:
- `frontend/src/lib/assistantJobsApi.ts`: `validBrowserStep`, `claimBrowserStep` (currently sends only `step_id` and `revision`), `assistantBrowserStepKind` (returns `'readonly'` only for `readonly_v1`), and no `declineBrowserStep` yet.
- `frontend/src/lib/assistantBrowserReadOnly.ts`: `validReadOnlyStep` and `runAssistantBrowserReadOnly`. The pattern to copy: validate first, check the source before and after dispatch, never return partial JSON, 12000-byte limit.
- `frontend/src/components/assistant/AssistantPanel.tsx` (1648 lines): `browserStep` around lines 649–870. Readonly dispatch is around 754–756, the simulation path around 780. The confirm card text is near line 1548.

To do:
1. `frontend/src/lib/assistantBrowserSession.ts`: a validator and runner for the 5 tools. The reads run automatically. The writes run only after the confirm. Success must always return `data_json`.
2. `assistantJobsApi.ts`: route `session_v1`. Send `args_digest` for writes. Add `declineBrowserStep`. `assistantBrowserStepKind` returns `'readonly'` for `session_v1`.
3. `AssistantPanel.tsx`: `browserStep()` dispatches to the session runner. The confirm card shows the exact tool, the arguments, and an effect line from the registry. Confirm and Decline buttons. Cancel is available at all times.
4. `frontend/src/__tests__/assistant-browser-session.test.ts`: must load `backend/tests/fixtures/browser_tools.json` and check that the frontend registry matches it.

Run:
- Vitest: `NODE_OPTIONS="--no-experimental-webstorage" npx vitest run <files>`. Known pre-existing failure: "stores real Pico pin names when routing aliases" in `assistant-browser-board-controls.test.ts`. Check it is still the only failure.
- Typecheck: `npx tsc -p tsconfig.app.json --noEmit > log`. Do not use `npx tsc -b` (it times out).
- ESLint on touched files.

## Decisions that are fixed (do not change without asking the user)

- Browser steps wait up to 24 h. The user can cancel at any time. No refund on timeout or cancel. Billing is unchanged.
- `BROWSER_ESP32_COMPILER_AVAILABLE = false` in `frontend/src/services/browserEsp32/routing.ts` stays false. Ask the user before changing it.
- Generic browser fallback is allowlisted only. Reads run automatically. Writes need the lease plus a per-step user confirm. No "always allow". Unknown tools are refused.
- Browser project writes are design-only. Option B is preferred, Option A is documented. Option B still needs user confirmation before it is built.

## Not verified

- Nothing has been run in a real browser: claim, wait, cancel, confirm card, Uno writes, ESP compile on hardware.
- Gap 1 has not been reproduced against the live frontend.

## Rules for working in this repo

- Do not touch `/home/user/powerx` or `/home/user/fakerecieptdetector`.
- Do not copy code from Velxio or mokxi.
- Never print the contents of `/home/user/.config/powerx-push/github.env`.
- Commit: `git -c user.name="Runable" -c user.email="agent@runable.bot" commit`.
- Push: `GIT_ASKPASS=/home/user/.config/powerx-push/askpass.sh GIT_TERMINAL_PROMPT=0 git push origin HEAD:main`. If rejected, fetch and rebase. Never force, reset, or revert.
- Scratch files go in `/home/user/.tmp/`.
