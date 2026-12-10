/** Read-only assistant instruments. Uses a dedicated browser WASM worker so a
 * diagnostic solve never replaces the running emulator's SPICE deck. */
import { z } from 'zod';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { buildNetlist, type BuildNetlistResult } from '../../simulation/spice/NetlistBuilder';
import { buildInputFromStore } from '../../simulation/spice/storeAdapter';
import { isSpiceMapped, periodicSourceHz } from '../../simulation/spice/componentToSpice';
import { NgSpiceWorkerAdapter } from '../../simulation/spice/adapters/NgSpiceWorkerAdapter';
import type { SolveAnalysis } from '../../simulation/spice/ports/SolverPort';
import { interpolateAt, spanStats } from '../../simulation/spice/waveformStats';
import { transientShortfall } from '../../simulation/spice/transientShortfall';
import { circuitReadoutSignature } from '../../simulation/spice/circuitReadoutSignature';
import type { ToolOutcome } from './assistantTools';

const endpoint = z.union([
  z.object({ component_id: z.string().min(1).max(128), pin: z.string().min(1).max(128) }).strict(),
  z.object({ ground: z.literal(true) }).strict(),
]);
const pair = { positive: endpoint, negative: endpoint };
const timeWindow = z
  .object({ start_s: z.number().finite().min(0), end_s: z.number().finite().positive().max(2) })
  .strict()
  .refine((w) => w.end_s > w.start_s, 'end_s must exceed start_s');
const probe = z
  .object({
    ...pair,
    measurement: z.enum(['dc', 'rms', 'min', 'max', 'peak_abs', 'peak_to_peak']),
    window: timeWindow.optional(),
    max_step_s: z.number().finite().positive().optional(),
  })
  .strict()
  .refine(
    (p) => (p.measurement === 'dc' ? !p.window && p.max_step_s === undefined : !!p.window),
    'Provide a window for transient measurements only',
  );
const scope = z
  .object({
    signals: z
      .array(
        z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('voltage'), ...pair }).strict(),
          z
            .object({ kind: z.literal('branch_current'), branch_id: z.string().min(1).max(128) })
            .strict(),
        ]),
      )
      .min(1)
      .max(4),
    window: timeWindow,
    max_step_s: z.number().finite().positive().optional(),
    max_points_per_signal: z.number().int().min(0).max(256).default(0),
  })
  .strict();

type Endpoint = z.infer<typeof endpoint>;
type Signal = z.infer<typeof scope>['signals'][number];
type Window = z.infer<typeof timeWindow>;
type Resolved =
  | { kind: 'voltage'; positive_net: string; negative_net: string }
  | { kind: 'branch_current'; branch_id: string; from_net: string; to_net: string };

function failure(status: string, error: string, extra: Record<string, unknown> = {}): ToolOutcome {
  return { ok: false, data: { status, error, ...extra } };
}

export function resolveMeasurement(deck: BuildNetlistResult, signal: Signal): Resolved | null {
  if (signal.kind === 'branch_current') {
    const branch = deck.voltageSources.find(
      (id) => id.toLowerCase() === signal.branch_id.toLowerCase(),
    );
    if (!branch) return null;
    const card = deck.netlist.split('\n').find((line) => line.split(/\s/, 1)[0] === branch);
    const [, from, to] = card?.split(/\s+/) ?? [];
    return from && to
      ? { kind: signal.kind, branch_id: branch.toLowerCase(), from_net: from, to_net: to }
      : null;
  }
  const net = (lead: Endpoint) =>
    'ground' in lead ? '0' : deck.pinNetMap.get(`${lead.component_id}:${lead.pin}`);
  const a = net(signal.positive);
  const b = net(signal.negative);
  if (!a || !b || !deck.sourcedNets.has(a) || !deck.sourcedNets.has(b)) return null;
  if (deck.floatingGroupByNet.get(a) !== deck.floatingGroupByNet.get(b)) return null;
  return { kind: signal.kind, positive_net: a, negative_net: b };
}

function vectors(signal: Resolved): string[] {
  return signal.kind === 'branch_current'
    ? [`i(${signal.branch_id})`]
    : [signal.positive_net, signal.negative_net]
        .filter((net) => net !== '0')
        .map((net) => `v(${net})`);
}

/** Require at least three reasonably consistent cycles; never copy the source's frequency. */
function detectedFrequency(
  time: number[],
  values: number[],
  window: Window,
  center: number,
  swing: number,
): number | null {
  if (!(swing > 1e-9)) return null;
  const crossings: number[] = [];
  const band = swing * 0.1;
  let armed = false;
  let candidate: number | null = null;
  for (let i = 1; i < time.length; i++) {
    if (time[i] < window.start_s) continue;
    if (time[i - 1] > window.end_s) break;
    const a = values[i - 1];
    const b = values[i];
    if (a <= center - band) {
      armed = true;
      candidate = null;
    }
    if (armed && a < center && b >= center) {
      candidate = time[i - 1] + ((time[i] - time[i - 1]) * (center - a)) / (b - a);
    }
    if (armed && candidate !== null && b >= center + band) {
      if (candidate >= window.start_s && time[i] <= window.end_s) crossings.push(candidate);
      armed = false;
    }
  }
  if (crossings.length < 4) return null;
  const period = (crossings.at(-1)! - crossings[0]) / (crossings.length - 1);
  return period > 0 &&
    crossings.slice(1).every((t, i) => Math.abs((t - crossings[i]) / period - 1) <= 0.05)
    ? 1 / period
    : null;
}

