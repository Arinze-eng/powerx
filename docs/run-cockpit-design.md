# PowerX as a browser Simulink — engine design

Status: proposal, with the engine constraints already measured and pinned by tests.

The ask: press **Run** and watch the whole circuit happen; when something is wrong,
a screen says what and why; the AI assistant drives the same engine rather than a
weaker copy of it; and power systems (converters, inverters, machines, grids) get
first-class treatment instead of being hand-written as SPICE cards.

Short answer: **yes, and the hard part already exists.** The missing pieces are a
time axis, one diagnostics surface, and a control-block layer. Everything below is
grounded in measurements against the vendored ngspice WASM, not assumptions.

---

## 1. What the engine actually is today

```
canvas (useSimulatorStore: components, wires, boards)
  -> storeAdapter.buildInputFromStore()        frontend/src/simulation/spice/storeAdapter.ts
  -> NetlistBuilder                            .../spice/NetlistBuilder.ts   (Union-Find -> nets -> cards)
  -> MixedModeScheduler                        .../spice/MixedModeScheduler.ts
  -> SolverPort adapters                       .../spice/adapters/{NgSpiceWorkerAdapter,NgSpiceNodeAdapter,FakeSolverAdapter}
  -> vendored ngspice WASM (worker)            .../spice/wasm/ngspice-interactive-worker.js
  -> ElectricalStore.setSolveResult()          frontend/src/store/useElectricalStore.ts
  -> ElectricalOverlay / meters / oscilloscope frontend/src/components/{analog-ui,components-instruments,simulator}
```

Already good enough to build on:

- Real ngspice in the browser, in a worker, behind a clean `SolverPort` hexagonal
  port. Two adapters plus a fake means the engine is already swappable.
- `.op`, `.tran` **and** `.ac` are all reachable (`runNetlist.detectAnalysis`).
- A genuine pre-flight fault engine: `simulation/verify/circuitVerifier.ts` carries
  23 typed fault codes (short-circuit, source-overload, led-overcurrent,
  transistor-overpower, reverse-polarity, unpowered-net, no-return-path, …) and
  `verifyFromStore.ts` is shared by the Run button *and* the assistant.
- `solverFaultReporter.ts` already turns a dead solve ("singular matrix") into a
  sentence a user can read. This is the seed of the diagnostics screen.
- Mixed digital/analogue co-simulation: MCU pin edges drive `alter`s, ADCs read
  solved node voltages. Multi-domain co-simulation is the thing people fail at in
  Simulink clones, and it is already here.
- `power-part-*` primitives: MOSFET/diode/IGBT/SiC, H-bridge, rectifier bridge,
  buck/boost/buck-boost/sepic/flyback/forward, solar panel, Li-ion, AC/DC supply,
  transformer with coupled inductors, ACS712, e-stop. This is a real power catalogue.

## 2. Measured constraints (these decide the architecture)

Pinned by `src/__tests__/ngspice-transient-continuation.test.ts`,
`src/__tests__/ngspice-phasor-analysis.test.ts` and
`src/__tests__/ngspice-engine-capability.test.ts`. Run them before changing anything
in this area.

