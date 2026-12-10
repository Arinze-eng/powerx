import { afterEach, describe, expect, it } from 'vitest';
import {
  CircuitSimulationService,
  type SimulatorStorePort,
  type MixedModeSchedulerPort,
} from '../simulation/spice/CircuitSimulationService';
import {
  getMixedModeScheduler,
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
} from '../simulation/spice/MixedModeScheduler';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { createElectricalStorePort } from '../simulation/spice/start';
import { useElectricalStore } from '../store/useElectricalStore';
import { readLiveMeasurements } from '../simulation/spice/liveMeasurements';
import { measurementTopology } from '../simulation/spice/measurementTopology';

const w = (id: string, c1: string, p1: string, c2: string, p2: string) => ({
  id,
  start: { componentId: c1, pinName: p1 },
  end: { componentId: c2, pinName: p2 },
});
const services: CircuitSimulationService[] = [];
afterEach(() => {
  services.splice(0).forEach((s) => s.stop());
  __resetMixedModeScheduler();
  useElectricalStore.getState().reset();
});
const n = (v: ReturnType<typeof readLiveMeasurements>['voltage']) => {
  expect(v.available).toBe(true);
  return v.available ? v.value : NaN;
};

describe('published ngspice measurements', () => {
  it(
    'uses actual service snapshots for DC and periodic AC and a real ammeter branch',
    { timeout: 60000 },
    async () => {
      __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
      const state = {
        components: [
          {
            id: 'src',
            metadataId: 'signal-generator',
            properties: { waveform: 'dc', offset: 5, amplitude: 1, frequency: 1000 },
          },
          { id: 'r', metadataId: 'resistor', properties: { value: '1k' } },
          { id: 'm', metadataId: 'instr-ammeter', properties: {} },
        ],
        wires: [
          w('1', 'src', 'SIG', 'm', 'A+'),
          w('2', 'm', 'A-', 'r', '1'),
          w('3', 'r', '2', 'src', 'GND'),
        ],
        boards: [],
      };
      const port: SimulatorStorePort = { getState: () => state, subscribe: () => () => {} };
      const service = new CircuitSimulationService(
        port,
        createElectricalStorePort(),
        getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
        { collectBoardPinStates: () => ({}) },
      );
      services.push(service);
      await service.tick();
      const snap = useElectricalStore.getState();
      expect(snap.converged).toBe(true);
      const context = { metadataId: 'resistor', topology: measurementTopology(state) };
      const r = readLiveMeasurements('r', snap, context);
      expect(r.freshness).toBe('canvas-matched');
      expect(n(r.voltage)).toBeCloseTo(5, 4);
      expect(n(r.current)).toBeCloseTo(0.005, 7);
      expect(n(r.power)).toBeCloseTo(0.025, 6);
      const m = readLiveMeasurements('m', snap, { metadataId: 'instr-ammeter' });
      expect(n(m.current)).toBeCloseTo(0.005, 7);
      expect(n(m.power)).toBeGreaterThan(0);
      state.components[0]!.properties = {
        waveform: 'sine',
        offset: 0,
        amplitude: 2,
        frequency: 1000,
      };
      expect(
        readLiveMeasurements('r', snap, { ...context, topology: measurementTopology(state) })
          .freshness,
      ).toBe('stale');
      await service.tick();
      const ac = readLiveMeasurements('r', useElectricalStore.getState(), {
        ...context,
        topology: measurementTopology(state),
      });
      expect(ac.mode).toBe('periodic-rms');
      expect(ac.windowDescription).toContain('sampled capture window');
      expect(ac.windowDescription).toContain('may not share a common period');
      expect(n(ac.voltage)).toBeCloseTo(Math.SQRT2, 1);
      expect(n(ac.current)).toBeCloseTo(Math.SQRT2 / 1000, 4);
      expect(n(ac.power)).toBeCloseTo(0.002, 4);
      const am = readLiveMeasurements('m', useElectricalStore.getState(), {
        metadataId: 'instr-ammeter',
      });
      expect(n(am.current)).toBeCloseTo(Math.SQRT2 / 1000, 4);
    },
  );
});

