import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { circuitReadoutSignature } from '../simulation/spice/circuitReadoutSignature';
import { runNetlist } from './helpers/testSolver';

const state = vi.hoisted(() => ({ sim: {} as any, electrical: {} as any }));
vi.mock('../store/useSimulatorStore', () => ({
  useSimulatorStore: (pick: any) => pick(state.sim),
}));
vi.mock('../store/useElectricalStore', () => ({
  useElectricalStore: (pick: any) => pick(state.electrical),
}));
vi.mock('../hooks/useTheme', () => ({ useResolvedTheme: () => 'dark' }));
vi.mock('../lib/theme', () => ({ cssVar: () => '#fff' }));
import { ElectricalOverlay } from '../components/analog-ui/ElectricalOverlay';

const wire = (id: string, a: string, b: string) => ({
  id,
  start: { componentId: a, pinName: 'p', x: 100, y: 100 },
  end: { componentId: b, pinName: 'p', x: 200, y: 100 },
});
type OverlayProps = {
  hoveredWireId?: string | null;
  selectedWireId?: string | null;
  hoveredComponentId?: string | null;
  hoveredBoardId?: string | null;
};
const render = (props: OverlayProps = {}) =>
  renderToStaticMarkup(React.createElement<OverlayProps>(ElectricalOverlay, props));

beforeEach(() => {
  state.sim = {
    wires: [wire('positive', 'a', 'b'), wire('ground', 'g', 'h')],
    components: [],
    boards: [],
    burntComponents: new Set(),
    hydrationSeq: 1,
  };
  state.electrical = {
    nodeVoltages: { n1: 5 },
    pinNetMap: new Map([
      ['a:p', 'n1'],
      ['b:p', 'n1'],
      ['g:p', '0'],
      ['h:p', '0'],
    ]),
    analysisMode: 'op',
    converged: true,
    error: null,
    lastSolveMs: 1,
    circuitReadoutSignature: circuitReadoutSignature(state.sim),
  };
});

