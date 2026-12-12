// @vitest-environment jsdom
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
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { DcMotorElement, WaterPumpElement } from '../velxio-elements/motor-elements';
import '../simulation/parts/MotorLoadPart';

const wire = (id: string, a: string, pa: string, b: string, pb: string) => ({
  id,
  start: { componentId: a, pinName: pa },
  end: { componentId: b, pinName: pb },
});
afterEach(() => {
  __resetMixedModeScheduler();
  useElectricalStore.getState().reset();
});
describe.each([
  ['dc-motor-5v', DcMotorElement],
  ['water-pump-5v', WaterPumpElement],
] as const)('%s live solver', (id, Element) => {
  it(
    'publishes sensed power and drives the actual element, then stops on reset',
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
          { id: 'load', metadataId: id, properties: {} },
          { id: 'driver', metadataId: 'mosfet-driver-2n7000', properties: {} },
        ],
        wires: [
          wire('1', 'src', 'SIG', 'load', '+'),
          wire('2', 'load', '-', 'driver', 'OUT'),
          wire('3', 'driver', 'GND', 'src', 'GND'),
          wire('4', 'driver', 'SIG', 'src', 'SIG'),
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
      const el = new Element();
      const detach = PartSimulationRegistry.get(id)!.attachEvents!(
        el,
        {} as never,
        () => null,
        'load',
      );
      try {
        expect(el.hasAttribute('running')).toBe(false);
        await service.tick();
        expect(useElectricalStore.getState().converged).toBe(true);
        expect(useElectricalStore.getState().branchCurrents.v_load_sense).toBeGreaterThan(0.03);
        expect(el.hasAttribute('running')).toBe(true);
        useElectricalStore.getState().reset();
        expect(el.hasAttribute('running')).toBe(false);
      } finally {
        detach();
        service.stop();
      }
    },
  );
});

describe.each([
  ['dc-motor-5v', DcMotorElement],
  ['water-pump-5v', WaterPumpElement],
] as const)('%s synthetic PWM visual', (id, Element) => {
  it.each(['own', 'unrelated'] as const)(
    'shows a non-directional approximate indicator for real %s PWM and no powered indicator for a floating supply',
    { timeout: 60000 },
    async (kind) => {
      __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
      const state = {
        components: [
          {
            id: 'src',
            metadataId: 'signal-generator',
            properties: { waveform: 'dc', offset: 5, amplitude: 1, frequency: 1000 },
          },
          { id: 'load', metadataId: id, properties: {} },
          { id: 'driver', metadataId: 'mosfet-driver-2n7000', properties: {} },
          ...(kind === 'unrelated'
            ? [{ id: 'r', metadataId: 'resistor', properties: { value: '1000' } }]
            : []),
        ],
        wires: [
          wire('1', 'src', 'SIG', 'load', '+'),
          wire('2', 'load', '-', 'driver', 'OUT'),
          wire('3', 'driver', 'GND', 'src', 'GND'),
          wire('4', 'driver', 'GND', 'arduino-uno', 'GND.1'),
          ...(kind === 'own'
            ? [wire('5', 'driver', 'SIG', 'arduino-uno', '9')]
            : [
                wire('5', 'driver', 'SIG', 'src', 'SIG'),
                wire('6', 'arduino-uno', '9', 'r', '1'),
                wire('7', 'r', '2', 'arduino-uno', 'GND.1'),
              ]),
        ],
        boards: [{ id: 'arduino-uno', boardKind: 'arduino-uno', running: true }],
      };
      const port: SimulatorStorePort = { getState: () => state, subscribe: () => () => {} };
      const service = new CircuitSimulationService(
        port,
        createElectricalStorePort(),
        getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
        {
          collectBoardPinStates: () => ({ '9': { type: 'pwm', duty: 0.5 } }),
        },
      );
      const el = new Element();
      const detach = PartSimulationRegistry.get(id)!.attachEvents!(
        el,
        {} as never,
        () => null,
        'load',
      );
      try {
        await service.tick();
        const snap = useElectricalStore.getState();
        expect(snap.converged).toBe(true);
        expect(snap.measurementSynthetic).toBe(true);
        expect(el.hasAttribute('running')).toBe(false);
        expect(el.hasAttribute('approximate')).toBe(true);
        expect(el.style.getPropertyValue('--direction')).toBe('normal');
        expect(el.title).toContain('direction and speed are unknown');
        const a = snap.pinNetMap.get('load:+')!;
        useElectricalStore.setState({ floatingNets: new Set([a]) });
        expect(el.hasAttribute('running')).toBe(false);
        expect(el.hasAttribute('approximate')).toBe(false);
        expect(el.hasAttribute('unknown')).toBe(true);
      } finally {
        detach();
        service.stop();
      }
    },
  );
});

describe.each([
  ['dc-motor-5v', DcMotorElement],
  ['water-pump-5v', WaterPumpElement],
] as const)('%s isolated supply', (id, Element) => {
  it(
    'does not show powered motion or the approximate hint for a floating battery island',
    { timeout: 60000 },
    async () => {
      __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
      const state = {
        components: [
          { id: 'battery', metadataId: 'battery-9v', properties: {} },
          { id: 'load', metadataId: id, properties: {} },
          { id: 'r', metadataId: 'resistor', properties: { value: '1000' } },
        ],
        wires: [
          wire('1', 'battery', '+', 'load', '+'),
          wire('2', 'battery', '-', 'load', '-'),
          wire('3', 'arduino-uno', '9', 'r', '1'),
          wire('4', 'r', '2', 'arduino-uno', 'GND.1'),
        ],
        boards: [{ id: 'arduino-uno', boardKind: 'arduino-uno', running: true }],
      };
      const port: SimulatorStorePort = { getState: () => state, subscribe: () => () => {} };
      const service = new CircuitSimulationService(
        port,
        createElectricalStorePort(),
        getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
        {
          collectBoardPinStates: () => ({ '9': { type: 'pwm', duty: 0.5 } }),
        },
      );
      const el = new Element();
      const detach = PartSimulationRegistry.get(id)!.attachEvents!(
        el,
        {} as never,
        () => null,
        'load',
      );
      try {
        await service.tick();
        const snap = useElectricalStore.getState();
        expect(snap.converged).toBe(true);
        expect(snap.measurementSynthetic).toBe(true);
        expect(snap.floatingNets?.has(snap.pinNetMap.get('load:+')!)).toBe(true);
        expect(el.hasAttribute('running')).toBe(false);
        expect(el.hasAttribute('approximate')).toBe(false);
        expect(el.hasAttribute('unknown')).toBe(true);
      } finally {
        detach();
        service.stop();
      }
    },
  );
});
