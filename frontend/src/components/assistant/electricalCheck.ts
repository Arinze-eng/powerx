/**
 * The assistant's electrical check: one worst-case solve of the live circuit,
 * read back as plain numbers the model can act on. It reuses the same pre-flight
 * the Run button uses (verifyCircuitFromStore), so the rules and thresholds are
 * the ones the user already sees. The pin-to-net map and resistor currents come
 * from the same netlist that solve built.
 */

import { useSimulatorStore } from '../../store/useSimulatorStore';
import { buildInputFromStore } from '../../simulation/spice/storeAdapter';
import { buildNetlist } from '../../simulation/spice/NetlistBuilder';
import { isSpiceMapped } from '../../simulation/spice/componentToSpice';
import {
  buildPreflightSnapshot,
  preflightHasSubject,
} from '../../simulation/verify/verifyFromStore';
import { verifyCircuitFromStore } from '../../simulation/verify/verifyFromStore';
import { parseResistance } from '../../simulation/verify/circuitVerifier';
import { senseBranchKey } from '../../simulation/spice/branchKey';
import { lampResistance } from '../../simulation/parts/incandescentModel';
import { readSpan, spanStats, subtract } from '../../simulation/spice/waveformStats';
import type { ElectricalSolveResult, TimeWaveforms } from '../../simulation/spice/types';
import {
  evaluateSpec,
  getSpec,
  isDesignLocked,
  type CheckReport,
  type Finding,
  type PartReading,
  type SpecTarget,
} from './designLoop';

const FINDINGS_CAP = 30;
const PARTS_CAP = 80;
const BRANCH_CAP = 20;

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
function resistorFlows(netlist: string, solve: ElectricalSolveResult): Map<string, ResistorFlow> {
  const out = new Map<string, ResistorFlow>();
  const re = /^R_(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(netlist)) !== null) {
    const [, id, n1, n2, valStr] = m;
    if (id.endsWith('_sense') || id.endsWith('_load') || id.endsWith('_esr')) continue;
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
  findings: Finding[] = [],
): AssistantCheckReport {
  return {
    solved: false,
    converged: false,
    reason,
    findings,
    safety_limitation: SAFETY_LIMITATION,
    parts: [],
    branch_currents_a: {},
    design_locked: isDesignLocked(),
    spec,
    // Without a solve nothing can be measured, so every target is reported as unmeasured.
    spec_misses: evaluateSpec(spec, () => ({ value: null, reason: 'the circuit is not solved' })),
  };
}

/** Runs the check on the live circuit. Never throws. */
export async function runElectricalCheck(): Promise<AssistantCheckReport> {
  const spec = getSpec();
  try {
    const sim = useSimulatorStore.getState();
    if (!preflightHasSubject(sim)) {
      return unsolved('nothing to analyse yet. Place a board or a supply part and wire it.', spec);
    }

    const modelFindings: Finding[] = sim.components
      .filter((c) => !isSpiceMapped(c.metadataId))
      .map((c) => ({
        severity: 'warning' as const,
        code: 'no-direct-spice-mapping',
        component_id: c.id,
        message: `${c.metadataId} has no direct SPICE mapping; it may use another simulation mechanism. Do not assume its electrical behavior was checked.`,
      }));
    const result = await verifyCircuitFromStore({ captureWaveforms: true });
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
        findings.slice(0, FINDINGS_CAP),
      );
    }

    // The same netlist the solve used, to map pins to nets and find resistor cards.
    const { snap } = buildPreflightSnapshot({
      components: sim.components.map((c) => ({
        id: c.id,
        metadataId: c.metadataId,
        properties: c.properties,
      })),
      wires: sim.wires,
      boards: sim.boards.map((b) => ({ id: b.id, boardKind: b.boardKind })),
    });
    const { netlist, pinNetMap } = buildNetlist({
      ...buildInputFromStore(snap),
      analysis: { kind: 'op' },
    });
    const waves = result.timeWaveforms;

    // Wired pins of one part, by part id.
    const pinsOf = new Map<string, PartReading['pins']>();
    for (const [key, net] of pinNetMap) {
      const sep = key.indexOf(':');
      if (sep < 0) continue;
      const id = key.slice(0, sep);
      const pin = key.slice(sep + 1);
      const bucket = pinsOf.get(id) ?? {};
      const rms = waves ? waveformStats(waves, waveformNet(waves, net))?.rms : undefined;
      bucket[pin] = {
        net,
        volts: netVolts(solve, net),
        ...(rms !== undefined ? { rms_volts: rms } : {}),
      };
      pinsOf.set(id, bucket);
    }

    const flows = resistorFlows(netlist, solve);
    const parts: PartReading[] = [];
    for (const b of sim.boards) {
      if (parts.length >= PARTS_CAP) break;
      parts.push({ id: b.id, kind: 'board', type: b.boardKind, pins: pinsOf.get(b.id) ?? {} });
    }
    for (const c of sim.components) {
      if (parts.length >= PARTS_CAP) break;
      const flow = flows.get(c.id);
      const reading: PartReading = {
        id: c.id,
        kind: 'component',
        type: c.metadataId,
        pins: pinsOf.get(c.id) ?? {},
        ...(flow ? { current_a: flow.current_a, power_w: flow.power_w } : {}),
      };
      if (waves && flow) {
        const resistor = new RegExp(
          `^R_${escapeRegExp(c.id)}\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)`,
          'm',
        ).exec(netlist);
        if (resistor) {
          const resistance = parseResistance(resistor[3]!);
          const va = waveformNet(waves, resistor[1]!);
          const vb = waveformNet(waves, resistor[2]!);
          if (resistance > 0 && va && vb) {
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
      findings: findings.slice(0, FINDINGS_CAP),
      safety_limitation: SAFETY_LIMITATION,
      parts,
      branch_currents_a: Object.fromEntries(branchEntries),
      design_locked: isDesignLocked(),
      spec,
      spec_misses: evaluateSpec(spec, measure),
    };
  } catch (err) {
    return unsolved(err instanceof Error ? err.message : 'the check failed.', spec);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
