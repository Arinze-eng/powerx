import { afterEach, expect, it } from 'vitest';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { runElectricalCheck } from '../components/assistant/electricalCheck';
import { resetDesignLoop, setSpecTargets } from '../components/assistant/designLoop';

const original = useSimulatorStore.getState();
afterEach(() => {
  useSimulatorStore.setState({ components: original.components, wires: original.wires, boards: original.boards } as never);
  resetDesignLoop();
});

it('checks RMS across a floating transformer secondary load', { timeout: 60_000 }, async () => {
  const component = (id: string, metadataId: string, properties: Record<string, unknown> = {}) => ({ id, metadataId, properties, x: 0, y: 0 });
  const wire = (id: string, a: string, pa: string, b: string, pb: string) => ({ id, start: { componentId: a, pinName: pa, x: 0, y: 0 }, end: { componentId: b, pinName: pb, x: 0, y: 0 }, color: '#666', waypoints: [] });
  useSimulatorStore.setState({
    components: [
      component('src', 'signal-generator', { waveform: 'sine', frequency: 50, amplitude: 12, offset: 0 }),
      component('primary-load', 'resistor', { value: '100' }),
      component('xfmr', 'transformer', { ratio: '2' }),
      component('load', 'resistor', { value: '100', power: '5' }),
    ],
    wires: [wire('w1', 'src', 'SIG', 'primary-load', '1'), wire('w2', 'primary-load', '2', 'xfmr', 'P1'), wire('w3', 'src', 'GND', 'xfmr', 'P2'), wire('w4', 'xfmr', 'S1', 'load', '1'), wire('w5', 'load', '2', 'xfmr', 'S2')],
    boards: [],
  } as never);
  setSpecTargets([{ component_id: 'load', quantity: 'voltage', pin: '1', reference_pin: '2', min: 100 }]);
  const report = await runElectricalCheck();
  expect(report.solved).toBe(true);
  expect(report.measurement_mode).toBe('transient-rms');
  expect(report.spec_misses).toHaveLength(1);
  const voltage = report.spec_misses[0].value;
  const current = report.parts.find((part) => part.id === 'load')?.current_rms_a;
  expect(voltage).not.toBeNull();
  expect(current).toBeGreaterThan(0.001);
  expect(voltage!).toBeCloseTo(current! * 100, 6);
});
