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
import {
  buildPreflightSnapshot,
  preflightHasSubject,
} from '../../simulation/verify/verifyFromStore';
import { verifyCircuitFromStore } from '../../simulation/verify/verifyFromStore';
import { parseResistance } from '../../simulation/verify/circuitVerifier';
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
    const v1 = netVolts(solve, n1) ?? 0;
    const v2 = netVolts(solve, n2) ?? 0;
    const dv = v1 - v2;
    out.set(id, { current_a: dv / R, power_w: (dv * dv) / R });
  }
  return out;
}

function unsolved(reason: string, spec: SpecTarget[]): CheckReport {
  return {
    solved: false,
    converged: false,
    reason,
    findings: [],
    parts: [],
    branch_currents_a: {},
    design_locked: isDesignLocked(),
    spec,
    // Without a solve nothing can be measured, so every target is reported as unmeasured.
    spec_misses: evaluateSpec(spec, () => ({ value: null, reason: 'the circuit is not solved' })),
  };
}

/** Runs the check on the live circuit. Never throws. */
export async function runElectricalCheck(): Promise<CheckReport> {
  const spec = getSpec();
  try {
    const sim = useSimulatorStore.getState();
    if (!preflightHasSubject(sim)) {
      return unsolved('nothing to analyse yet. Place a board or a supply part and wire it.', spec);
    }

    const result = await verifyCircuitFromStore({ captureWaveforms: true });
    const solve = result?.solve;
    if (!result || !solve) {
      return unsolved('the solver returned no result for this circuit.', spec);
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

    const findings: Finding[] = [...result.errors, ...result.warnings]
      .slice(0, FINDINGS_CAP)
      .map((w) => ({
        severity: w.severity,
        code: w.code,
        ...(w.componentId ? { component_id: w.componentId } : {}),
        message: w.message,
      }));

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
        const v = transientRms ?? netVolts(solve, net);
        return v === null ? { value: null, reason: 'no solved value on that net' } : { value: v };
      }
      const flow = flows.get(t.component_id);
      if (!flow)
        return { value: null, reason: 'only resistors can be measured for current or power' };
      const part = parts.find((p) => p.id === t.component_id);
      if (t.quantity === 'current')
        return { value: Math.abs(part?.current_rms_a ?? flow.current_a) };
      return { value: part?.power_mean_w ?? flow.power_w };
    };

    return {
      solved: true,
      converged: solve.converged,
      measurement_mode: waves ? 'transient-rms' : 'dc-operating-point',
      findings,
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
