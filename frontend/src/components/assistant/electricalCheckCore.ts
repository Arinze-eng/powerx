import { isSpiceMapped } from '../../simulation/spice/componentToSpice';
import type { PreflightState } from '../../simulation/verify/preflightSnapshot';
import type { VerificationResult } from '../../simulation/verify/circuitVerifier';
import type { BuildNetlistResult } from '../../simulation/spice/NetlistBuilder';
import { parseResistance } from '../../simulation/verify/circuitVerifier';
import { senseBranchKey } from '../../simulation/spice/branchKey';
import { lampResistance } from '../../simulation/parts/incandescentModel';
import { readSpan, spanStats, subtract } from '../../simulation/spice/waveformStats';
import type { ElectricalSolveResult, TimeWaveforms } from '../../simulation/spice/types';
import {
  evaluateSpec,
  type CheckReport,
  type Finding,
  type PartReading,
  type SpecTarget,
} from './designLoop';

const FINDINGS_CAP = 30;
const PARTS_CAP = 80;
const BRANCH_CAP = 20;

/** Never hide the fact that diagnostics or model limitations were omitted. */
function capFindings(findings: Finding[]): Finding[] {
  if (findings.length <= FINDINGS_CAP) return findings;
  const visible = findings.slice(0, FINDINGS_CAP - 1);
  const omitted = findings.slice(FINDINGS_CAP - 1);
  const omittedModels = omitted.filter((finding) =>
    finding.code.startsWith('simplified-') || finding.code === 'no-direct-spice-mapping',
  ).length;
  visible.push({
    severity: 'warning',
    code: 'findings-truncated',
    message: `${omitted.length} additional findings omitted${omittedModels ? `, including ${omittedModels} model-coverage limitation(s)` : ''}. Review the circuit before relying on this check.`,
  });
  return visible;
}

// Keep these tied to the actual componentToSpice mappings, not broad part categories.
const MODEL_LIMITATIONS = new Map<string, { code: string; message: string }>([
  [
    'mppt-solar-charger',
    {
      code: 'simplified-mppt-model',
      message:
        'mppt-solar-charger uses a bounded charging approximation, not a dynamic maximum-power-point tracking algorithm. MPPT tracking behavior is not simulated.',
    },
  ],
  [
    'ptc-ruef090',
    {
      code: 'simplified-ptc-model',
      message:
        'ptc-ruef090 is modeled as a fixed 0.15 ohm resistor; PTC trip, reset, and thermal dynamics are not simulated. Do not infer overcurrent protection from this model.',
    },
  ],
  [
    'fuse-5x20',
    {
      code: 'simplified-fuse-model',
      message:
        'fuse-5x20 is modeled as a fixed 0.05 ohm resistor; fuse blowing is not simulated. Do not infer overcurrent protection from this model.',
    },
  ],
  [
    'mov-v10e275p',
    {
      code: 'simplified-mov-model',
      message:
        'mov-v10e275p uses a static symmetric varistor knee; surge energy, tolerance, ageing, and thermal failure are not simulated. Do not infer surge protection from this model.',
    },
  ],
  [
    'scr-bt151-800r',
    {
      code: 'simplified-scr-model',
      message:
        'scr-bt151-800r is modeled as a gate-controlled switch in series with a diode; SCR latching and holding-current behavior are not simulated.',
    },
  ],
  [
    'triac-bta16-600b',
    {
      code: 'simplified-triac-model',
      message:
        'triac-bta16-600b is modeled as a gate-controlled switch; TRIAC commutation is not simulated.',
    },
  ],
  ...['igbt-ikp15n60t', 'igbt-ikw40n120h3'].map(
    (id): [string, { code: string; message: string }] => [
      id,
      {
        code: 'simplified-igbt-model',
        message: `${id} uses a generic voltage-controlled switch and diode; switching tail, thermal, surge, and safe operating area behavior are not simulated.`,
      },
    ],
  ),
]);

