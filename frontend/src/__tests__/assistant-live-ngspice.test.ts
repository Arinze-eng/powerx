// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { executeAssistantTool } from '../components/assistant/assistantTools';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { CircuitSimulationService, type SimulatorStorePort, type MixedModeSchedulerPort } from '../simulation/spice/CircuitSimulationService';
import { getMixedModeScheduler, __resetMixedModeScheduler, __setSchedulerSolverFactoryForTests } from '../simulation/spice/MixedModeScheduler';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { createElectricalStorePort } from '../simulation/spice/start';

const original = useSimulatorStore.getState();
let service: CircuitSimulationService | undefined;
afterEach(() => {
  service?.stop();
  service = undefined;
  __resetMixedModeScheduler();
  useElectricalStore.getState().reset();
  useSimulatorStore.setState({
    components: original.components, wires: original.wires, boards: original.boards,
    burntComponents: original.burntComponents, hydrationSeq: original.hydrationSeq,
  });
});

it('reads a real PowerX ngspice solve through the assistant and rejects stale wiring', { timeout: 60_000 }, async () => {
  const wire = (id: string, a: string, ap: string, b: string, bp: string) => ({
    id, start: { componentId: a, pinName: ap, x: 0, y: 0 },
    end: { componentId: b, pinName: bp, x: 0, y: 0 }, color: '#666', waypoints: [],
  });
  useSimulatorStore.setState({
    components: [
      { id: 'src', metadataId: 'signal-generator', properties: { waveform: 'dc', offset: 5, amplitude: 1, frequency: 1000 }, x: 0, y: 0 },
      { id: 'load', metadataId: 'resistor', properties: { value: '1k' }, x: 0, y: 0 },
    ],
    wires: [wire('a', 'src', 'SIG', 'load', '1'), wire('b', 'load', '2', 'src', 'GND')],
    boards: [],
    burntComponents: new Set(),
  } as never);
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
  service = new CircuitSimulationService(
    useSimulatorStore as unknown as SimulatorStorePort,
    createElectricalStorePort(),
    getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
    { collectBoardPinStates: () => ({}) },
  );
  await service.tick();
  const call = () => executeAssistantTool('read_live_measurements', JSON.stringify({ component_id: 'load' }));
  const result = await call();
  expect(result.ok).toBe(true);
  const measurement = result.data.measurement as {
    freshness: string;
    voltage: { available: boolean; value?: number };
    current: { available: boolean; value?: number };
    power: { available: boolean; value?: number };
  };
  expect(measurement.freshness).toBe('canvas-matched');
  expect(measurement.voltage.available).toBe(true);
  expect(measurement.voltage.value).toBeCloseTo(5, 4);
  expect(measurement.current.value).toBeCloseTo(0.005, 7);
  expect(measurement.power.value).toBeCloseTo(0.025, 6);

  useSimulatorStore.setState({ wires: [wire('a', 'src', 'SIG', 'load', '1')] } as never);
  const stale = await call();
  expect(stale.ok).toBe(true);
  expect(stale.data.measurement).toMatchObject({
    freshness: 'stale',
    voltage: { available: false }, current: { available: false }, power: { available: false },
  });
});
