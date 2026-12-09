// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import metadata from '../../public/components-metadata.json';
import overrides from '../../../scripts/component-overrides.json';
import { useElectricalStore } from '../store/useElectricalStore';
import { IncandescentLampElement } from '../velxio-elements/incandescent-lamp-element';
import { lampBrightness } from '../simulation/parts/IncandescentLampPart';
import { lampResistance } from '../simulation/parts/incandescentModel';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { solveInput } from './helpers/solveInput';
import type { Wire } from '../types/wire';

const wire = (id: string, a: [string, string], b: [string, string]) =>
  ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } }) as Wire;

function circuit(voltage: number, wattage = '60', connected = true) {
  return {
    components: [
      { id: 'ps', metadataId: 'power-supply', properties: { mode: 'ac', voltage: voltage * Math.SQRT2, frequency: 50, currentLimit: 2 } },
      { id: 'Lamp1', metadataId: 'incandescent-lamp-230v', properties: { wattage } },
    ],
    wires: [wire('a', ['ps', 'SIG'], ['Lamp1', '1']),
      ...(connected ? [wire('b', ['Lamp1', '2'], ['ps', 'GND'])] : [])],
    boards: [],
  };
}

async function solveLamp(voltage: number, wattage = '60', connected = true) {
  const input = buildInputFromStore(circuit(voltage, wattage, connected));
  const solve = await solveInput(input);
  useElectricalStore.setState({ ...solve, analysisMode: 'tran', error: null });
  return solve;
}

afterEach(() => useElectricalStore.getState().reset());

