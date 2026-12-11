/**
 * The design loop's pure logic: the user's spec (what the circuit must do),
 * the design lock (the user asked to keep the design as is), and the text the
 * assistant is given back when the circuit misses the spec or has errors.
 *
 * The store-reading side (running the solve, reading pins) lives in
 * electricalCheck.ts. Nothing here touches the editor, so it is unit-tested
 * directly.
 */

export type SpecQuantity = 'voltage' | 'current' | 'power';

export interface SpecTarget {
  /** Part or board id from the project context. */
  component_id: string;
  /** Required for voltage: the positive pin. */
  pin?: string;
  /** Optional voltage reference pin on the same component; omitted means ground. */
  reference_pin?: string;
  quantity: SpecQuantity;
  min?: number;
  max?: number;
  label?: string;
}

export interface SpecMiss {
  label: string;
  component_id: string;
  quantity: SpecQuantity;
  pin?: string;
  reference_pin?: string;
  value: number | null;
  min?: number;
  max?: number;
  message: string;
}

export interface Finding {
  severity: 'error' | 'warning';
  code: string;
  component_id?: string;
  message: string;
}

export interface PartReading {
  id: string;
  kind: 'board' | 'component';
  type: string;
  /** Pins that are wired. Unwired pins are not listed. */
  pins: Record<string, { net: string; volts: number | null; rms_volts?: number }>;
  /** Resistors only: current through it and power in it, from the solve. */
  current_a?: number;
  power_w?: number;
  /** Resistor AC+DC RMS and mean power over the sampled capture window, when present; sources may not share a common period. */
  current_rms_a?: number;
  power_mean_w?: number;
}

export interface CheckReport {
  solved: boolean;
  converged: boolean;
  /** Transient measurements use AC+DC RMS and mean power over the sampled capture window, not necessarily a common period. */
  measurement_mode?: 'dc-operating-point' | 'transient-rms' | 'transient-incomplete';
  /** Why the circuit could not be solved, when `solved` is false. */
  reason?: string;
  findings: Finding[];
  parts: PartReading[];
  branch_currents_a: Record<string, number>;
  design_locked: boolean;
  spec: SpecTarget[];
  spec_misses: SpecMiss[];
}

/** Model-facing cap on how many spec targets one design can carry. */
export const SPEC_MAX_TARGETS = 20;
/** Feedback rounds the loop gives the model per user message before it stops. */
export const MAX_FIX_ROUNDS = 4;

const QUANTITIES: readonly SpecQuantity[] = ['voltage', 'current', 'power'];

/** Tools that change the hardware. The lock refuses these while it holds. */
export const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'add_board',
  'move_board',
  'remove_board',
  'add_component',
  'set_property',
  'move_component',
  'remove_component',
  'add_wire',
  'remove_wire',
]);

export function isMutatingTool(name: string): boolean {
  return MUTATING_TOOLS.has(name);
}

/** Tools that change the project but not the hardware. The lock lets them through, and they
 * still count as work done when a turn fails part way. */
export const PROJECT_CHANGE_TOOLS: ReadonlySet<string> = new Set(['install_library']);

export const LOCKED_MESSAGE =
  'The design is locked: the user asked to keep it as is. Do not change parts, values or wires. ' +
  'Report the readings and what you would change instead.';

// ── lock ────────────────────────────────────────────────────────────────────

let locked = false;
let spec: SpecTarget[] = [];

export function isDesignLocked(): boolean {
  return locked;
}

export function setDesignLocked(value: boolean): void {
  locked = value;
}

export function getSpec(): SpecTarget[] {
  return spec;
}

export function setSpecTargets(targets: SpecTarget[]): void {
  spec = targets;
}

/** Clears the lock and the spec. Called when the chat is cleared. */
export function resetDesignLoop(): void {
  locked = false;
  spec = [];
}

const LOCK_PATTERNS: readonly RegExp[] = [
  /\b(keep|leave|hold)\b\s+(the\s+|this\s+|my\s+|it\s+)?(design|circuit|build|schematic|layout|board|wiring|parts?)?\s*(exactly\s+|just\s+)?(as is|as-is|unchanged|the same)\b/i,
  /\bdon'?t\s+(change|touch|modify|edit)\s+(the\s+|this\s+|my\s+)?(design|circuit|build|schematic|layout|parts|wiring|values)\b/i,
  /\bdo not\s+(change|touch|modify|edit)\s+(the\s+|this\s+|my\s+)?(design|circuit|build|schematic|layout|parts|wiring|values)\b/i,
  /\bfreeze\s+(the\s+|this\s+|my\s+)?(design|circuit|build)\b/i,
];