describe('power part measurements from the simulation service', () => {
  const parts = [
    { meta: 'led', a: 'A', b: 'C', props: { color: 'red' }, sensed: true },
    { meta: 'incandescent-lamp-230v', a: '1', b: '2', props: { wattage: 60 }, sensed: true },
    { meta: 'dc-fan', a: 'VCC', b: 'GND', props: {}, sensed: true },
    { meta: 'current-shunt-10m', a: '1', b: '2', props: { resistance: '10m' }, sensed: false },
    { meta: 'ptc-ruef090', a: '1', b: '2', props: {}, sensed: false },
    { meta: 'fuse-5x20', a: '1', b: '2', props: {}, sensed: false },
  ];
  it.each(parts)(
    'measures $meta in actual DC, reverse DC, and periodic AC',
    { timeout: 60000 },
    async ({ meta, a, b, props, sensed }) => {
      __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
      const state = {
        components: [
          {
            id: 'src',
            metadataId: 'signal-generator',
            properties: { waveform: 'dc', offset: 5, amplitude: 5, frequency: 1000 },
          },
          { id: 'm', metadataId: 'instr-ammeter', properties: {} },
          { id: 'part', metadataId: meta, properties: props },
          { id: 'r', metadataId: 'resistor', properties: { value: '1k' } },
        ],
        wires: [
          w('1', 'src', 'SIG', 'm', 'A+'),
          w('2', 'm', 'A-', 'part', a),
          w('3', 'part', b, 'r', '1'),
          w('4', 'r', '2', 'src', 'GND'),
        ],
        boards: [],
      };
      const service = new CircuitSimulationService(
        { getState: () => state, subscribe: () => () => {} } as SimulatorStorePort,
        createElectricalStorePort(),
        getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
        { collectBoardPinStates: () => ({}) },
      );
      services.push(service);
      const capture = () => useElectricalStore.getState();
      const read = () =>
        readLiveMeasurements('part', capture(), {
          metadataId: meta,
          topology: measurementTopology(state),
        });
      await service.tick();
      expect(capture().converged).toBe(true);
      let part = read();
      expect(part.terminals).toEqual({ positive: a, negative: b });
      expect(n(part.current)).toBeCloseTo(
        n(readLiveMeasurements('m', capture(), { metadataId: 'instr-ammeter' }).current),
        8,
      );
      expect(n(part.current)).toBeGreaterThan(0);
      expect(n(part.power)).toBeCloseTo(n(part.voltage) * n(part.current), 12);
      if (meta === 'ptc-ruef090') expect(part.modelLimitation).toContain('trip');
      if (meta === 'fuse-5x20') expect(part.modelLimitation).toContain('blowing');
      // Wrong orientation and truncated/extra sense series cards must never be accepted.
      const snap = capture();
      expect(
        readLiveMeasurements('part', { ...snap, measurementSynthetic: true }, { metadataId: meta })
          .current.available,
      ).toBe(false);
      expect(
        readLiveMeasurements('part', { ...snap, converged: false }, { metadataId: meta }).current
          .available,
      ).toBe(false);
      expect(
        readLiveMeasurements('part', snap, { metadataId: meta, topology: 'changed' }).current
          .available,
      ).toBe(false);
      const lines = snap.measurementNetlist!.split('\n');
      const target = lines.findIndex((line) =>
        line.toLowerCase().startsWith(sensed ? 'v_part_sense ' : 'r_part '),
      );
      expect(target).toBeGreaterThanOrEqual(0);
      const altered = [...lines];
      const fields = altered[target]!.split(/\s+/);
      [fields[1], fields[2]] = [fields[2]!, fields[1]!];
      altered[target] = fields.join(' ');
      expect(
        readLiveMeasurements(
          'part',
          { ...snap, measurementNetlist: altered.join('\n') },
          { metadataId: meta },
        ).current.available,
      ).toBe(false);
      if (sensed) {
        const missing = { ...snap, branchCurrents: {} };
        const m = readLiveMeasurements('part', missing, { metadataId: meta });
        expect(m.voltage.available).toBe(true);
        expect(m.current.available).toBe(false);
        expect(m.power.available).toBe(false);
        const broken = [...lines];
        const series = broken.findIndex((line) =>
          line
            .toLowerCase()
            .startsWith(
              meta === 'led' ? 'd_part ' : meta === 'dc-fan' ? 'r_part_winding ' : 'r_part ',
            ),
        );
        expect(series).toBeGreaterThanOrEqual(0);
        broken[series] += ' extra';
        expect(
          readLiveMeasurements(
            'part',
            { ...snap, measurementNetlist: broken.join('\n') },
            { metadataId: meta },
          ).current.available,
        ).toBe(false);
      }
      state.components[0]!.properties = {
        waveform: 'dc',
        offset: -5,
        amplitude: 5,
        frequency: 1000,
      };
      await service.tick();
      part = read();
      expect(n(part.current)).toBeLessThan(0);
      expect(n(part.power)).toBeGreaterThanOrEqual(0);
      state.components[0]!.properties = {
        waveform: 'sine',
        offset: 0,
        amplitude: 5,
        frequency: 1000,
      };
      await service.tick();
      part = read();
      expect(part.mode).toBe('periodic-rms');
      expect(n(part.voltage)).toBeGreaterThan(0);
      expect(n(part.current)).toBeCloseTo(
        n(readLiveMeasurements('m', capture(), { metadataId: 'instr-ammeter' }).current),
        6,
      );
      expect(n(part.power)).toBeGreaterThan(0);
      if (meta === 'led') expect(n(part.power)).toBeLessThan(n(part.voltage) * n(part.current));
      {
        const wave = capture().timeWaveforms!;
        const noNodes = { ...capture(), timeWaveforms: { ...wave, nodes: new Map() } };
        expect(readLiveMeasurements('part', noNodes, { metadataId: meta }).voltage.available).toBe(
          false,
        );
      }
      if (sensed) {
        const wave = capture().timeWaveforms!;
        const missing = { ...capture(), timeWaveforms: { ...wave, branches: new Map() } };
        const unavailable = readLiveMeasurements('part', missing, { metadataId: meta });
        expect(unavailable.voltage.available).toBe(true);
        expect(unavailable.current.available).toBe(false);
        expect(unavailable.power.available).toBe(false);
      }
    },
  );
});

