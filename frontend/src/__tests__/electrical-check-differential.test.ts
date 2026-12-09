import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSpec, resetDesignLoop, setSpecTargets } from '../components/assistant/designLoop';
import { runElectricalCheck } from '../components/assistant/electricalCheck';

const mocks = vi.hoisted(() => ({
  solve: { converged: true, nodeVoltages: { a: 8, b: 3 }, branchCurrents: {} },
  waves: undefined as undefined | { time: number[]; nodes: Map<string, number[]>; branches: Map<string, number[]>; period?: number },
  pins: new Map<string, string>(),
  transientStatus: undefined as 'complete' | 'incomplete' | undefined,
}));
vi.mock('../store/useSimulatorStore', () => ({ useSimulatorStore: { getState: () => ({ components: [{ id: 'load', metadataId: 'resistor', properties: {} }], wires: [], boards: [] }) } }));
vi.mock('../simulation/verify/verifyFromStore', () => ({
  preflightHasSubject: () => true,
  buildPreflightSnapshot: () => ({ snap: {} }),
  verifyCircuitFromStore: async () => ({ solve: mocks.solve, timeWaveforms: mocks.waves, transientStatus: mocks.transientStatus, errors: [], warnings: [] }),
}));
vi.mock('../simulation/spice/storeAdapter', () => ({ buildInputFromStore: () => ({}) }));
vi.mock('../simulation/spice/NetlistBuilder', () => ({ buildNetlist: () => ({ netlist: '', pinNetMap: mocks.pins }) }));

beforeEach(() => {
  mocks.solve = { converged: true, nodeVoltages: { a: 8, b: 3 }, branchCurrents: {} };
  mocks.waves = undefined;
  mocks.transientStatus = undefined;
  mocks.pins = new Map([['load:1', 'a'], ['load:2', 'b']]);
});
afterEach(resetDesignLoop);

const target = (more: Record<string, unknown> = {}) => ({ component_id: 'load', quantity: 'voltage' as const, pin: '1', reference_pin: '2', min: 100, ...more });

describe('differential voltage targets', () => {
  it('validates and retains a same-component reference name', () => {
    const parsed = parseSpec([target({ reference_pin: ' 2 ' })]);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.targets[0].reference_pin).toBe('2');
      expect(parsed.targets[0].label).toContain('load.1 − load.2');
    }
    for (const bad of ['', ' ', null, 123]) expect(parseSpec([target({ reference_pin: bad })]).ok).toBe(false);
    expect(parseSpec([target({ quantity: 'current' })]).ok).toBe(false);
    expect(parseSpec([target({ pin: undefined })]).ok).toBe(false);
  });

  it('measures DC pin minus reference with sign and reports the reference in a miss', async () => {
    setSpecTargets([target({ pin: '2', reference_pin: '1', min: 0 })]);
    const report = await runElectricalCheck();
    expect(report.measurement_mode).toBe('dc-operating-point');
    expect(report.spec_misses[0]).toMatchObject({ value: -5, reference_pin: '1' });
  });

  it('calculates floating AC voltage from simultaneous differences, not individual RMS values', async () => {
    mocks.waves = { time: [0, 1, 2, 3, 4], period: 4, nodes: new Map([
      ['a', [11, 10, 9, 10, 11]], ['b', [9, 10, 11, 10, 9]],
    ]), branches: new Map() };
    setSpecTargets([target()]);
    const report = await runElectricalCheck();
    expect(report.measurement_mode).toBe('transient-rms');
    // RMS uses the existing time-weighted trapezoid of squared samples.
    expect(report.spec_misses[0].value).toBeCloseTo(Math.SQRT2);
  });

  it('cancels identical in-phase signals', async () => {
    mocks.waves = { time: [0, 1, 2, 3, 4], period: 4, nodes: new Map([
      ['a', [0, 10, 0, -10, 0]], ['b', [0, 10, 0, -10, 0]],
    ]), branches: new Map() };
    setSpecTargets([target({ min: 0.1 })]);
    const report = await runElectricalCheck();
    expect(report.spec_misses[0].value).toBe(0);
  });

  it('fails closed for an unwired reference, missing or truncated reference waveform, or missing DC value', async () => {
    setSpecTargets([target({ min: -100, max: 100 })]);
    mocks.pins.delete('load:2');
    mocks.pins.set('other:2', 'b'); // A pin of another component cannot satisfy the reference.
    expect((await runElectricalCheck()).spec_misses[0]).toMatchObject({ value: null, reference_pin: '2' });
    mocks.pins.set('load:2', 'b');
    mocks.waves = { time: [0, 1, 2], nodes: new Map([['a', [1, 2, 3]]]), branches: new Map() };
    expect((await runElectricalCheck()).spec_misses[0].value).toBeNull();
    mocks.waves.nodes.set('b', [1, 2]);
    expect((await runElectricalCheck()).spec_misses[0].value).toBeNull();
    mocks.waves = undefined;
    mocks.transientStatus = 'complete';
    expect((await runElectricalCheck()).spec_misses[0].value).toBeNull();
    mocks.transientStatus = undefined;
    mocks.solve.nodeVoltages = { a: 8 } as typeof mocks.solve.nodeVoltages;
    expect((await runElectricalCheck()).spec_misses[0].value).toBeNull();
  });

  it('supports a ground net as the explicit reference in DC and transient', async () => {
    mocks.pins.set('load:2', '0');
    setSpecTargets([target()]);
    expect((await runElectricalCheck()).spec_misses[0].value).toBe(8);
    mocks.waves = { time: [0, 1, 2], nodes: new Map([['a', [2, 2, 2]]]), branches: new Map() };
    expect((await runElectricalCheck()).spec_misses[0].value).toBe(2);
  });

  it('preserves pin-to-ground behavior for DC and transient when reference is omitted', async () => {
    setSpecTargets([{ component_id: 'load', quantity: 'voltage', pin: '1', min: 100 }]);
    expect((await runElectricalCheck()).spec_misses[0].value).toBe(8);
    mocks.waves = { time: [0, 1, 2], nodes: new Map([['a', [2, 2, 2]]]), branches: new Map() };
    expect((await runElectricalCheck()).spec_misses[0].value).toBe(2);
  });
});