const UNLOCK_PATTERNS: readonly RegExp[] = [
  /\bunlock\b/i,
  /\byou can (now )?(change|modify|edit)\b/i,
  /\b(change|modify|edit|redesign|rework) the (design|circuit|build|parts|wiring)\b.*\b(now|again)\b/i,
];

/**
 * Reads a lock or unlock request from a user message. Lock is checked first,
 * so "keep the design as is, do not unlock anything" still locks.
 */
export function lockIntentFromText(text: string): 'lock' | 'unlock' | null {
  const t = text.trim();
  if (!t) return null;
  if (LOCK_PATTERNS.some((re) => re.test(t))) return 'lock';
  if (UNLOCK_PATTERNS.some((re) => re.test(t))) return 'unlock';
  return null;
}

// ── spec ────────────────────────────────────────────────────────────────────

function finiteOrUndefined(v: unknown): number | undefined | typeof NaN {
  if (v === undefined || v === null) return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Validates the `targets` argument of set_spec. Each target needs a part, a
 * quantity, at least one bound, and a pin for voltage. Returns the cleaned
 * targets or the first problem found.
 */
export function parseSpec(
  raw: unknown,
): { ok: true; targets: SpecTarget[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'targets must be an array.' };
  if (raw.length > SPEC_MAX_TARGETS)
    return { ok: false, error: `At most ${SPEC_MAX_TARGETS} spec targets.` };
  const out: SpecTarget[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    if (!t || typeof t !== 'object' || Array.isArray(t))
      return { ok: false, error: `targets[${i}] must be an object.` };
    const entry = t as Record<string, unknown>;
    const componentId = String(entry.component_id ?? '').trim();
    if (!componentId) return { ok: false, error: `targets[${i}].component_id is required.` };
    const quantity = String(entry.quantity ?? '') as SpecQuantity;
    if (!QUANTITIES.includes(quantity))
      return { ok: false, error: `targets[${i}].quantity must be voltage, current or power.` };
    const pin =
      entry.pin === undefined || entry.pin === null ? undefined : String(entry.pin).trim();
    if (quantity === 'voltage' && !pin)
      return { ok: false, error: `targets[${i}]: voltage needs a pin.` };
    let referencePin: string | undefined;
    if (entry.reference_pin !== undefined) {
      if (
        quantity !== 'voltage' ||
        typeof entry.reference_pin !== 'string' ||
        !entry.reference_pin.trim()
      )
        return {
          ok: false,
          error: `targets[${i}].reference_pin must be a nonempty pin name for voltage.`,
        };
      referencePin = entry.reference_pin.trim();
    }
    const min = finiteOrUndefined(entry.min);
    const max = finiteOrUndefined(entry.max);
    if (Number.isNaN(min) || Number.isNaN(max))
      return { ok: false, error: `targets[${i}]: min and max must be numbers.` };
    if (min === undefined && max === undefined)
      return { ok: false, error: `targets[${i}]: give min, max or both.` };
    if (min !== undefined && max !== undefined && min > max)
      return { ok: false, error: `targets[${i}]: min is greater than max.` };
    const label = entry.label === undefined ? undefined : String(entry.label).trim();
    out.push({
      component_id: componentId,
      quantity,
      ...(pin ? { pin } : {}),
      ...(referencePin ? { reference_pin: referencePin } : {}),
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      label:
        label ||
        defaultLabel({ component_id: componentId, quantity, pin, reference_pin: referencePin }),
    });
  }
  return { ok: true, targets: out };
}

function defaultLabel(t: {
  component_id: string;
  quantity: SpecQuantity;
  pin?: string;
  reference_pin?: string;
}): string {
  return t.quantity === 'voltage' && t.pin
    ? t.reference_pin
      ? `${t.component_id}.${t.pin} − ${t.component_id}.${t.reference_pin} voltage`
      : `${t.component_id}.${t.pin} voltage`
    : `${t.component_id} ${t.quantity}`;
}

/** Turns each target into a miss when its measured value is outside min..max. */
export function evaluateSpec(
  targets: readonly SpecTarget[],
  measure: (t: SpecTarget) => { value: number | null; reason?: string },
): SpecMiss[] {
  const misses: SpecMiss[] = [];
  for (const t of targets) {
    const { value, reason } = measure(t);
    const label = t.label ?? defaultLabel(t);
    const range = rangeText(t.min, t.max);
    if (value === null || !Number.isFinite(value)) {
      misses.push({
        label,
        component_id: t.component_id,
        quantity: t.quantity,
        pin: t.pin,
        ...(t.reference_pin !== undefined ? { reference_pin: t.reference_pin } : {}),
        value: null,
        min: t.min,
        max: t.max,
        message: `${label}: could not be measured${reason ? ` (${reason})` : ''}. Wanted ${range}.`,
      });
      continue;
    }
    const low = t.min !== undefined && value < t.min;
    const high = t.max !== undefined && value > t.max;
    if (!low && !high) continue;
    misses.push({
      label,
      component_id: t.component_id,
      quantity: t.quantity,
      pin: t.pin,
      ...(t.reference_pin !== undefined ? { reference_pin: t.reference_pin } : {}),
      value,
      min: t.min,
      max: t.max,
      message: `${label} is ${formatValue(value, t.quantity)}, wanted ${range}.`,
    });
  }
  return misses;
}

function rangeText(min?: number, max?: number): string {
  if (min !== undefined && max !== undefined) return `${min} to ${max}`;
  if (min !== undefined) return `at least ${min}`;
  return `at most ${max}`;
}

function formatValue(value: number, quantity: SpecQuantity): string {
  const abs = Math.abs(value);
  if (quantity === 'voltage') return `${round(value, 3)} V`;
  if (quantity === 'current') {
    return abs < 1 ? `${round(value * 1000, 2)} mA` : `${round(value, 3)} A`;
  }
  return abs < 1 ? `${round(value * 1000, 2)} mW` : `${round(value, 3)} W`;
}

function round(v: number, digits: number): number {
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
}

// ── feedback ────────────────────────────────────────────────────────────────

/**
 * What to tell the model after a check, or null when there is nothing to fix:
 * no errors, no warnings and every spec target met.
 */
export function designFeedback(
  report: CheckReport,
  round: number,
  maxRounds: number,
): string | null {
  const errors = report.findings.filter((f) => f.severity === 'error');
  const warnings = report.findings.filter((f) => f.severity === 'warning');
  const misses = report.spec_misses;
  const clean = errors.length === 0 && warnings.length === 0 && misses.length === 0;
  // Solved and clean: nothing to fix.
  if (report.solved && clean) return null;
  // Not solvable, nothing asked of it, nothing flagged: there is no design yet.
  if (!report.solved && clean && report.spec.length === 0) return null;

  const lines: string[] = [];
  lines.push(
    `Electrical check (round ${round + 1} of ${maxRounds}). The circuit does not yet meet the design.`,
  );
  if (!report.solved) {
    lines.push(
      `The circuit could not be solved: ${(report.reason ?? 'unknown reason').slice(0, 600)}.`,
    );
  }
  // These are synthetic user messages and still face the per-message limit.
  // Keep representative issues, full counts, and tell the model how to fetch
  // the rest; never interpret an omitted error as a clean check.
  const clip = (value: string, max = 500) => (value.length > max ? `${value.slice(0, max)}…` : value);
  for (const f of errors.slice(0, 20))
    lines.push(
      `ERROR [${clip(f.code, 80)}]${f.component_id ? ` ${clip(f.component_id, 128)}` : ''}: ${clip(f.message)}`,
    );
  for (const f of warnings.slice(0, 20))
    lines.push(
      `WARNING [${clip(f.code, 80)}]${f.component_id ? ` ${clip(f.component_id, 128)}` : ''}: ${clip(f.message)}`,
    );
  for (const m of misses.slice(0, 20)) lines.push(`SPEC MISS: ${clip(m.message)}`);
  if (errors.length > 20 || warnings.length > 20 || misses.length > 20)
    lines.push(
      `Showing up to 20 per category: ${errors.length} errors, ${warnings.length} warnings, ${misses.length} spec misses total. Re-run electrical_check to inspect all findings.`,
    );
  if (warnings.some((warning) => warning.code.startsWith('simplified-'))) {
    lines.push(
      'Simplified-model warnings describe simulator limitations, not proven component faults. Explain the missing behavior; do not claim it was verified or repeatedly edit the circuit just to remove the warning.',
    );
  }
  lines.push(
    report.design_locked
      ? 'The design is locked by the user. Do not change it. Explain the issues and what you would change.'
      : 'Fix these with the tools (set_property, add_component, add_wire, remove_wire, ...) where the issue is actionable. ' +
          'Then call electrical_check again. Stop when the errors are gone, the warnings are explained, and the spec is met.',
  );
  return lines.join('\n');
}

/** One line per open issue, for a notice in the chat. */
export function summarizeIssues(report: CheckReport): string[] {
  const out: string[] = [];
  if (!report.solved && report.reason) out.push(report.reason);
  for (const f of report.findings) if (f.severity === 'error') out.push(`${f.code}: ${f.message}`);
  for (const f of report.findings)
    if (f.severity === 'warning') out.push(`${f.code}: ${f.message}`);
  for (const m of report.spec_misses) out.push(m.message);
  return out;
}