export function summarizeMeasurement(
  time: number[],
  values: number[],
  window: Window,
  maxPoints = 0,
) {
  if (
    time.length !== values.length ||
    !(time[0] <= window.start_s) ||
    !(time.at(-1)! >= window.end_s)
  )
    return null;
  const stats = spanStats(time, values, { from: window.start_s, to: window.end_s });
  if (!stats || Object.values(stats).some((value) => !Number.isFinite(value))) return null;
  const preview: [number, number][] = [];
  if (maxPoints === 1) preview.push([window.start_s, interpolateAt(time, values, window.start_s)]);
  if (maxPoints > 1) {
    // Preserve endpoints and interior extrema in time buckets. Stats above
    // never depend on graph resolution.
    preview.push([window.start_s, interpolateAt(time, values, window.start_s)]);
    const bins = Math.floor((maxPoints - 2) / 2);
    let i = 0;
    for (let b = 0; b < bins; b++) {
      const end = window.start_s + ((window.end_s - window.start_s) * (b + 1)) / bins;
      let lo = -1;
      let hi = -1;
      for (; i < time.length && time[i] < end; i++) {
        if (time[i] <= window.start_s) continue;
        if (lo < 0 || values[i] < values[lo]) lo = i;
        if (hi < 0 || values[i] > values[hi]) hi = i;
      }
      if (lo >= 0)
        for (const j of [...new Set([lo, hi])].sort((a, c) => a - c))
          preview.push([time[j], values[j]]);
    }
    preview.push([window.end_s, interpolateAt(time, values, window.end_s)]);
  }
  return {
    ...stats,
    peak_abs: stats.peak,
    peak_to_peak: stats.max - stats.min,
    frequency_hz: detectedFrequency(
      time,
      values,
      window,
      (stats.min + stats.max) / 2,
      stats.max - stats.min,
    ),
    ...(preview.length ? { samples: preview } : {}),
  };
}

let busy = false;
let revisionCounter = 0;
const STEP_BUDGET = 20_000;
const TIMEOUT_MS = 12_000;

