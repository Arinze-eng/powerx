import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import metadata from '../../public/components-metadata.json';
import { inferPinContract } from '../components/assistant/assistantWiring';
import { POWER_PART_GEOMETRY } from '../velxio-elements/power-part-geometry';
import { POWER_PART_TAGS } from '../velxio-elements/power-part-element';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { readVoltmeter } from '../simulation/spice/probes';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import type { Wire } from '../types/wire';
import { solveInput } from './helpers/solveInput';

const ids = [
  'ic-lm317', 'ic-tl431', 'ic-lm4040-2v5', 'ic-ina180a1',
  'ic-tps22919', 'ic-mcp100-300', 'ic-icl7660',
];

describe('KiCad-aligned PowerX parts', () => {
  it.each(ids)('%s connects matching catalog pins to a built-in SPICE mapper', (id) => {
    const entry = metadata.components.find((part) => part.id === id);
    const pins = Object.keys(POWER_PART_GEOMETRY[id]!.pins);
    const svg = readFileSync(new URL(`../../public/component-svgs/power/${id}.svg`, import.meta.url), 'utf8');
    expect(entry).toMatchObject({ tagName: POWER_PART_TAGS[id], pinCount: pins.length });
    expect(entry?.tags).toContain('power');
    expect(svg).toContain('<svg');
    const nets = new Map(pins.map((pin, i) => [pin, `n${i}`]));
    // ICL7660 uses its internal oscillator with OSC left unconnected.
    nets.delete('OSC');
    expect(componentToSpice({ id, metadataId: id, properties: {} }, (pin) => nets.get(pin) ?? null, { vcc: 5 })?.cards.length).toBeGreaterThan(0);
  });

  it('requires the flying-capacitor and amplifier input connections without requiring NC', () => {
    const contract = (id: string) => inferPinContract(id, Object.keys(POWER_PART_GEOMETRY[id]!.pins));
    expect(contract('ic-icl7660')).toMatchObject({
      requiredPins: ['V+', 'VOUT', 'GND', 'CAP+', 'CAP-'], ncPins: ['NC'],
    });
    expect(contract('ic-ina180a1')).toMatchObject({
      requiredPins: ['IN+', 'IN-', 'VS', 'OUT', 'GND'], powerPins: ['VS'], groundPins: ['GND'],
    });
  });

  it.each([
    ['ic-ina180a1', 'VS', 'GND'], ['ic-tps22919', 'VIN', 'GND'],
    ['ic-mcp100-300', 'VDD', 'VSS'], ['ic-icl7660', 'V+', 'GND'],
  ])('%s leaves named supply and return nets at their wired potentials', (metadataId, supply, ground) => {
    const input = buildInputFromStore({
      components: [
        { id: 'u', metadataId, properties: {} },
        { id: 'rt', metadataId: 'resistor', properties: { value: '1k' } },
        { id: 'rb', metadataId: 'resistor', properties: { value: '1k' } },
      ],
      wires: [
        { id: 's', start: { componentId: 'u', pinName: supply }, end: { componentId: 'rt', pinName: '1' } } as Wire,
        { id: 'g', start: { componentId: 'u', pinName: ground }, end: { componentId: 'rb', pinName: '1' } } as Wire,
      ],
      boards: [],
    });
    const { pinNetMap } = buildNetlist(input);
    expect(pinNetMap.get(`u:${supply}`)).toMatch(/^n\d+$/);
    expect(pinNetMap.get(`u:${ground}`)).toMatch(/^n\d+$/);
    expect(pinNetMap.get(`u:${supply}`)).not.toBe(pinNetMap.get(`u:${ground}`));
  });

  it('automatically simulates a wired charge pump as a transient and produces a loaded negative rail', async () => {
    const wire = (id: string, a: [string, string], b: [string, string]) => ({
      id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] },
    }) as Wire;
    const components = [
      { id: 'ps', metadataId: 'power-supply', properties: { mode: 'dc', voltage: 5, currentLimit: 1 } },
      { id: 'pump', metadataId: 'ic-icl7660', properties: {} },
      { id: 'fly', metadataId: 'capacitor', properties: { value: '10u' } },
      { id: 'reservoir', metadataId: 'capacitor', properties: { value: '10u' } },
      { id: 'load', metadataId: 'resistor', properties: { value: '10k' } },
      { id: 'vm', metadataId: 'instr-voltmeter', properties: {} },
    ];
    const wires = [
      wire('a', ['ps', 'SIG'], ['pump', 'V+']), wire('b', ['ps', 'GND'], ['pump', 'GND']),
      wire('c', ['pump', 'CAP+'], ['fly', '1']), wire('d', ['pump', 'CAP-'], ['fly', '2']),
      wire('e', ['pump', 'VOUT'], ['reservoir', '2']), wire('f', ['pump', 'GND'], ['reservoir', '1']),
      wire('g', ['pump', 'VOUT'], ['load', '1']), wire('h', ['pump', 'GND'], ['load', '2']),
      wire('i', ['pump', 'VOUT'], ['vm', 'V+']), wire('j', ['pump', 'GND'], ['vm', 'V-']),
    ];
    const input = buildInputFromStore({ components, wires, boards: [] });
    expect(input.analysis).toMatchObject({ kind: 'tran', period: 0.0002 });
    const solved = await solveInput(input);
    const lookup = (id: string, pin: string) => solved.pinNetMap?.get(`${id}:${pin}`) ?? null;
    const reading = readVoltmeter(components[5]!, lookup, solved, solved.timeWaveforms);
    expect(reading.value).toBeLessThan(-4);
    expect(reading.value).toBeGreaterThan(-5.1);
  });
});
