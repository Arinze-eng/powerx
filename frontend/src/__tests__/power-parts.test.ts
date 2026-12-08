// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import metadata from '../../public/components-metadata.json';
import type { ComponentMetadata } from '../types/component-metadata';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import { POWER_PART_GEOMETRY } from '../velxio-elements/power-part-geometry';
import {
  POWER_PART_LABEL,
  POWER_PART_SIZE_PX,
  POWER_PART_TAGS,
  PowerPartElement,
  powerPartLayout,
} from '../velxio-elements/power-part-element';
import '../velxio-elements/power-part-element';

const components = (metadata as { components: ComponentMetadata[] }).components;
const POWER_IDS = Object.keys(POWER_PART_TAGS);

type Spice = Parameters<typeof componentToSpice>[0];

function emit(
  metadataId: string,
  pins: Record<string, string | null>,
  properties: Record<string, unknown> = {},
) {
  const comp = { id: 'p1', metadataId, properties } as Spice;
  return componentToSpice(comp, (pin) => pins[pin] ?? null, { vcc: 5 });
}

describe('power parts: catalog', () => {
  it('lists the seven parts in the component metadata with their tags', () => {
    for (const id of POWER_IDS) {
      const entry = components.find((c) => c.id === id);
      expect(entry, id).toBeDefined();
      expect(entry).toMatchObject({ tagName: POWER_PART_TAGS[id], category: 'analog' });
      expect(entry!.tags).toContain('power');
    }
  });

  it('keeps each metadata pin count equal to the geometry pins', () => {
    for (const id of POWER_IDS) {
      const entry = components.find((c) => c.id === id)!;
      expect(entry.pinCount, id).toBe(Object.keys(POWER_PART_GEOMETRY[id].pins).length);
    }
  });

  it('registers a custom element for every tag', () => {
    for (const tag of Object.values(POWER_PART_TAGS)) {
      expect(customElements.get(tag), tag).toBeDefined();
    }
  });

  it('has a label for every part', () => {
    for (const id of POWER_IDS) expect(POWER_PART_LABEL[id], id).toBeTruthy();
  });
});

describe('power parts: layout', () => {
  // Leads may run a little past the drawing (the LDO's legs, the battery's
  // terminals), so pins get a margin of 16 px beyond the box.
  it.each(POWER_IDS)('%s has its pins on or near the drawing', (id) => {
    const layout = powerPartLayout(POWER_PART_GEOMETRY[id]);
    expect(Math.max(layout.width, layout.height)).toBeCloseTo(POWER_PART_SIZE_PX, 0);
    expect(layout.pins.length).toBe(Object.keys(POWER_PART_GEOMETRY[id].pins).length);
    for (const pin of layout.pins) {
      expect(pin.x, `${id} ${pin.name} x`).toBeGreaterThanOrEqual(-16);
      expect(pin.x, `${id} ${pin.name} x`).toBeLessThanOrEqual(layout.width + 16);
      expect(pin.y, `${id} ${pin.name} y`).toBeGreaterThanOrEqual(-16);
      expect(pin.y, `${id} ${pin.name} y`).toBeLessThanOrEqual(layout.height + 16);
    }
  });

  it('gives the element the pin names the simulator wires to', () => {
    const expected: Record<string, string[]> = {
      'battery-pack-4aaa': ['+', '−'],
      'solar-panel-6v': ['+', '−'],
      'fuse-5x20': ['1', '2'],
      transformer: ['P1', 'P2', 'S1', 'S2'],
      'ldo-ka78r05': ['VIN', 'VOUT', 'GND'],
      'boost-ncp1400': ['VIN', 'VOUT', 'GND'],
      'buck-lm2596': ['IN+', 'IN-', 'OUT+', 'OUT-'],
    };
    for (const [id, names] of Object.entries(expected)) {
      const tag = POWER_PART_TAGS[id];
      const el = document.createElement(tag) as PowerPartElement;
      expect(el).toBeInstanceOf(PowerPartElement);
      expect(el.pinInfo.map((p) => p.name)).toEqual(names);
    }
  });
});

