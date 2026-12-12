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

const w = (id: string, a: string, pa: string, b: string, pb: string) => ({
  id,
  start: { componentId: a, pinName: pa },
  end: { componentId: b, pinName: pb },
});
afterEach(() => {
  __resetMixedModeScheduler();
  useElectricalStore.getState().reset();
});

describe('live valve simulation', () => {
  it(
    'publishes the sensed valve current from the real boardless solver',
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
          { id: 'valve', metadataId: 'solenoid-valve-5v', properties: {} },
          { id: 'driver', metadataId: 'mosfet-driver-2n7000', properties: {} },
        ],
        wires: [
          w('1', 'src', 'SIG', 'valve', '+'),
          w('2', 'valve', '-', 'driver', 'OUT'),
          w('3', 'driver', 'GND', 'src', 'GND'),
          w('4', 'driver', 'SIG', 'src', 'SIG'),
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
      try {
        await service.tick();
        const snap = useElectricalStore.getState();
        expect(snap.converged).toBe(true);
        expect(snap.branchCurrents.v_valve_sense).toBeGreaterThan(0.075);
      } finally {
        service.stop();
      }
    },
  );
});
