/**
 * RunSession — one run of one circuit, with a time axis.
 *
 * The existing engine solves a circuit and publishes a snapshot
 * (`useElectricalStore.setSolveResult`). That is right for the settle view and
 * wrong for a Simulink-style run, where the user wants "press Run, watch it
 * evolve, and be told what is wrong". Stuffing a clock into
 * `CircuitSimulationService` (104 KB) would make both worse, so this composes
 * them instead: a session owns `t`, the frames, and the diagnostics, and talks
 * to the solver through a port so it can be driven by a fake in tests and by
 * the ngspice worker in the app.
 *
 * Chunking is the load-bearing decision. The vendored WASM restarts every
 * `.tran` at t=0 and never calls the `bg` callback, so there is no native
 * continuation and no in-solve hook — both measured in
 * `src/__tests__/ngspice-transient-continuation.test.ts`. State is therefore
 * carried explicitly: each window is rebuilt with `.ic` values from the previous
 * window's end and run with `uic`, which reproduces the analytic answer to well
 * under a millivolt. `carry` is exactly that state.
 */
import {
  compareDiagnostics,
  isBlocking,
  type Diagnostic,
} from './diagnostics';

/** A window of simulated time handed to the solver. */
export interface RunWindow {
  /** Simulated seconds at the start of this window. */
  tStartS: number;
  /** Simulated seconds at the end. */
  tEndS: number;
  /** Initial conditions for the energy storage, from the previous window. */
  carry: Record<string, number>;
}

/** One published slice of the run: time plus every probed signal at its end. */
export interface RunFrame {
  tS: number;
  /** probe id -> value at t */
  values: Record<string, number>;
  /** True when the solver reported a shortfall inside this window. */
  truncated?: boolean;
}

export type RunPhase =
  | 'idle'
  | 'building'
  | 'solving'
  | 'live'
  | 'done'
  | 'faulted'
  | 'cancelled';

/** The study being run. Chooses the solver and the honest cost expectation. */
export type StudyKind =
  /** DC operating point only. Cheap; what the settle view already does. */
  | 'operating-point'
  /** Phasor sweep. ~50x cheaper than transient; right for grids. */
  | 'steady-state'
  /** Switching transient with every edge resolved. Expensive. */
  | 'switching'
  /** Longer transient against averaged converter models. The useful default. */
  | 'dynamic';

/**
 * Port to the solver. Kept tiny and promise-based so the same session runs
 * against `NgSpiceWorkerAdapter` in the browser and a stub in tests.
 */
export interface RunSolverPort {
  /** Solve one window and return its sampled probes plus the carried state. */
  runWindow(w: RunWindow): Promise<{
    frames: RunFrame[];
    carry: Record<string, number>;
    diagnostics?: Diagnostic[];
  }>;
  /** Static checks that need no solve (topology, ratings, values). */
  inspect?(): Diagnostic[];
  cancel?(): void;
}

export interface RunSessionOptions {
  study: StudyKind;
  /** Simulated seconds to advance per requestAnimationFrame tick. */
  windowS: number;
  /** Hard stop for the session in simulated seconds. */
  stopS: number;
  probes: string[];
  solver: RunSolverPort;
  /** Wall-clock pacing hook. Defaults to rAF when present, else setTimeout. */
  schedule?: (fn: () => void) => () => void;
  onPhase?: (phase: RunPhase, s: RunSession) => void;
  onFrame?: (f: RunFrame, s: RunSession) => void;
  onDiagnostics?: (d: Diagnostic[], s: RunSession) => void;
}

export interface RunSummary {
  phase: RunPhase;
  /** Simulated seconds actually covered — may be < stopS when truncated. */
  simulatedS: number;
  windows: number;
  frames: number;
  /** Wall ms spent solving; the number that says whether live is affordable. */
  solveMs: number;
  blocking: Diagnostic[];
  warnings: Diagnostic[];
  /** True when the run can be presented as a valid answer. */
  valid: boolean;
}