| # | Finding | Consequence |
|---|---------|-------------|
| 1 | The `bg` callback is passed to `ngSpice_Init` but **never invoked** by this build (measured 0 calls across 5 signatures, run completed anyway). | No in-solve hook. You cannot pause the solver mid-run, so you cannot inject a control law at every timestep *inside* a transient. |
| 2 | A repeated `.tran` **restarts at t = 0**. A second run to 3 ms yields `time` starting at 0 with 318 points, not 100. | No native streaming. This is what `analogScopeFeed.ts` means by "there is no streaming transient", and why the scope re-triggers a fresh capture instead of scrolling. |
| 3 | Carrying state by hand — `.ic` on energy-storage nodes + `uic`, rebuilt per window — reproduces the analytic answer to **< 5 mV** (max 1.46e-5 V error over 4 stitched 1 ms chunks). | **A chunked, resumable, live engine is achievable on the existing WASM.** This is the unlock; it contradicts the current assumption that it is not. |
| 4 | Switching stage (100 kHz buck, 50 ns step, 2 ms): one-shot 821 ms wall / 51 219 points; chunked 22.6 ms per 50 µs window; stitched end value agrees with one-shot to 0.2 mV. | ~20 fps live update is affordable for a small power stage, and chunking costs only ~2 ms of the ~22 ms frame. Chunk overhead is not the problem; solver size is. |
| 5 | `.ac` gives interleaved complex vectors (81 points, `flags & 2`) in **16 ms**, and finds series resonance within a sweep step. | Phasor domain works and is ~50x cheaper than transient. This is how grid/machine-scale problems get to be interactive. |

### Two engine gotchas that cost real debugging time

Both are now encoded in `src/__tests__/helpers/ngspiceHarness.ts` — use it rather
than re-deriving them:

1. **One distinct JS function per `ngSpice_Init` callback slot.** `addFunction`
   returns the slot already bound to a given function *regardless of the signature
   asked for*, so passing one shared closure to six slots hands ngspice a mismatched
   signature and it traps with `null function or function signature mismatch`.
2. **For `.ac`, `vecinfo.realData` is NULL.** Both components live interleaved
   (re, im) at the *imaginary* pointer. Any reader that treats a null `realData` as
   "no data" sees every phasor vector as empty — which looks exactly like the sweep
   having failed.

### Repo state note

`component-to-spice.test.ts` asserts that every mapped `metadataId` has a minimal
fixture. Commits `da9bdf5` and `f198e52` added six power parts without adding
fixtures, so **`main` was red before this branch** (116 passed / 1 failed). The six
fixtures are included here; the file is now 123 passed. Worth wiring that suite into
a pre-push hook, since the guard only fires after the fact.

Two of these are load-bearing for the design:

- **No per-timestep hook** means control loops cannot be free inside a switching
  transient. Either the control law becomes part of the deck (behavioural sources /
  `.subckt`, solved by ngspice itself, which *does* work per timestep because it is
  inside the solver), or the loop closes **between chunks**, which costs one
  round-trip and one deck rebuild per frame.
- **Cheap `.ac` + expensive `.tran`** means the product must expose *which* solver
  ran. "Run" for a grid study should mean phasor; "Run" for a gate-drive loss study
  should mean transient. Simulink makes the same split with its powerlib block sets.

## 3. What "like Simulink" actually decomposes into

Simulink is not one feature. It is five, and three of them you already have:

1. **A model** (block diagram / schematic) — you have a schematic.
2. **An engine that advances time** — you have solve-on-change, not a time axis.
3. **Scopes you can pull off any signal** — you have probes and a scope, but
   channels are wired to board pins and nets, not to *expressions*.
4. **A diagnostics window** (the thing that says "algebraic loop in block 4") — you
   have a modal pre-flight check that appears once, before Run.
5. **A validation/conformance suite** you trust before pushing — you have 200+ vitest
   files and an examples smoke suite.

The unique feature is therefore not "add Simulink". It is **make the engine's time
axis, its measurements, and its faults visible as one continuous surface** that both
the human and the assistant read. Working name: **Run Cockpit**.

## 4. Proposed architecture

### 4.1 `RunSession` — one authoritative run, one place

New: `frontend/src/simulation/run/`

```
RunSession.ts        owns the state machine: idle -> building -> solving -> live -> done | faulted
                     publishes progress + every frame; never touches React
diagnostics.ts       Diagnostic = { code, severity, phase, anchor{componentId?,pin?,net?},
                                    observed, limit, cause, fix, docKey }
metrics.ts           ripple, RMS, THD, settling time, efficiency, duty, thermal rise, SoC
blocks.ts            the control-domain block graph (see 4.4)
report.ts            serialises a RunSession into the JSON the panel and the assistant share
```