function waveformStats(waves: TimeWaveforms | undefined, values: number[] | undefined) {
  if (!waves || !values) return null;
  const span = readSpan(waves.time, waves.period);
  return span ? spanStats(waves.time, values, span) : null;
}

function waveformNet(waves: TimeWaveforms, net: string): number[] | undefined {
  return net === '0' ? new Array<number>(waves.time.length).fill(0) : waves.nodes.get(net);
}

/** Voltage of a net, 0 on ground. null when the solver gave no value. */
function netVolts(solve: ElectricalSolveResult, net: string): number | null {
  if (net === '0') return 0;
  const v = solve.nodeVoltages[net];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

interface ResistorFlow {
  current_a: number;
  power_w: number;
}

/** Current and power of each resistor on the netlist, from its R card and the node voltages. */
function resistorFlows(netlist: string, solve: ElectricalSolveResult, hasReference: (a: string, b: string) => boolean): Map<string, ResistorFlow> {
  const out = new Map<string, ResistorFlow>();
  const re = /^R_(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(netlist)) !== null) {
    const [, id, n1, n2, valStr] = m;
    if (id.endsWith('_sense') || id.endsWith('_load') || id.endsWith('_esr')) continue;
    if (!hasReference(n1, n2)) continue;
    const R = parseResistance(valStr);
    if (!Number.isFinite(R) || R <= 0) continue;
    const v1 = netVolts(solve, n1);
    const v2 = netVolts(solve, n2);
    if (v1 === null || v2 === null) continue;
    const dv = v1 - v2;
    out.set(id, { current_a: dv / R, power_w: (dv * dv) / R });
  }
  return out;
}

const SAFETY_LIMITATION =
  'Simulation and electrical checks are not proof of real electrical safety; the settled AC window may omit startup spikes, and model coverage, isolation, protection, thermal behavior and component ratings require independent qualified review.';

type AssistantCheckReport = CheckReport & { safety_limitation: string };

function unsolved(
  reason: string,
  spec: SpecTarget[],
  findings: Finding[],
  designLocked: boolean,
): AssistantCheckReport {
  return {
    solved: false,
    converged: false,
    reason,
    findings,
    safety_limitation: SAFETY_LIMITATION,
    parts: [],
    branch_currents_a: {},
    design_locked: designLocked,
    spec,
    // Without a solve nothing can be measured, so every target is reported as unmeasured.
    spec_misses: evaluateSpec(spec, () => ({ value: null, reason: 'the circuit is not solved' })),
  };
}

/** Runs the check on the live circuit. Never throws. */
interface ElectricalCheckContext {
  sim: PreflightState;
  spec: SpecTarget[];
  designLocked: boolean;
  hasSubject: () => boolean;
  verify: () => Promise<VerificationResult | null>;
  buildDeck: () => BuildNetlistResult;
  /** Reject artificial references on the saved offline circuit. */
  requireSourcedReference?: boolean;
}

