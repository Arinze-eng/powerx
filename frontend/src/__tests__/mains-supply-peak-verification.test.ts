import { describe, expect, it } from 'vitest';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import type { BuildNetlistInput } from '../simulation/spice/types';

/** A rated 5 V OLED and 10 kΩ load on a sine source. Voltage is PEAK, not RMS. */
function circuit(peak: number, waveform: 'sine' | 'dc' = 'sine'): BuildNetlistInput {
  return {
    components: [
      { id: 'src', metadataId: 'signal-generator', properties: { waveform, amplitude: peak, frequency: 50, offset: 0 } },
      { id: 'oled', metadataId: 'ssd1306', properties: {} },
      { id: 'load', metadataId: 'resistor', properties: { value: '10k', power: '25' } },
    ],
    wires: [
      { id: '1', start: { componentId: 'src', pinName: 'SIG' }, end: { componentId: 'oled', pinName: 'VIN' } },
      { id: '2', start: { componentId: 'src', pinName: 'SIG' }, end: { componentId: 'load', pinName: '1' } },
      { id: '3', start: { componentId: 'src', pinName: 'GND' }, end: { componentId: 'oled', pinName: 'GND' } },
      { id: '4', start: { componentId: 'src', pinName: 'GND' }, end: { componentId: 'load', pinName: '2' } },
    ],
    boards: [],
    analysis: waveform === 'sine'
      ? { kind: 'tran', step: '0.0005', stop: '0.08', period: 0.02, timeVarying: true }
      : { kind: 'op' },
  };
}

describe('AC peak supply rating verification', () => {
  it('warns on a 220 V RMS-class sine despite its zero-volt operating point', async () => {
    const result = await verifyCircuit(circuit(311.127));
    const warning = result.warnings.find((w) => w.code === 'over-voltage' && w.componentId === 'oled');
    expect(warning).toBeDefined();
    expect(warning!.metric).toBeGreaterThan(300);
    expect(warning!.message).toContain('waveform peak');
    expect(result.warnings.find((w) => w.code === 'hazardous-voltage')?.message).toMatch(/simulation does not verify/i);
  });

  it('warns when a low-voltage source is stepped up by a transformer', async () => {
    const input: BuildNetlistInput = {
      components: [
        { id: 'src', metadataId: 'signal-generator', properties: { waveform: 'sine', amplitude: 12, frequency: 50, offset: 0 } },
        { id: 'xf', metadataId: 'transformer', properties: { ratio: 20 } },
        { id: 'load', metadataId: 'resistor', properties: { value: '10k', power: '25' } },
      ],
      wires: [
        { id: 'a', start: { componentId: 'src', pinName: 'SIG' }, end: { componentId: 'xf', pinName: 'P1' } },
        { id: 'b', start: { componentId: 'src', pinName: 'GND' }, end: { componentId: 'xf', pinName: 'P2' } },
        { id: 'c', start: { componentId: 'xf', pinName: 'S1' }, end: { componentId: 'load', pinName: '1' } },
        { id: 'd', start: { componentId: 'xf', pinName: 'S2' }, end: { componentId: 'load', pinName: '2' } },
      ],
      boards: [], analysis: { kind: 'tran', step: '0.0005', stop: '0.08', period: 0.02, timeVarying: true },
    };
    const result = await verifyCircuit(input);
    const warning = result.warnings.find((w) => w.code === 'hazardous-voltage');
    expect(warning).toBeDefined();
    expect(warning!.metric).toBeGreaterThan(50);
    expect(warning!.message).toContain('relative to its reference');
  });

  it('does not invent an overvoltage when the waveform stays inside the voltage rating', async () => {
    const result = await verifyCircuit(circuit(4));
    expect(result.warnings.some((w) => w.code === 'over-voltage' && w.componentId === 'oled')).toBe(false);
    expect(result.warnings.some((w) => w.code === 'hazardous-voltage')).toBe(false);
  });
});