Why a session object instead of more store fields: `CircuitSimulationService.ts` is
104 KB and `componentToSpice.ts` is 118 KB. Adding a time axis into those files
in-place is how the next two years of this codebase become unwritable. A session
composes them.

### 4.2 Two clocks, and be honest about which is running

- **Settle clock (today).** Solve-on-edit, publish operating point, overlay shows
  volts. Keep it; it is what makes the tool feel alive while drawing.
- **Sim clock (new).** `t` advances in chunks using finding #3. Each chunk:
  rebuild deck with carried `.ic`, run one window, publish frame, push `t`.
  Wall-clock pacing, not real-time claims. The UI reads "simulated 4.2 ms in
  0.9 s", never "real time".

`runPlan` picks the solver per study type:
`operating-point` (op) · `steady-state` (ac/phasor) · `switching` (tran) ·
`dynamic` (tran + control law in-deck).

### 4.3 Diagnostics as the primary surface (the "screen showing what is wrong")

Today `CircuitVerificationModal` is a modal that blocks Run and disappears. Upgrade
it to a persistent dock fed by `RunSession`:

- every `CircuitWarning` code becomes a `Diagnostic` with a `cause` and a `fix`
- add the ones SPICE knows but nobody surfaces: singular matrix *naming the node*,
  time-axis truncation (`transientShortfall` already computes it), non-convergence
  iterations, un-powered rail, floating net, initial-condition inconsistency
- **click a diagnostic -> the canvas pans to and pulses the offending part**. The
  store has `selectedWireId` and component selection already; this is a call, not a
  subsystem.
- each diagnostic carries a `docKey` so the same string can render in the assistant's
  reply. One vocabulary, two surfaces.

### 4.4 The genuinely new engine work: a control block domain

This is the part Simulink has and SPICE does not: **causal signal flow**.
`PID / PLL / dq0 / Clarke / lookup / saturation / rate limiter / unit delay /
transfer function`, with sample times, feeding the power stage.

Two implementation routes, and the measured constraints pick one:

- **Route A — compile blocks *into* the deck (recommended first).** Each block
  becomes behavioural SPICE: `B` sources, G sources, `.subckt`, and for discrete
  blocks a `t`-piecewise expression. Because this is inside ngspice, it evaluates
  every timestep for free and dodges finding #1 entirely. It reuses
  `componentToSpice.ts`, `NetlistBuilder`, and every existing meter/probe with zero
  new solver code. Averaged-switch models (the standard trick for converters) make
  a buck converge in ~200 points instead of 51 000 — turning finding #4's 821 ms
  into single-digit ms.
- **Route B — a second solver beside ngspice.** Own state-space integration in TS
  (or Rust->WASM), exchanging `V`/`I` with the deck once per chunk. More faithful,
  genuinely Simulink-shaped, but every exchange costs a round trip that finding #1
  says you cannot avoid, and it means owning a stiff solver. Do this later, per
  request, for machine faults / EMT studies.

Start with A. A block diagram that compiles to SPICE gives 80% of the feel at 10% of
the risk, and `PowerBlockElement` already proves the pattern for `logic-gate-*`: a
canvas component with an alias table into `componentToSpice`.

### 4.5 Assistant parity, for free

The assistant already has `electrical_check`, `set_spec`, `audit_wiring` and a design
lock + fix-round loop (`components/assistant/designLoop.ts`, `electricalCheck.ts`).
It is missing *measurement*. Add:

- `run_study(study, until_s)` -> runs a `RunSession`, returns metrics
- `read_diagnostics()` -> the same `Diagnostic[]` the dock renders
- `sweep(param, from, to, points)` -> the classic power task: "find the duty that
  holds 12 V at 3 A", which today the model can only guess at