describe('power parts: SPICE', () => {
  it('battery pack is 6 V behind 0.6 ohm, supplying its + net', () => {
    const e = emit('battery-pack-4aaa', { '+': 'vbat', '−': '0' });
    expect(e?.cards).toEqual([
      'V_p1 vbat p1_int DC 6',
      'R_p1_esr p1_int 0 0.6',
    ]);
    expect(e?.supplies).toEqual(['vbat']);
  });

  it('solar panel is a photocurrent source with a diode, scaled by light', () => {
    const full = emit('solar-panel-6v', { '+': 'pv', '−': '0' });
    expect(full?.cards).toEqual([
      'I_p1 0 pv DC 0.1',
      'D_p1 pv 0 PV_CELL',
    ]);
    expect(full?.modelsUsed.has('.model PV_CELL D(Is=1e-12 N=9.15)')).toBe(true);
    expect(full?.supplies).toEqual(['pv']);

    const half = emit('solar-panel-6v', { '+': 'pv', '−': '0' }, { light: '50' });
    expect(half?.cards[0]).toBe('I_p1 0 pv DC 0.05');
  });

  it('fuse is a 50 milliohm conductor', () => {
    const e = emit('fuse-5x20', { '1': 'a', '2': 'b' }, { rating: '1' });
    expect(e?.cards).toEqual(['R_p1 a b 0.05']);
  });

  it('transformer couples two inductors with the turns ratio squared', () => {
    const e = emit(
      'transformer',
      { P1: 'a', P2: '0', S1: 'c', S2: '0' },
      { ratio: '2' },
    );
    expect(e?.cards).toEqual([
      'L_p1_p a 0 0.01',
      'L_p1_s c 0 0.04',
      'K_p1 L_p1_p L_p1_s 0.98',
    ]);
  });

  it('transformer falls back to a 1:1 ratio on a bad property', () => {
    const e = emit('transformer', { P1: 'a', P2: '0', S1: 'c', S2: '0' }, { ratio: 'x' });
    expect(e?.cards[1]).toBe('L_p1_s c 0 0.01');
  });

  it('LDO regulates 5 V with 0.5 V dropout and supplies VOUT', () => {
    const e = emit('ldo-ka78r05', { VIN: 'vin', GND: '0', VOUT: 'vout' });
    expect(e?.cards[0]).toContain('max(0, min(V(vin)-V(0)-0.5, 5))');
    expect(e?.supplies).toEqual(['vout']);
  });

  it('boost takes its setpoint from vout and feeds the input at 85 percent', () => {
    const e = emit('boost-ncp1400', { VIN: 'vin', GND: '0', VOUT: 'vout' }, { vout: '9' });
    expect(e?.cards[0]).toContain('max(9, V(vin)-V(0)-0.3)');
    expect(e?.cards.join('\n')).toContain('/(max(V(vin,0),0.1)*0.85)');
    expect(e?.supplies).toEqual(['vout']);
  });

  it('boost defaults to 5 V when vout is not a number', () => {
    const e = emit('boost-ncp1400', { VIN: 'vin', GND: '0', VOUT: 'vout' }, { vout: 'abc' });
    expect(e?.cards[0]).toContain('max(5,');
  });

  it('buck limits its output to the input less 0.5 V and feeds the input at 90 percent', () => {
    const e = emit(
      'buck-lm2596',
      { 'IN+': 'vin', 'IN-': '0', 'OUT+': 'vout', 'OUT-': '0' },
      { vout: '3.3' },
    );
    expect(e?.cards[0]).toContain('max(0, min(3.3, V(vin,0)-0.5))');
    expect(e?.cards.join('\n')).toContain('*0.9)');
    expect(e?.supplies).toEqual(['vout']);
  });

  it('returns null for a part with a pin left unwired', () => {
    expect(emit('transformer', { P1: 'a', P2: '0', S1: 'c' })).toBeNull();
    expect(emit('buck-lm2596', { 'IN+': 'vin', 'IN-': '0', 'OUT+': 'vout' })).toBeNull();
  });
});