/** Pick a schedule that works in a browser, a worker, and Node tests alike. */
function defaultSchedule(fn: () => void): () => void {
  const g = globalThis as {
    requestAnimationFrame?: (f: () => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  if (typeof g.requestAnimationFrame === 'function') {
    const id = g.requestAnimationFrame(fn);
    return () => g.cancelAnimationFrame?.(id);
  }
  const t = setTimeout(fn, 0);
  return () => clearTimeout(t);
}

export class RunSession {
  readonly study: StudyKind;
  readonly windowS: number;
  readonly stopS: number;
  readonly probes: readonly string[];

  phase: RunPhase = 'idle';
  tS = 0;
  frames: RunFrame[] = [];
  carry: Record<string, number> = {};
  diagnostics: Diagnostic[] = [];
  solveMs = 0;
  windows = 0;

  private readonly solver: RunSolverPort;
  private readonly schedule: (fn: () => void) => () => void;
  private cancelSchedule: (() => void) | null = null;
  private readonly onFrame?: (f: RunFrame, s: RunSession) => void;
  private readonly onPhase?: (p: RunPhase, s: RunSession) => void;
  private readonly onDiagnostics?: (d: Diagnostic[], s: RunSession) => void;
  private running = false;

  constructor(o: RunSessionOptions) {
    if (!(o.windowS > 0)) throw new Error('RunSession: windowS must be > 0');
    if (!(o.stopS > 0)) throw new Error('RunSession: stopS must be > 0');
    if (o.windowS > o.stopS) {
      throw new Error(
        `RunSession: windowS (${o.windowS}) must not exceed stopS (${o.stopS})`,
      );
    }
    this.study = o.study;
    this.windowS = o.windowS;
    this.stopS = o.stopS;
    this.probes = [...o.probes];
    this.solver = o.solver;
    this.schedule = o.schedule ?? defaultSchedule;
    this.onFrame = o.onFrame;
    this.onPhase = o.onPhase;
    this.onDiagnostics = o.onDiagnostics;
  }

  private setPhase(p: RunPhase): void {
    this.phase = p;
    this.onPhase?.(p, this);
  }

  /** Run static inspection first; a blocking fault there means do not solve. */
  private collectStatic(): Diagnostic[] {
    const found = this.solver.inspect?.() ?? [];
    if (found.length) this.publishDiagnostics(found);
    return found;
  }

  private publishDiagnostics(add: Diagnostic[]): void {
    const merged = [...this.diagnostics, ...add];
    // Same code + same anchor means the same finding re-reported each window;
    // keep one, at the strongest severity.
    const byKey = new Map<string, Diagnostic>();
    for (const d of merged) {
      const k = `${d.code}|${d.anchor.componentId ?? ''}|${d.anchor.netName ?? ''}`;
      const prev = byKey.get(k);
      if (!prev || (prev.severity === 'warning' && d.severity === 'error')) {
        byKey.set(k, d);
      }
    }
    this.diagnostics = [...byKey.values()].sort(compareDiagnostics);
    this.onDiagnostics?.(this.diagnostics, this);
  }

  /**
   * Start the run. Resolves when the session is done, faulted or cancelled —
   * the caller never has to poll. `step()` drives one window at a time so a UI
   * can render between them.
   */
  async start(): Promise<RunSummary> {
    if (this.running) return this.summary();
    this.running = true;
    this.setPhase('building');
    const staticFound = this.collectStatic();
    if (staticFound.some(isBlocking)) {
      this.running = false;
      this.setPhase('faulted');
      return this.summary();
    }
    this.setPhase('live');
    this.scheduleNext();
    return this.summary();
  }

  private scheduleNext(): void {
    this.cancelSchedule?.();
    this.cancelSchedule = this.schedule(() => {
      void this.stepAndContinue();
    });
  }

  private async stepAndContinue(): Promise<void> {
    if (!this.running) return;
    try {
      await this.step();
    } catch (err) {
      this.publishDiagnostics([
        {
          code: 'solver-failed',
          severity: 'error',
          phase: 'solver',
          anchor: {},
          message: `The run stopped at t=${this.tS.toPrecision(4)} s: ${
            err instanceof Error ? err.message : String(err)
          }`,
          cause:
            'The solver call threw rather than returning a result, so nothing after this point is known.',
          fix: 'Re-run after the reported fix; if it persists, shorten the window and remove the most recently added part.',
        },
      ]);
      this.running = false;
      this.setPhase('faulted');
      return;
    }
    if (this.tS >= this.stopS - 1e-15 || this.diagnostics.some(isBlocking)) {
      this.running = false;
      this.setPhase(this.diagnostics.some(isBlocking) ? 'faulted' : 'done');
      return;
    }
    this.scheduleNext();
  }

  /** Advance exactly one window. Public so tests and a manual "step" button work. */
  async step(): Promise<RunFrame[]> {
    const tEnd = Math.min(this.tS + this.windowS, this.stopS);
    const w: RunWindow = {
      tStartS: this.tS,
      tEndS: tEnd,
      carry: this.carry,
    };
    const t0 = Date.now();
    const res = await this.solver.runWindow(w);
    this.solveMs += Date.now() - t0;
    this.windows += 1;
    this.carry = res.carry;
    if (res.diagnostics?.length) this.publishDiagnostics(res.diagnostics);
    for (const f of res.frames) {
      this.frames.push(f);
      this.onFrame?.(f, this);
    }
    const last = res.frames[res.frames.length - 1];
    // Trust the solver's own last time when it reports one; the window request
    // is a ceiling, not a promise (a truncated transient stops short).
    this.tS = last && last.tS > this.tS ? last.tS : tEnd;
    return res.frames;
  }

  cancel(): void {
    if (!this.running) return;
    this.running = false;
    this.cancelSchedule?.();
    this.solver.cancel?.();
    this.setPhase('cancelled');
  }

  /** Highest-priority finding, for a one-line banner. */
  headline(): Diagnostic | null {
    return this.diagnostics[0] ?? null;
  }

  summary(): RunSummary {
    const blocking = this.diagnostics.filter(isBlocking);
    return {
      phase: this.phase,
      simulatedS: this.tS,
      windows: this.windows,
      frames: this.frames.length,
      solveMs: this.solveMs,
      blocking,
      warnings: this.diagnostics.filter((d) => !isBlocking(d)),
      // A run that never got going is not a valid run either.
      valid:
        blocking.length === 0 &&
        (this.phase === 'done' || this.phase === 'live'),
    };
  }

  /** Milliseconds of solve per millisecond of simulated time, the live budget. */
  get costPerSimSecond(): number {
    return this.tS > 0 ? this.solveMs / this.tS : 0;
  }
}