export async function runElectricalCheckOnSnapshot({
  sim, spec, designLocked, hasSubject, verify, buildDeck, requireSourcedReference,
}: ElectricalCheckContext): Promise<AssistantCheckReport> {
  let modelFindings: Finding[] = [];
  try {
    modelFindings = sim.components.flatMap((c): Finding[] => {
      const limitation = MODEL_LIMITATIONS.get(c.metadataId);
      if (limitation) {
        return [{ severity: 'warning', component_id: c.id, ...limitation }];
      }
      if (!isSpiceMapped(c.metadataId)) {
        return [
          {
            severity: 'warning',
            code: 'no-direct-spice-mapping',
            component_id: c.id,
            message: `${c.metadataId} has no direct SPICE mapping; it may use another simulation mechanism. Do not assume its electrical behavior was checked.`,
          },
        ];
      }
      return [];
    });
    if (!hasSubject()) {
      return unsolved(
        'nothing to analyse yet. Place a board or a supply part and wire it.',
        spec,
        capFindings(modelFindings),
        designLocked,
      );
    }

    const result = await verify();
    const findings: Finding[] = [...(result?.errors ?? []), ...(result?.warnings ?? [])].map(
      (w) => ({
        severity: w.severity,
        code: w.code,
        ...(w.componentId ? { component_id: w.componentId } : {}),
        message: w.message,
      }),
    );
    findings.push(...modelFindings);
    const solve = result?.solve;
    if (!result || !solve || !solve.converged) {
      return unsolved(
        solve ? 'the solver did not converge.' : 'the solver returned no result for this circuit.',
        spec,
        capFindings(findings),
        designLocked,
      );
    }

    if (result.transientStatus === 'incomplete' || (result.transientStatus === 'complete' && !result.timeWaveforms)) {
      // A valid DC operating point cannot stand in for a failed AC capture.
      // Keep its diagnostics, but do not allow AC spec targets to pass on DC.
      return {
        ...unsolved('the AC transient did not complete; AC values could not be measured.', spec, capFindings(findings), designLocked),
        converged: true,
        measurement_mode: 'transient-incomplete',
      };
    }

    // The same netlist the solve used, to map pins to nets and find resistor cards.
    const { netlist, pinNetMap, sourcedNets, floatingGroupByNet } = buildDeck();
    const hasReference = (a: string, b: string) => !requireSourcedReference ||
      (sourcedNets.has(a) && sourcedNets.has(b) && floatingGroupByNet.get(a) === floatingGroupByNet.get(b));
    const waves = result.timeWaveforms;

    // Wired pins of one part, by part id.
    const pinsOf = new Map<string, PartReading['pins']>();
    for (const [key, net] of pinNetMap) {
      const sep = key.indexOf(':');
      if (sep < 0) continue;
      const id = key.slice(0, sep);
      const pin = key.slice(sep + 1);
      const bucket = pinsOf.get(id) ?? {};
      const referenced = hasReference(net, '0');
      const rms = waves && referenced ? waveformStats(waves, waveformNet(waves, net))?.rms : undefined;
      bucket[pin] = {
        net,
        volts: referenced ? netVolts(solve, net) : null,
        ...(rms !== undefined ? { rms_volts: rms } : {}),
      };
      pinsOf.set(id, bucket);
    }

    const flows = resistorFlows(netlist, solve, hasReference);
    const parts: PartReading[] = [];
    for (const b of sim.boards) {
      parts.push({ id: b.id, kind: 'board', type: b.boardKind, pins: pinsOf.get(b.id) ?? {} });
    }
    for (const c of sim.components) {
      const flow = flows.get(c.id);
      const reading: PartReading = {
        id: c.id,
        kind: 'component',
        type: c.metadataId,
        pins: pinsOf.get(c.id) ?? {},
        ...(flow ? { current_a: flow.current_a, power_w: flow.power_w } : {}),
      };
      if (waves) {
        const resistor = new RegExp(
          `^R_${escapeRegExp(c.id)}\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)`,
          'm',
        ).exec(netlist);
        if (resistor) {
          const resistance = parseResistance(resistor[3]!);
          const va = waveformNet(waves, resistor[1]!);
          const vb = waveformNet(waves, resistor[2]!);
          if (resistance > 0 && va && vb && hasReference(resistor[1]!, resistor[2]!)) {
            const voltageStats = waveformStats(waves, subtract(va, vb));
            if (voltageStats) {
              reading.current_rms_a = voltageStats.rms / resistance;
              reading.power_mean_w = (voltageStats.rms * voltageStats.rms) / resistance;
            }
          }
        }
      }
      if (c.metadataId === 'incandescent-lamp-230v') {
        // The filament's resistor uses an internal sense node, which is not
        // included in the external node waveform map. Measure the current
        // through the sense source instead of inventing a missing waveform.
        const key = senseBranchKey(c.id);
        const resistance = lampResistance(c.properties.wattage);
        const current = solve.branchCurrents[key];
        if (typeof current === 'number' && Number.isFinite(current)) {
          reading.current_a = current;
          reading.power_w = current * current * resistance;
        }
        const currentStats = waves ? waveformStats(waves, waves.branches.get(key)) : null;
        if (currentStats) {
          reading.current_rms_a = currentStats.rms;
          reading.power_mean_w = currentStats.rms ** 2 * resistance;
        }
      }
      parts.push(reading);
    }

    const branchEntries = Object.entries(solve.branchCurrents)
      .filter(([, v]) => Number.isFinite(v))
      .sort(([, a], [, b]) => Math.abs(b) - Math.abs(a))
      .slice(0, BRANCH_CAP);

    const measure = (t: SpecTarget): { value: number | null; reason?: string } => {
      if (t.quantity === 'voltage') {
        const net = t.pin ? pinNetMap.get(`${t.component_id}:${t.pin}`) : undefined;
        if (!net) return { value: null, reason: `pin ${t.pin} is not wired` };
        if (t.reference_pin !== undefined) {
          const refNet = pinNetMap.get(`${t.component_id}:${t.reference_pin}`);
          if (!refNet) return { value: null, reason: `reference pin ${t.reference_pin} is not wired` };
          if (!hasReference(net, refNet)) return { value: null, reason: 'pins lack a shared sourced reference' };
          if (result.transientStatus === 'complete' && !waves)
            return { value: null, reason: 'transient waveforms are missing' };
          if (waves) {
            const positive = waveformNet(waves, net);
            const reference = waveformNet(waves, refNet);
            // Both vectors must cover the common time base: subtract() otherwise truncates.
            if (!positive || !reference || positive.length !== waves.time.length || reference.length !== waves.time.length)
              return { value: null, reason: 'missing or incomplete transient waveform for differential voltage' };
            const stats = waveformStats(waves, subtract(positive, reference));
            return stats && Number.isFinite(stats.rms)
              ? { value: stats.rms }
              : { value: null, reason: 'no usable transient waveform for differential voltage' };
          }
          const positive = netVolts(solve, net);
          const reference = netVolts(solve, refNet);
          return positive === null || reference === null
            ? { value: null, reason: 'no solved value for differential voltage' }
            : { value: positive - reference };
        }
        if (!hasReference(net, '0')) return { value: null, reason: 'pin lacks a sourced ground reference' };
        const transientRms =
          waves && net ? waveformStats(waves, waveformNet(waves, net))?.rms : undefined;
        const v = waves ? transientRms : netVolts(solve, net);
        return v == null
          ? {
              value: null,
              reason: waves
                ? 'no usable transient waveform on that net'
                : 'no solved value on that net',
            }
          : { value: v };
      }
      const part = parts.find((p) => p.id === t.component_id);
      if (waves) {
        const value = t.quantity === 'current' ? part?.current_rms_a : part?.power_mean_w;
        return value === undefined
          ? { value: null, reason: 'no usable transient current/power waveform for this part' }
          : { value };
      }
      const value = t.quantity === 'current' ? part?.current_a : part?.power_w;
      return value === undefined
        ? { value: null, reason: 'no measurable DC current or power for this part' }
        : { value: t.quantity === 'current' ? Math.abs(value) : value };
    };

    return {
      solved: true,
      converged: solve.converged,
      measurement_mode: waves ? 'transient-rms' : 'dc-operating-point',
      findings: capFindings(findings),
      safety_limitation: SAFETY_LIMITATION,
      parts: parts.slice(0, PARTS_CAP),
      branch_currents_a: Object.fromEntries(branchEntries),
      design_locked: designLocked,
      spec,
      spec_misses: evaluateSpec(spec, measure),
    };
  } catch (err) {
    return unsolved(
      err instanceof Error ? err.message : 'the check failed.',
      spec,
      capFindings(modelFindings),
        designLocked,
    );
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
