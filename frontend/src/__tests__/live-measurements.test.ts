import { describe, it, expect } from 'vitest';
import {
  readLiveMeasurements,
  type LiveMeasurementValue,
} from '../simulation/spice/liveMeasurements';
import type { ElectricalSnapshot } from '../store/useElectricalStore';
import { measurementTopology } from '../simulation/spice/measurementTopology';

const scalar = (m: LiveMeasurementValue) => {
  expect(m.available).toBe(true);
  return m.available ? m.value : NaN;
};
const base = (): ElectricalSnapshot => ({
  nodeVoltages: { a: 5 },
  branchCurrents: {},
  pinNetMap: new Map([
    ['r:1', 'a'],
    ['r:2', '0'],
  ]),
  analysisMode: 'op',
  converged: true,
  error: null,
  lastSolveMs: 0,
  submittedNetlist: '', measurementNetlist: 'R_r a 0 1000',
  measurementTopology: 'same',
  floatingNets: new Set(),
  sourcedNets: new Set(['a', '0']),
});
const context = { metadataId: 'resistor', pinNames: ['1', '2', '3'], topology: 'same' };

describe('readLiveMeasurements', () => {
  it('reads a mapped stamped resistor with signed DC polarity and refuses unwired pins', () => {
    const s = base();
    const m = readLiveMeasurements('r', s, context);
    expect(m.freshness).toBe('canvas-matched');
    expect(m.reference).toContain('node 0');
    expect(scalar(m.voltage)).toBe(5);
    expect(scalar(m.current)).toBe(0.005);
    expect(scalar(m.power)).toBe(0.025);
    expect(m.pins[2]?.voltage).toEqual({ available: false, reason: 'Pin is unwired' });
    s.nodeVoltages.a = -5;
    const reverse = readLiveMeasurements('r', s, context);
    expect(scalar(reverse.current)).toBe(-0.005);
    expect(scalar(reverse.power)).toBe(0.025);
  });
  it('fails closed for stale, unsupported, bad stamp, missing, and nonconverged data', () => {
    expect(
      readLiveMeasurements('r', base(), { ...context, topology: 'different' }).voltage,
    ).toMatchObject({ available: false, reason: expect.stringContaining('changed') });
    expect(readLiveMeasurements('r', base(), { metadataId: 'led' }).current.available).toBe(false);
    const s = base();
    s.measurementNetlist = 'R_r 0 a 1000';
    expect(readLiveMeasurements('r', s, context).current.available).toBe(false);
    s.converged = false;
    expect(readLiveMeasurements('r', s, context).pins[0]?.voltage.available).toBe(false);
    s.converged = true;
    s.pinNetMap.delete('r:2');
    expect(readLiveMeasurements('r', s, context).voltage.available).toBe(false);
    s.sourcedNets.delete('a');
    expect(readLiveMeasurements('r', s, context).pins[0]?.voltage.available).toBe(false);
    expect(readLiveMeasurements('r', base()).freshness).toBe('latest-captured');
    const scope = base();
    scope.analysisMode = 'tran';
    scope.timeWaveforms = { time: [0, 1], nodes: new Map([['a', [5, 5]]]), branches: new Map() };
    expect(readLiveMeasurements('r', scope, context).voltage.available).toBe(false);
    const ac = base();
    ac.analysisMode = 'ac';
    expect(readLiveMeasurements('r', ac, context).voltage.available).toBe(false);
    const mixed = base();
    mixed.measurementSynthetic = true;
    expect(readLiveMeasurements('r', mixed, context).current).toMatchObject({
      available: false,
      reason: expect.stringContaining('PWM'),
    });
    const floating = base();
    floating.floatingNets!.add('a');
    // Ground-referenced voltage is ambiguous, but the part's own stamped
    // differential voltage and power still have a physical meaning.
    expect(scalar(readLiveMeasurements('r', floating, context).power)).toBe(0.025);
    expect(readLiveMeasurements('r', floating, context).pins[0]?.voltage).toMatchObject({
      available: false,
      reason: expect.stringContaining('ground'),
    });
  });
  it('integrates simultaneous differences over nonuniform times, not the difference of RMS values', () => {
    const s = base();
    s.analysisMode = 'tran';
    s.pinNetMap.set('r:2', 'b');
    s.sourcedNets.add('b');
    s.measurementNetlist = 'R_r a b 2';
    s.timeWaveforms = {
      time: [0, 0.25, 0.5, 1],
      period: 1,
      nodes: new Map([
        ['a', [1, 2, 1, 1]],
        ['b', [1, 1, 1, 1]],
      ]),
      branches: new Map(),
    };
    const m = readLiveMeasurements('r', s, context);
    // Trapezoid of the sampled squared difference, matching the existing meter.
    expect(scalar(m.voltage)).toBeCloseTo(0.5, 10);
    expect(scalar(m.current)).toBeCloseTo(0.25, 10);
    expect(scalar(m.power)).toBeCloseTo(0.125, 10);
    s.timeWaveforms.nodes.set('b', [1]);
    expect(readLiveMeasurements('r', s, context).voltage.available).toBe(false);
    s.timeWaveforms.nodes.set('b', [1, 1, NaN, 1]);
    expect(readLiveMeasurements('r', s, context).voltage.available).toBe(false);
    s.timeWaveforms.period = 2;
    expect(readLiveMeasurements('r', s, context).mode).toBe('unavailable');
  });
  it('uses the sensed current and average instantaneous power, not Vrms × Irms', () => {
    const s = base();
    s.analysisMode = 'tran';
    s.pinNetMap = new Map([
      ['m:A+', 'a'],
      ['m:A-', '0'],
    ]);
    s.measurementNetlist = 'V_m_sense a amm_m_mid DC 0\nR_m_shunt amm_m_mid 0 1m';
    s.timeWaveforms = {
      time: [0, 0.25, 0.5, 0.75, 1],
      period: 1,
      nodes: new Map([['a', [1, 0, -1, 0, 1]]]),
      branches: new Map([['v_m_sense', [0, 1, 0, -1, 0]]]),
    };
    const m = readLiveMeasurements('m', s, { metadataId: 'instr-ammeter' });
    expect(scalar(m.voltage)).toBeCloseTo(Math.SQRT1_2, 10);
    expect(scalar(m.current)).toBeCloseTo(Math.SQRT1_2, 10);
    expect(scalar(m.power)).toBeCloseTo(0, 10);
    s.timeWaveforms.branches.clear();
    expect(readLiveMeasurements('m', s, { metadataId: 'instr-ammeter' }).current.available).toBe(
      false,
    );
  });
  it('uses source branch direction for delivered power, and fails closed on invalid stamps', () => {
    const s = base();
    s.pinNetMap = new Map([['src:SIG', 'a'], ['src:GND', '0']]);
    s.measurementNetlist = 'V_src a 0 DC 5';
    s.branchCurrents = { v_src: -0.005 };
    const read = () => readLiveMeasurements('src', s, { metadataId: 'signal-generator' });
    expect(scalar(read().current)).toBe(-0.005);
    expect(scalar(read().power)).toBe(-0.025);
    s.measurementNetlist = 'V_src 0 a DC 5';
    expect(read().current.available).toBe(false);
    s.measurementNetlist = 'V_src a 0 DC 5';
    s.branchCurrents = {};
    expect(scalar(read().voltage)).toBe(5);
    expect(read().current.available).toBe(false);
    expect(read().power.available).toBe(false);
  });
  it('rejects followed steps, including missing and truncated vectors', () => {
    const s = base();
    s.analysisMode = 'tran';
    s.stepAtS = 0.5;
    s.nodeVoltages.a = 3;
    for (const nodes of [new Map<string, number[]>(), new Map([['a', [0, 1]]]), new Map([['a', [0, 1, 2]]])]) {
      s.stepWaveforms = { time: [0, 0.5, 1], nodes, branches: new Map() };
      const reading = readLiveMeasurements('r', s, context);
      expect(reading.mode).toBe('unavailable');
      expect(reading.voltage.available).toBe(false);
      expect(reading.current.available).toBe(false);
      expect(reading.power.available).toBe(false);
      expect(reading.pins.every(p => !p.voltage.available)).toBe(true);
    }
    s.pinNetMap = new Map([['m:A+', 'a'], ['m:A-', '0']]);
    s.measurementNetlist = 'V_m_sense a amm_m_mid DC 0\nR_m_shunt amm_m_mid 0 1m';
    for (const branches of [new Map<string, number[]>(), new Map([['v_m_sense', [0, 1]]])]) {
      s.stepWaveforms = { time: [0, 0.5, 1], nodes: new Map([['a', [0, 1, 2]]]), branches };
      const reading = readLiveMeasurements('m', s, { metadataId: 'instr-ammeter' });
      expect(reading.mode).toBe('unavailable');
      expect(reading.current.available).toBe(false);
    }
  });
  it('rejects a missing topology identity when the caller requires a current circuit', () => {
    const s = base();
    s.measurementTopology = undefined;
    expect(readLiveMeasurements('r', s, context).voltage.available).toBe(false);
  });
  it('matches existing meters on a sparsely sampled sine', () => {
    const s = base();
    s.analysisMode = 'tran';
    const time = Array.from({ length: 21 }, (_, i) => i / 20);
    const samples = time.map(t => Math.sin(2 * Math.PI * t));
    s.timeWaveforms = { time, period: 1, nodes: new Map([['a', samples]]), branches: new Map() };
    const reading = readLiveMeasurements('r', s, context);
    expect(scalar(reading.voltage)).toBeCloseTo(Math.SQRT1_2, 10);
    expect(scalar(reading.power)).toBeCloseTo(0.0005, 10);
  });
  it('identity changes on wiring and properties but not component position', () => {
    const s = {
      components: [{ id: 'r', metadataId: 'resistor', properties: { value: '1k' }, x: 1 }],
      wires: [],
      boards: [],
    };
    const before = measurementTopology(s);
    s.components[0]!.x = 2;
    expect(measurementTopology(s)).toBe(before);
    s.components[0]!.properties = { value: '2k' };
    expect(measurementTopology(s)).not.toBe(before);
  });
});
