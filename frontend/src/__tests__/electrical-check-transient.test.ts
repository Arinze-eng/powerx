import { afterEach, describe, expect, it } from 'vitest';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { runElectricalCheck } from '../components/assistant/electricalCheck';
import { resetDesignLoop, setSpecTargets } from '../components/assistant/designLoop';

const original = useSimulatorStore.getState();

afterEach(() => {
  useSimulatorStore.setState({
    components: original.components,
    wires: original.wires,
    boards: original.boards,
  } as never);
  resetDesignLoop();
});

describe('electrical_check transient measurements', () => {
  it(
    'measures a transformer-fed sine with RMS voltage/current instead of zero DC values',
    { timeout: 60_000 },
    async () => {
      const component = (
        id: string,
        metadataId: string,
        properties: Record<string, unknown> = {},
      ) => ({
        id,
        metadataId,
        properties,
        x: 0,
        y: 0,
      });
      const wire = (
        id: string,
        componentA: string,
        pinA: string,
        componentB: string,
        pinB: string,
      ) => ({
        id,
        start: { componentId: componentA, pinName: pinA, x: 0, y: 0 },
        end: { componentId: componentB, pinName: pinB, x: 0, y: 0 },
        color: '#666',
        waypoints: [],
      });
      useSimulatorStore.setState({
        components: [
          component('src', 'signal-generator', {
            waveform: 'sine',
            frequency: 50,
            amplitude: 12,
            offset: 0,
          }),
          component('primary-load', 'resistor', { value: '100' }),
          component('xfmr', 'transformer', { ratio: '2' }),
          component('load', 'resistor', { value: '100', power: '5' }),
        ],
        wires: [
          wire('w1', 'src', 'SIG', 'primary-load', '1'),
          wire('w2', 'primary-load', '2', 'xfmr', 'P1'),
          wire('w3', 'src', 'GND', 'xfmr', 'P2'),
          wire('w4', 'xfmr', 'S1', 'load', '1'),
          wire('w5', 'load', '2', 'xfmr', 'S2'),
        ],
        boards: [],
      } as never);
      setSpecTargets([{ component_id: 'load', quantity: 'current', min: 0.001 }]);

      const report = await runElectricalCheck();

      if (!report.solved) throw new Error(JSON.stringify(report));
      expect(report.solved).toBe(true);
      expect(report.measurement_mode).toBe('transient-rms');
      const xfmr = report.parts.find((part) => part.id === 'xfmr');
      const secondaryVoltage = xfmr?.pins.S1?.rms_volts;
      expect(secondaryVoltage).toBeDefined();
      expect(secondaryVoltage).toBeGreaterThan(0.1);
      const load = report.parts.find((part) => part.id === 'load');
      expect(load?.current_rms_a).toBeGreaterThan(0.001);
      expect(load?.power_mean_w).toBeGreaterThan(0);
      expect(report.spec_misses).toEqual([]);
    },
  );
});