describe('source terminal power from actual ngspice', () => {
  const cases = [
    { meta: 'signal-generator', positive: 'SIG', negative: 'GND', props: { waveform: 'dc', offset: 5, frequency: 1000, amplitude: 5 } },
    { meta: 'battery-9v', positive: '+', negative: '−', props: {} },
    { meta: 'power-supply', positive: 'SIG', negative: 'GND', props: { mode: 'dc', voltage: 5, currentLimit: 1 } },
  ];
  it.each(cases)('reports $meta delivered power with the correct sign', { timeout: 60_000 }, async ({meta, positive, negative, props}) => {
    __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
    const state = {
      components: [{ id: 'src', metadataId: meta, properties: props as Record<string, unknown> }, { id: 'load', metadataId: 'resistor', properties: { value: '1k' } }],
      wires: [w('1', 'src', positive, 'load', '1'), w('2', 'load', '2', 'src', negative)],
      boards: [],
    };
    const service = new CircuitSimulationService(
      { getState: () => state, subscribe: () => () => {} } as SimulatorStorePort,
      createElectricalStorePort(), getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
      { collectBoardPinStates: () => ({}) },
    );
    services.push(service);
    await service.tick();
    const snapshot = useElectricalStore.getState();
    const source = readLiveMeasurements('src', snapshot, { metadataId: meta, topology: measurementTopology(state) });
    const load = readLiveMeasurements('load', snapshot, { metadataId: 'resistor', topology: measurementTopology(state) });
    expect(n(source.voltage)).toBeGreaterThan(0);
    expect(n(source.current)).toBeLessThan(0);
    expect(n(source.power)).toBeLessThan(0);
    expect(n(source.power)).toBeCloseTo(-n(load.power), 6);
    if (meta === 'signal-generator' || meta === 'power-supply') {
      state.components[0]!.properties = meta === 'signal-generator'
        ? { waveform: 'sine', offset: 0, frequency: 50, amplitude: 5 }
        : { mode: 'ac', voltage: 5, currentLimit: 1, frequency: 50 };
      await service.tick();
      const acSnapshot = useElectricalStore.getState();
      const acSource = readLiveMeasurements('src', acSnapshot, { metadataId: meta, topology: measurementTopology(state) });
      const acLoad = readLiveMeasurements('load', acSnapshot, { metadataId: 'resistor', topology: measurementTopology(state) });
      expect(acSource.mode).toBe('periodic-rms');
      expect(n(acSource.current)).toBeGreaterThan(0); // RMS has no direction
      expect(n(acSource.power)).toBeLessThan(0); // negative means delivered
      expect(n(acSource.power)).toBeCloseTo(-n(acLoad.power), 5);
    }
  });
});

describe('reactive PWM readout from the real service', () => {
  it('marks only emitted, currently mean-held intermediate PWM pads synthetic', { timeout: 60000 }, async () => {
    __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
    const state = {
      components: [
        { id: 'r', metadataId: 'resistor', properties: { value: '1k' } },
        { id: 'c', metadataId: 'capacitor', properties: { value: '100u' } },
      ],
      wires: [
        w('1', 'uno', '9', 'r', '1'),
        w('2', 'r', '2', 'c', '1'),
        w('3', 'c', '2', 'uno', 'GND'),
      ],
      boards: [ { id: 'uno', boardKind: 'arduino-uno', running: true }, { id: 'unused', boardKind: 'arduino-uno', running: true } ],
    };
    let duty = 0.5;
    const service = new CircuitSimulationService(
      { getState: () => state, subscribe: () => () => {} },
      createElectricalStorePort(),
      getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
      { collectBoardPinStates: (id) => id === 'uno' ? { '9': { type: 'pwm', duty } } : { '9': { type: 'pwm', duty: 0.3 } } },
    );
    services.push(service);
    await service.tick();
    let snap = useElectricalStore.getState();
    expect(snap.measurementNetlist).toMatch(/C_c\s/i);
    expect(snap.measurementSynthetic).toBe(true);
    expect(readLiveMeasurements('r', snap, { metadataId: 'resistor', topology: measurementTopology(state) }).mode).toBe('unavailable');
    await service.handleMcuEdge('uno', '9', true, 5);
    snap = useElectricalStore.getState();
    expect(snap.measurementSynthetic).toBe(false);
    // An edge still carries its ordinary step response, not a PWM mixture.
    expect(snap.stepWaveforms).toBeDefined();
    for (const d of [0, 1]) {
      duty = d;
      await service.tick();
      expect(useElectricalStore.getState().measurementSynthetic).toBe(false);
    }
  });
});
