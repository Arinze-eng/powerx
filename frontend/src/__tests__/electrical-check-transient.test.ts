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
      expect(report.findings.some((finding) => finding.code === 'resistor-overpower')).toBe(true);
      expect(report.safety_limitation).toMatch(/not proof of real electrical safety/i);
      const source = report.parts.find((part) => part.id === 'src');
      expect(source?.pins.SIG?.rms_volts).toBeCloseTo(12 / Math.sqrt(2), 0);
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

it('reports a 220 V RMS lamp load and high-voltage limitation to the AI', { timeout: 60_000 }, async () => {
  const component = (id: string, metadataId: string, properties: Record<string, unknown>) => ({
    id, metadataId, properties, x: 0, y: 0,
  });
  const wire = (id: string, a: string, pa: string, b: string, pb: string) => ({
    id, start: { componentId: a, pinName: pa, x: 0, y: 0 },
    end: { componentId: b, pinName: pb, x: 0, y: 0 }, color: '#666', waypoints: [],
  });
  useSimulatorStore.setState({
    components: [
      component('src', 'signal-generator', { waveform: 'sine', frequency: 50, amplitude: 220 * Math.SQRT2, offset: 0 }),
      component('lamp', 'incandescent-lamp-230v', { wattage: '60' }),
    ],
    wires: [wire('a', 'src', 'SIG', 'lamp', '1'), wire('b', 'src', 'GND', 'lamp', '2')],
    boards: [],
  } as never);
  setSpecTargets([{ component_id: 'lamp', quantity: 'power', min: 50, max: 60 }]);
  const result = await runElectricalCheck();
  expect(result.solved).toBe(true);
  expect(result.measurement_mode).toBe('transient-rms');
  expect(result.findings.some((f) => f.code === 'hazardous-voltage')).toBe(true);
  expect(result.safety_limitation).toMatch(/not proof of real electrical safety/i);
  // The 20-sample/period capture represents a sine with linear segments;
  // integrating those segments exactly gives a small interpolation error.
  const expectedPower = 60 * (220 / 230) ** 2;
  expect(result.parts.find((p) => p.id === 'lamp')?.power_mean_w).toBeGreaterThan(expectedPower * 0.98);
  expect(result.parts.find((p) => p.id === 'lamp')?.power_mean_w).toBeLessThan(expectedPower * 1.02);
  expect(result.spec_misses).toEqual([]);
});