describe('wire voltage readout', () => {
  it('gates labels on selection or hover, and does not duplicate a selected hovered wire', () => {
    expect(render()).not.toContain('5.00V');
    expect(render({ hoveredWireId: 'positive' })).toContain('5.00V DC');
    expect(render({ selectedWireId: 'positive' })).toContain('5.00V DC');
    expect(render({ hoveredComponentId: 'a' })).toContain('5.00V DC');
    expect(
      render({ selectedWireId: 'positive', hoveredWireId: 'positive' }).match(/5.00V DC/g),
    ).toHaveLength(1);
    expect(render({ hoveredWireId: 'ground' })).not.toContain('0.00V DC');
    expect(render({ selectedWireId: 'ground' })).toContain('0.00V DC');
  });
  it('does not present mixed PWM captures as a real DC or RMS voltage', () => {
    state.electrical.measurementSynthetic = true;
    expect(render({ selectedWireId: 'positive' })).toContain('Voltage unavailable');
    expect(render({ selectedWireId: 'positive' })).not.toContain('5.00V DC');
  });
  it('withholds followed step voltages even when a scalar exists', () => {
    state.electrical.analysisMode = 'tran';
    state.electrical.stepAtS = 0.1;
    state.electrical.nodeVoltages.n1 = 3;
    state.electrical.floatingNets = new Set(['n1']);
    expect(render({ selectedWireId: 'positive' })).toContain('Voltage unavailable');
    expect(render({ selectedWireId: 'ground' })).toContain('Voltage unavailable');
  });
  it('places the label by the routed wire and exposes no fabricated wire current or power', () => {
    state.sim.wires[0].waypoints = [
      { x: 100, y: 300 },
      { x: 200, y: 300 },
    ];
    const output = render({ selectedWireId: 'positive' });
    expect(output).toContain('translate(100, 184)');
    expect(output).toContain('5.00V DC');
    expect(output).not.toMatch(/(?:Current|Power|mA|mW)/);
  });

  it('renders AC as total RMS and retains DC for constant transient nodes', () => {
    state.electrical.analysisMode = 'tran';
    state.electrical.timeWaveforms = {
      time: [0, 0.25, 0.5, 0.75, 1],
      period: 1,
      nodes: new Map([['n1', [0, 1, 0, -1, 0]]]),
    };
    expect(render({ selectedWireId: 'positive' })).toContain('707.1mV AC+DC RMS (sampled window)');
    state.electrical.timeWaveforms.nodes.set('n1', [5, 5, 5, 5, 5]);
    expect(render({ hoveredWireId: 'positive' })).toContain('5.00V DC');
  });
  it('shows unavailable on failure, stale circuit, missing or non-finite values and invalid captures', () => {
    for (const changes of [
      { error: 'solver failed' },
      { converged: false },
      { circuitReadoutSignature: 'old' },
      { pinNetMap: new Map() },
      { nodeVoltages: {} },
      { nodeVoltages: { n1: NaN } },
      { analysisMode: 'tran', timeWaveforms: undefined },
      { analysisMode: 'tran', timeWaveforms: { time: [0, 1], nodes: new Map([['n1', [1]]]) } },
    ]) {
      const old = state.electrical;
      state.electrical = { ...old, ...changes };
      expect(render({ selectedWireId: 'positive' }), JSON.stringify(changes)).toContain(
        'Voltage unavailable',
      );
      state.electrical = old;
    }
    state.sim.wires = [...state.sim.wires, wire('new', 'a', 'g')];
    expect(render({ selectedWireId: 'positive' })).toContain('Voltage unavailable');
    expect(render({ selectedWireId: 'ground' })).toContain('Voltage unavailable');
  });
  it('does not invalidate on geometry changes, but does on electrical changes', () => {
    const original = circuitReadoutSignature(state.sim);
    state.sim.wires = state.sim.wires.map((w: any) => ({ ...w, start: { ...w.start, x: 300 } }));
    expect(circuitReadoutSignature(state.sim)).toBe(original);
    state.sim.components = [{ id: 'r', metadataId: 'resistor', properties: { resistance: 1000 } }];
    expect(circuitReadoutSignature(state.sim)).not.toBe(original);
  });
  it('detects immutable property and board-running changes without serializing payloads', () => {
    const properties: Record<string, unknown> = { image: 'x'.repeat(1_000_000), bigint: 1n };
    properties.self = properties;
    state.sim.components = [{ id: 'r', metadataId: 'resistor', properties }];
    state.sim.boards = [{ id: 'board', boardKind: 'arduino-uno', running: false }];
    const original = circuitReadoutSignature(state.sim);
    expect(original.length).toBeLessThan(1000);
    state.sim.components = [{ ...state.sim.components[0], properties: { ...properties, value: '2k' } }];
    const changedPart = circuitReadoutSignature(state.sim);
    expect(changedPart).not.toBe(original);
    state.sim.boards = [{ ...state.sim.boards[0], running: true }];
    expect(circuitReadoutSignature(state.sim)).not.toBe(changedPart);
  });
  it('shows a real ngspice divider result and ground', { timeout: 60_000 }, async () => {
    const result = await runNetlist(
      `Divider\nV1 vcc 0 DC 9\nR1 vcc out 1k\nR2 out 0 2k\n.op\n.end`,
    );
    state.electrical.nodeVoltages.n1 = result.dcValue('v(out)');
    expect(render({ selectedWireId: 'positive' })).toContain('6.00V DC');
    expect(render({ selectedWireId: 'ground' })).toContain('0.00V DC');
  });
  it('shows a real ngspice sine transient as RMS', { timeout: 60_000 }, async () => {
    const result = await runNetlist(`Sine
V1 out 0 SIN(0 1 1k)
R1 out 0 1k
.tran 10u 5m
.end`);
    const time = result.vec('time') as number[];
    const samples = result.vec('v(out)') as number[];
    state.electrical.analysisMode = 'tran';
    state.electrical.nodeVoltages.n1 = samples[samples.length - 1];
    state.electrical.timeWaveforms = { time, period: 0.001, nodes: new Map([['n1', samples]]) };
    expect(render({ selectedWireId: 'positive' })).toContain('707.');
    expect(render({ selectedWireId: 'positive' })).toContain('AC+DC RMS (sampled window)');
  });
});
