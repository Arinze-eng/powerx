import { afterEach, describe, expect, it } from 'vitest';
import {
  CircuitSimulationService,
  type ElectricalSnapshot,
  type MixedModeSchedulerPort,
  type SimulatorStorePort,
} from '../simulation/spice/CircuitSimulationService';
import {
  getMixedModeScheduler,
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
} from '../simulation/spice/MixedModeScheduler';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { interpolateAt } from '../simulation/spice/waveformStats';
import type { SolveAnalysis, SolveOptions } from '../simulation/spice/ports/SolverPort';
import type { PinSourceState } from '../simulation/spice/types';

const UNO = 'arduino-uno';
const wire = (id: string, a: [string, string], b: [string, string]) => ({
  id,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});
const canvas = {
  components: [
    { id: 'valve', metadataId: 'solenoid-valve-5v', properties: {} },
    { id: 'driver', metadataId: 'mosfet-driver-2n7000', properties: {} },
    { id: 'flyback', metadataId: 'diode-1n4007', properties: {} },
  ],
  wires: [
    wire('1', [UNO, '5V'], ['valve', '+']),
    wire('2', ['valve', '-'], ['driver', 'OUT']),
    wire('3', ['driver', 'GND'], [UNO, 'GND']),
    wire('4', [UNO, '9'], ['driver', 'SIG']),
    wire('5', ['flyback', 'A'], ['driver', 'OUT']),
    wire('6', ['flyback', 'C'], [UNO, '5V']),
  ],
};

function deck(pin: PinSourceState) {
  return buildInputFromStore({
    ...canvas,
    wires: canvas.wires as never,
    boards: [{ id: UNO, boardKind: UNO, pinStates: { '9': pin } }],
  });
}

afterEach(() => __resetMixedModeScheduler());

describe('solenoid production switching', () => {
  it('selects a step response and leaves PWM reactive', () => {
    const input = deck({ type: 'digital', v: 5 });
    expect(input.analysis.kind).toBe('tran');
    expect(input.analysis.kind === 'tran' && input.analysis.settleS).toBe(0.005);
    const pwm = buildNetlist(deck({ type: 'pwm', duty: 0.5 }));
    expect(pwm.staticPads.has('v_arduino_uno_9')).toBe(false);
  });

  it(
    'carries coil current through GPIO on and off edges with an external flyback diode',
    { timeout: 60000 },
    async () => {
      const diagnostics: string[] = [];
      const analyses: SolveAnalysis[] = [];
      class CheckedAdapter extends NgSpiceNodeAdapter {
        constructor() {
          super({ snapshotLimits: true });
        }
        override async solve(analysis: SolveAnalysis, options: SolveOptions) {
          const result = await super.solve(analysis, options);
          analyses.push(analysis);
          diagnostics.push(...result.warnings);
          return result;
        }
      }
      __setSchedulerSolverFactoryForTests(() => new CheckedAdapter());
      let pins: Record<string, PinSourceState> = { '9': { type: 'digital', v: 0 } };
      const snapshots: ElectricalSnapshot[] = [];
      const store: SimulatorStorePort = {
        getState: () => ({ ...canvas, boards: [{ id: UNO, boardKind: UNO, running: true }] }),
        subscribe: () => () => {},
      };
      const service = new CircuitSimulationService(
        store,
        { publish: (s) => snapshots.push(s) },
        getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
        { collectBoardPinStates: () => pins },
      );
      const wait = () => new Promise((resolve) => setTimeout(resolve, 150));
      const amps = (s: ElectricalSnapshot, t: number) =>
        interpolateAt(s.stepWaveforms!.time, s.stepWaveforms!.branches.get('v_valve_sense')!, t);
      try {
        await service.tick();
        expect(Math.abs(snapshots.at(-1)!.branchCurrents.v_valve_sense)).toBeLessThan(1e-5);
        pins = { '9': { type: 'digital', v: 5 } };
        await service.handleMcuEdge(UNO, '9', true, 5, null);
        await wait();
        const on = snapshots.at(-1)!;
        expect(on.stepWaveforms?.oneShot).toBeDefined();
        expect(Math.abs(amps(on, 0))).toBeLessThan(0.005);
        expect(amps(on, 0.001)).toBeGreaterThan(0.04);
        expect(on.branchCurrents.v_valve_sense).toBeGreaterThan(0.075);

        pins = { '9': { type: 'digital', v: 0 } };
        await service.handleMcuEdge(UNO, '9', false, 0, null);
        await wait();
        const off = snapshots.at(-1)!;
        expect(off.stepWaveforms?.oneShot).toBeDefined();
        expect(amps(off, 0)).toBeGreaterThan(0.075);
        expect(amps(off, 0.001)).toBeGreaterThan(0.01);
        expect(Math.abs(amps(off, 0.008))).toBeLessThan(0.005);
        const drain = buildNetlist(deck({ type: 'digital', v: 0 })).pinNetMap.get('driver:OUT')!;
        const drainVolts = off.stepWaveforms!.nodes.get(drain)!;
        expect(Math.max(...drainVolts)).toBeGreaterThan(5.1);
        expect(Math.max(...drainVolts)).toBeLessThan(6.5);
        expect(service.stepSolveCount).toBeGreaterThanOrEqual(2);
        expect(analyses.filter((a) => a.kind === 'tran' && a.uic)).toHaveLength(2);
        expect(
          diagnostics.filter((line) =>
            /error|fatal|timestep too small|aborted|no convergence/i.test(line),
          ),
        ).toEqual([]);
      } finally {
        service.stop();
      }
    },
  );
});