describe('230 V incandescent lamp', () => {
  it('ships its catalog and regeneration source, with correctly placed non-polar pins', () => {
    const a = metadata.components.find(c => c.id === 'incandescent-lamp-230v');
    const b = overrides._customComponents.find(c => c.id === 'incandescent-lamp-230v');
    expect(a).toEqual(b);
    const element = document.createElement('velxio-incandescent-lamp') as IncandescentLampElement;
    expect(element.pinInfo.map(p => [p.name, p.x, p.y])).toEqual([['1', 0, 90], ['2', 100, 90]]);
    expect(element.brightness).toBe(0);
  });

  it('draws 60 W at 230 V RMS and glows despite a zero-mean sine', { timeout: 30_000 }, async () => {
    const solve = await solveLamp(230);
    const wave = solve.timeWaveforms!;
    const current = wave.branches.get('v_lamp1_sense')!;
    expect(current).toBeDefined();
    expect(Math.max(...current)).toBeGreaterThan(0.3);
    expect(Math.min(...current)).toBeLessThan(-0.3);
    expect(lampBrightness('Lamp1', 60)).toBeGreaterThan(0.94);
    expect(lampBrightness('Lamp1', 60)).toBeLessThanOrEqual(1);
    expect(lampResistance(60)).toBeCloseTo(881.6667, 3);
  });

  it('works at 220 V RMS, with power based on its 230 V nominal rating', { timeout: 30_000 }, async () => {
    const solve = await solveLamp(220);
    const current = solve.timeWaveforms!.branches.get('v_lamp1_sense')!;
    expect(Math.max(...current)).toBeCloseTo(Math.SQRT2 * 220 / lampResistance(60), 1);
    expect(lampBrightness('Lamp1', 60)).toBeCloseTo((220 / 230) ** 2, 1);
  });

  it('is dim at half RMS voltage and dark on an open lead', { timeout: 30_000 }, async () => {
    await solveLamp(115);
    expect(lampBrightness('Lamp1', 60)).toBeCloseTo(0.25, 1);
    await solveLamp(230, '60', false);
    expect(lampBrightness('Lamp1', 60)).toBe(0);
  });

  it('changes load current with rated wattage', { timeout: 30_000 }, async () => {
    const solve = await solveLamp(230, '40');
    const wave = solve.timeWaveforms!;
    const current = wave.branches.get('v_lamp1_sense')!;
    expect(Math.max(...current)).toBeCloseTo(Math.SQRT2 * 40 / 230, 1);
    expect(lampBrightness('Lamp1', 40)).toBeGreaterThan(0.94);
  });

  it('responds to the voltage left by a series load, not source voltage', { timeout: 30_000 }, async () => {
    const c = circuit(230);
    c.components.push({ id: 'r', metadataId: 'resistor', properties: { value: String(lampResistance(60)) } } as never);
    c.wires = [wire('a', ['ps', 'SIG'], ['r', '1']), wire('b', ['r', '2'], ['Lamp1', '1']), wire('c', ['Lamp1', '2'], ['ps', 'GND'])];
    const solve = await solveInput(buildInputFromStore(c));
    useElectricalStore.setState({ ...solve, analysisMode: 'tran', error: null });
    expect(lampBrightness('Lamp1', 60)).toBeCloseTo(0.25, 1);
  });

  it('turns on and off as a series switch closes and opens', { timeout: 30_000 }, async () => {
    const c = circuit(230);
    c.components.push({ id: 'sw', metadataId: 'slide-switch', properties: { value: 0 } } as never);
    c.wires = [wire('a', ['ps', 'SIG'], ['sw', '1']), wire('b', ['sw', '2'], ['Lamp1', '1']), wire('c', ['Lamp1', '2'], ['ps', 'GND'])];
    let solve = await solveInput(buildInputFromStore(c));
    useElectricalStore.setState({ ...solve, analysisMode: 'tran', error: null });
    expect(lampBrightness('Lamp1', 60)).toBeGreaterThan(0.94);
    (c.components[2]!.properties as Record<string, unknown>).value = 1;
    solve = await solveInput(buildInputFromStore(c));
    useElectricalStore.setState({ ...solve, analysisMode: 'tran', error: null });
    expect(lampBrightness('Lamp1', 60)).toBe(0);
  });

  it('supports the 220–240 V RMS range without treating it as peak voltage', { timeout: 30_000 }, async () => {
    await solveLamp(220);
    expect(lampBrightness('Lamp1', 60)).toBeCloseTo((220 / 230) ** 2, 1);
    await solveLamp(240);
    expect(lampBrightness('Lamp1', 60)).toBeCloseTo(1);
  });

  it('time-weights mixed DC states by power and fails dark on invalid solver values', () => {
    useElectricalStore.setState({ window: { ms: 100, states: [
      { weight: 0.25, ms: 25, levels: {}, nodeVoltages: {}, branchCurrents: { v_lamp1_sense: 60 / 230 } },
      { weight: 0.75, ms: 75, levels: {}, nodeVoltages: {}, branchCurrents: { v_lamp1_sense: 0 } },
    ] } });
    expect(lampBrightness('Lamp1', 60)).toBeCloseTo(0.25);
    useElectricalStore.setState({ window: undefined, branchCurrents: { v_lamp1_sense: NaN } });
    expect(lampBrightness('Lamp1', 60)).toBe(0);
  });

  it('updates artwork only from solved current and resets on detach or missing solve', () => {
    const lamp = document.createElement('velxio-incandescent-lamp') as IncandescentLampElement;
    const attach = PartSimulationRegistry.get('incandescent-lamp-230v')!.attachEvents!;
    const detach = attach(lamp, {} as never, () => null, 'Lamp1');
    expect(lamp.brightness).toBe(0);
    useElectricalStore.setState({ branchCurrents: { v_lamp1_sense: 60 / 230 } });
    expect(lamp.brightness).toBeCloseTo(1);
    expect(Number(lamp.shadowRoot!.getElementById('glow')!.getAttribute('opacity'))).toBeCloseTo(1);
    useElectricalStore.setState({ branchCurrents: {} });
    expect(lamp.brightness).toBe(0);
    useElectricalStore.setState({ branchCurrents: { v_lamp1_sense: 60 / 230 } });
    detach();
    expect(lamp.brightness).toBe(0);
  });
});