export async function runAssistantMeasurement(
  name: 'probe_voltage' | 'inspect_waveform',
  args: unknown,
): Promise<ToolOutcome> {
  const requestedProbe = name === 'probe_voltage' ? probe.safeParse(args) : undefined;
  const requestedScope = name === 'inspect_waveform' ? scope.safeParse(args) : undefined;
  const invalid = [requestedProbe, requestedScope].find((r) => r && !r.success);
  if (invalid && !invalid.success)
    return failure('invalid_input', invalid.error.issues[0]?.message ?? 'Invalid arguments');
  const p = requestedProbe?.success ? requestedProbe.data : undefined;
  const s = requestedScope?.success ? requestedScope.data : undefined;
  const window = p?.window ?? s?.window;
  const signals: Signal[] = p
    ? [{ kind: 'voltage', positive: p.positive, negative: p.negative }]
    : s!.signals;
  if (typeof Worker === 'undefined')
    return failure('browser_required', 'The ngspice browser worker is required.');
  if (busy)
    return failure('busy', 'Another browser probe is running. Try again after it finishes.');
  const canvas = useSimulatorStore.getState();
  if (canvas.components.length + canvas.boards.length > 300 || canvas.wires.length > 1200)
    return failure('budget_exceeded', 'This circuit exceeds the assistant measurement size limit.');
  const revision = ++revisionCounter;
  const signature = circuitReadoutSignature(canvas);
  let lastState = canvas;
  let stale = false;
  const unsubscribe = useSimulatorStore.subscribe((state) => {
    if (
      state.components !== lastState.components ||
      state.wires !== lastState.wires ||
      state.boards !== lastState.boards ||
      state.burntComponents !== lastState.burntComponents ||
      state.hydrationSeq !== lastState.hydrationSeq
    ) {
      stale ||= circuitReadoutSignature(state) !== signature;
    }
    lastState = state;
  });
  busy = true;
  let worker: NgSpiceWorkerAdapter | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    // Supply rails and analog parts only. Do not synthesize or pretend to sample firmware GPIO.
    const input = buildInputFromStore({
      components: canvas.components.filter((part) => !canvas.burntComponents?.has(part.id)),
      wires: canvas.wires,
      boards: canvas.boards.map((b) => ({ id: b.id, boardKind: b.boardKind, pinStates: {} })),
    });
    const fastestHz = Math.max(
      0,
      ...input.components
        .map(periodicSourceHz)
        .filter((hz): hz is number => typeof hz === 'number' && hz > 0),
    );
    const step = window
      ? Math.min(
          window.end_s / 2048,
          fastestHz > 0 ? 1 / (fastestHz * 40) : Infinity,
          p?.max_step_s ?? s?.max_step_s ?? Infinity,
        )
      : undefined;
    if (window && (!step || window.end_s / step > STEP_BUDGET))
      return failure(
        'budget_exceeded',
        'Use an earlier end time or a coarser max_step_s; the requested transient is too large.',
      );
    const analysis: SolveAnalysis =
      window && step
        ? { kind: 'tran', step: String(step), stop: String(window.end_s), maxStep: String(step) }
        : { kind: 'op' };
    // Same topology for either analysis; the dedicated worker explicitly runs the requested analysis.
    const deck = buildNetlist({ ...input, analysis: { kind: 'op' } });
    const resolved = signals.map((signal) => resolveMeasurement(deck, signal));
    const base = {
      capture_revision: revision,
      analysis: analysis.kind,
      window: window ?? null,
      mode: 'analog_snapshot_no_firmware_gpio',
      max_step_s: step ?? null,
    };
    if (resolved.some((signal) => signal === null))
      return failure(
        'unmeasurable',
        'A probe point is unwired, lacks a SPICE model, has no defined shared reference, or the branch ID is unsupported.',
        {
          ...base,
          unresolved_signals: resolved.flatMap((r, i) => (r ? [] : [i])),
          available_branch_ids: deck.voltageSources.slice(0, 40).map((id) => id.toLowerCase()),
        },
      );
    worker = new NgSpiceWorkerAdapter();
    const solver = worker;
    const selected = resolved as Resolved[];
    const requested = [...new Set(selected.flatMap(vectors))];
    const result = await Promise.race([
      (async () => {
        await solver.loadCircuit(deck.netlist);
        return solver.solve(analysis, { vectorsOfInterest: requested });
      })(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Browser measurement timed out')), TIMEOUT_MS);
      }),
    ]);
    if (stale)
      return failure(
        'stale',
        'The canvas changed during the measurement. Retry on the current circuit.',
        base,
      );
    const shortfall = transientShortfall(analysis, result.timeAxis);
    if (shortfall) return failure('incomplete', shortfall, base);
    if (result.timeAxis.length > 100_000)
      return failure('budget_exceeded', 'Too many capture points; shorten the transient.', base);
    const warnings = [
      ...result.warnings.slice(0, 8),
      'Analog snapshot only; not a physical safety check. Breakdown, protection and thermal behavior depend on the part model.',
    ];
    const unmapped = canvas.components.filter(
      (part) => !isSpiceMapped(part.metadataId) && !part.metadataId.startsWith('instr-'),
    );
    if (unmapped.length)
      warnings.push(
        `${unmapped.length} part(s) have no direct SPICE mapping: ${unmapped
          .slice(0, 8)
          .map((part) => part.id)
          .join(', ')}`,
      );
    if (
      result.warnings.some((msg) =>
        /timestep too small|simulation\(s\) aborted|no convergence|fatal error/i.test(msg),
      )
    )
      return failure('solver_error', 'The solver reported an unsuccessful analysis.', {
        ...base,
        warnings,
      });
    const time = Array.from(result.timeAxis);
    const count = window ? time.length : 1;
    const read = (key: string) => {
      const v = result.vectors.get(key);
      return v && !v.imag && v.real.length === count ? v.real : null;
    };
    const measurements = selected.map((signal) => {
      const node = (net: string) => (net === '0' ? new Float64Array(count) : read(`v(${net})`));
      const a =
        signal.kind === 'voltage' ? node(signal.positive_net) : read(`i(${signal.branch_id})`);
      const b = signal.kind === 'voltage' ? node(signal.negative_net) : null;
      if (!a || (signal.kind === 'voltage' && !b)) return null;
      const values = Array.from(a, (v, i) => v - (b?.[i] ?? 0));
      if (window) return summarizeMeasurement(time, values, window, s?.max_points_per_signal);
      return Number.isFinite(values[0]) ? { dc: values[0] } : null;
    });
    if (measurements.some((m) => !m))
      return failure(
        window ? 'incomplete' : 'unmeasurable',
        'A required solver vector is missing, invalid, or does not cover the window.',
        { ...base, warnings },
      );
    if (p) {
      const m = measurements[0]!;
      const value = 'dc' in m ? m.dc : p.measurement !== 'dc' ? m[p.measurement] : undefined;
      if (value === undefined || !Number.isFinite(value))
        return failure('unmeasurable', 'No valid reading was returned for this measurement.', {
          ...base,
          warnings,
        });
      return {
        ok: true,
        data: {
          ...base,
          status: 'ok',
          warnings,
          endpoints: selected[0],
          measurement: p.measurement,
          reading_v: value,
        },
      };
    }
    return {
      ok: true,
      data: {
        ...base,
        status: 'ok',
        warnings,
        signals: selected.map((signal, i) => ({
          ...signal,
          unit: signal.kind === 'voltage' ? 'V' : 'A',
          ...measurements[i],
        })),
      },
    };
  } catch (error) {
    return failure(
      stale ? 'stale' : 'solver_error',
      error instanceof Error ? error.message : 'Browser measurement failed.',
    );
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    worker?.dispose();
    unsubscribe();
    busy = false;
  }
}
