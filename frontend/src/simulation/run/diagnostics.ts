/**
 * Diagnostic — one thing that is wrong (or worth knowing) about a circuit,
 * in a shape that both the run dock and the AI assistant can render.
 *
 * This is the shared vocabulary the Run Cockpit is built on. The verifier
 * already produces `CircuitWarning`s with a code and a message; what it does
 * not carry is enough to *act* on a finding: where on the canvas to look, what
 * the engine actually measured, what limit was broken, and what to do about it.
 * Those four are the difference between an error dialog and a diagnostic.
 *
 * Hard rule for every producer: `cause` explains, `fix` instructs, and both are
 * written for a product/test reader, not for a SPICE log. If a finding cannot
 * carry a useful `fix`, it is a note, not a diagnostic.
 */
import type { WarningCode, WarningSeverity } from '../verify/circuitVerifier';

/** Where a diagnostic came from in the run pipeline. */
export type DiagnosticPhase =
  /** Before any solve: topology, values, ratings known from the catalogue. */
  | 'static'
  /** The solver itself refused or truncated. */
  | 'solver'
  /** Measured from a converged solve and judged against a limit. */
  | 'electrical'
  /** Compared against the user's declared spec (the design loop's target). */
  | 'spec'
  /** Measured on a chunked live run (ripple, transient response, regulation). */
  | 'dynamic';

/** What a finding points at, so the UI can pan there and the model can patch it. */
export interface DiagnosticAnchor {
  /** Canvas component id — the primary handle for click-to-locate. */
  componentId?: string;
  /** Pin on that component, when the finding is pin-specific. */
  pinName?: string;
  /** Netlist net name, when the finding belongs to a net rather than a part. */
  netName?: string;
  /** Wire id, for a finding about a connection rather than a part. */
  wireId?: string;
}

export interface Diagnostic {
  /** Stable, machine-readable. Extends the verifier's codes; see RUNBOOK below. */
  code: DiagnosticCode;
  severity: WarningSeverity;
  phase: DiagnosticPhase;
  anchor: DiagnosticAnchor;
  /** One sentence, units included. Shown as the headline. */
  message: string;
  /** What the engine measured, in SI base units (V, A, W, s, Hz, deg). */
  observed?: number;
  /** The limit `observed` broke, same units. */
  limit?: number;
  /** Unit label for `observed`/`limit`, so the UI never guesses. */
  unit?: string;
  /** Why this happens — the physics, not the symptom. */
  cause: string;
  /** Imperative next step the reader (or the model) can perform. */
  fix: string;
  /** Docs key for a longer explanation; optional but preferred for new codes. */
  docKey?: string;
}

/**
 * Every code a run can emit.
 *
 * The union deliberately reuses `WarningCode` so the verifier's 23 existing
 * checks flow in unchanged, then adds the engine-level and power-level codes
 * that had no home before. New codes go here first, never as a bare string.
 */
export type DiagnosticCode =
  | WarningCode
  // ── engine-level: the solve itself misbehaved ──────────────────────────
  /** Deck rejected: usually two ideal sources, or a net with nothing on it. */
  | 'singular-matrix'
  /** Newton iterations gave up; the published numbers are not trustworthy. */
  | 'non-convergence'
  /** Transient stopped before its stop time (`transientShortfall`). */
  | 'truncated-transient'
  /** A time-varying study was requested but the deck has no varying source. */
  | 'no-time-variation'
  /** Solve took long enough that a live run will drop frames. */
  | 'solve-too-slow'
  // ── power-system level: the classic converter/grid faults ──────────────
  /** Output outside the regulation window under the stated load. */
  | 'out-of-regulation'
  /** Peak-to-peak output ripple above the allowed band. */
  | 'excess-ripple'
  /** Converter duty pinned near 0 or 1 — it cannot reach the setpoint. */
  | 'duty-saturated'
  /** Inductor never returns to its starting current within a cycle. */
  | 'inductor-no-reset'
  /** Reverse recovery / shoot-through window overlaps conduction. */
  | 'shoot-through-risk'
  /** Switch or diode dissipating beyond its package rating. */
  | 'switch-overdissipation'
  /** Heatsink needed is larger than the one assumed. */
  | 'thermal-overrun'
  /** Battery charging above its C-rate, or discharged below its floor. */
  | 'battery-c-rate'
  /** AC waveform far from sinusoidal. */
  | 'excess-thd'
  /** Three-phase magnitudes or angles not balanced. */
  | 'phase-imbalance'
  /** Grid frequency estimate outside tolerance. */
  | 'frequency-off-nominal'
  /** Power factor poor enough to be worth naming. */
  | 'low-power-factor'
  /** Control loop would oscillate or diverge if closed. */
  | 'unstable-loop';

/** Codes that must block a run from being presented as valid. */
const BLOCKING: ReadonlySet<DiagnosticCode> = new Set<DiagnosticCode>([
  'solver-failed',
  'singular-matrix',
  'non-convergence',
  'source-conflict',
  'short-circuit',
  'reverse-polarity',
  'shoot-through-risk',
  'unstable-loop',
]);

export function isBlocking(d: Diagnostic): boolean {
  return d.severity === 'error' && BLOCKING.has(d.code);
}

/**
 * Deterministic order for a diagnostics list: blocking first, then severity,
 * then phase (static before dynamic — a wiring bug explains the ripple), then
 * code so two runs of the same circuit list identically.
 */
export function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  const bA = isBlocking(a) ? 0 : 1;
  const bB = isBlocking(b) ? 0 : 1;
  if (bA !== bB) return bA - bB;
  if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1;
  const phaseOrder: DiagnosticPhase[] = [
    'static',
    'solver',
    'electrical',
    'spec',
    'dynamic',
  ];
  const pA = phaseOrder.indexOf(a.phase);
  const pB = phaseOrder.indexOf(b.phase);
  if (pA !== pB) return pA - pB;
  return a.code.localeCompare(b.code);
}

/** Deduplicate, keeping the strongest statement about the same thing. */
export function dedupeDiagnostics(list: Diagnostic[]): Diagnostic[] {
  const best = new Map<string, Diagnostic>();
  for (const d of list) {
    const key = `${d.code}|${d.anchor.componentId ?? ''}|${d.anchor.pinName ?? ''}|${d.anchor.netName ?? ''}`;
    const prev = best.get(key);
    if (!prev || (prev.severity === 'warning' && d.severity === 'error')) {
      best.set(key, d);
    }
  }
  return [...best.values()].sort(compareDiagnostics);
}