Because the dock and the assistant both read `report.ts`, the assistant literally
sees what the user sees. That is the requirement, satisfied by construction rather
than by prompting.

## 5. Build order (each step shippable alone)

### Already landed on this branch (step 1, plus the fixture fix)

| File | What it is |
|---|---|
| `frontend/src/simulation/run/diagnostics.ts` | `Diagnostic` model: code, severity, phase, canvas anchor, observed/limit/unit, cause, fix. Reuses the verifier's 23 codes and adds 15 engine + power-system codes. `isBlocking`, `compareDiagnostics`, `dedupeDiagnostics`. |
| `frontend/src/simulation/run/RunSession.ts` | The time axis. Window-by-window state carry, phase machine (`idle → building → live → done \| faulted \| cancelled`), frame + diagnostic publishing, `RunSummary`, `costPerSimSecond`. Solver reached only through `RunSolverPort`, so it is testable with a stub and needs no store. |
| `frontend/src/simulation/run/metrics.ts` | The power measurements: `ripple`, `rms`, `thd`, `dominantFrequency`, `lastCycles`, `settlingTime`, `averagePower`, `efficiency`, `dutyCycle`, `phaseDeg`, `socDeltaAh`. Pure functions, no I/O. |
| `frontend/src/__tests__/helpers/ngspiceHarness.ts` | Reusable in-process ngspice harness (see the two gotchas above). |
| `frontend/src/__tests__/ngspice-transient-continuation.test.ts` | Pins findings 1–3 against the real WASM. |
| `frontend/src/__tests__/ngspice-phasor-analysis.test.ts` | Pins finding 5, and asserts the series-resonance peak lands within one sweep step of `1/(2π√LC)`. |
| `frontend/src/__tests__/run-session.test.ts` | 9 tests: window advance, carry handoff, truncation honesty, blocking-fault short-circuit, solver exception → readable fault, diagnostic dedupe/upgrade, cancel. |
| `frontend/src/__tests__/run-metrics.test.ts` | 15 tests, each metric checked against a closed-form answer. |

`metrics.ts` was written against analytic ground truth, which caught two real bugs
before they reached the app: harmonic projection at half frequency (reported a pure
sine as 359 % THD) and trusting a one-crossing "period" from a charging ramp (which
silently disabled the start-up trim). Both are now pinned by tests.

### Remaining

| Step | Ships | Risk | Note |
|---|---|---|---|
| 2 | Diagnostics dock replacing the modal, with click-to-locate | low | reuses existing codes + `solverFaultReporter` |
| 3 | `RunSolverPort` implementation over `NgSpiceWorkerAdapter`, carrying `.ic` per window | **medium** | the unlock from finding #3; needs a worker-side incremental reader, which `NgSpiceWorkerAdapter` already sketches |
| 4 | `run_study` / `read_diagnostics` / `sweep` tools + report JSON shared with assistant | low | mostly wiring |
| 5 | Control blocks compiled to behavioural SPICE (Route A), averaged-switch converter models | medium | biggest capability jump for power systems |
| 6 | Phasor mode for grids (finding #5), machine/emtdc later | high | defer until 1–5 are used |

## 6. Honest limits

- **Real-time is out of reach for switching stages.** 22 ms per 50 µs window is
  ~440x slower than wall clock. "Live" means ~20 fps of *simulated* progress, which
  is exactly what Simulink's normal mode is too. Never market it as real-time.
- **39 MB WASM chunk** is already lazy-loaded behind a toolbar toggle; anything
  added must stay off the critical path.
- **No per-timestep hook** (finding #1) is a hard ceiling on Route B fidelity. If a
  future vendored ngspice build calls `bg`, step 3 gets dramatically better; that is
  worth re-running the capability test on every vendored upgrade.
- **CLA**: this repo is AGPLv3 + commercial dual-licensed with a signed-CLA gate on
  PRs, so contributions must be authored by the account that has signed it.
