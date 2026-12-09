// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import metadata from '../../public/components-metadata.json';
import type { ComponentMetadata } from '../types/component-metadata';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import { POWER_PART_GEOMETRY } from '../velxio-elements/power-part-geometry';
import { inferPinContract } from '../components/assistant/assistantWiring';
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
// Every part is 'analog' in the catalog except the motor driver, which sits
// with the L293D under 'electromech'.
const POWER_PART_CATEGORY: Record<string, string> = {
  'motor-driver-tb6612fng': 'electromech',
  'bridge-rectifier-1a': 'analog',
  'diode-schottky-power': 'analog',
  'zener-power-5v1': 'analog',
  'mosfet-p-power': 'analog',
  'current-shunt-10m': 'analog',
  'ic-tp4056': 'analog',
  'ic-mp1584': 'analog',
  'ic-xl6009': 'analog',
  'ic-ir2110': 'analog',
  'ic-l7812': 'analog',
  'ic-ams1117': 'analog',
  'ic-sg3525': 'analog',
  'ic-acs714': 'analog',
};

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
  it('lists every power part in the component metadata with its tag and category', () => {
    for (const id of POWER_IDS) {
      const entry = components.find((c) => c.id === id);
      expect(entry, id).toBeDefined();
      expect(entry).toMatchObject({
        tagName: POWER_PART_TAGS[id],
        category: POWER_PART_CATEGORY[id] ?? 'analog',
      });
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
  // terminals, the transistor's 10-unit legs, about 19 px at this size), so
  // pins get a margin of 24 px beyond the box. The art draws with overflow
  // visible, so the leg tips show and wires land on them.
  it.each(POWER_IDS)('%s has its pins on or near the drawing', (id) => {
    const layout = powerPartLayout(POWER_PART_GEOMETRY[id]);
    expect(Math.max(layout.width, layout.height)).toBeCloseTo(POWER_PART_SIZE_PX, 0);
    expect(layout.pins.length).toBe(Object.keys(POWER_PART_GEOMETRY[id].pins).length);
    for (const pin of layout.pins) {
      expect(pin.x, `${id} ${pin.name} x`).toBeGreaterThanOrEqual(-24);
      expect(pin.x, `${id} ${pin.name} x`).toBeLessThanOrEqual(layout.width + 24);
      expect(pin.y, `${id} ${pin.name} y`).toBeGreaterThanOrEqual(-24);
      expect(pin.y, `${id} ${pin.name} y`).toBeLessThanOrEqual(layout.height + 24);
    }
  });

  it('gives the element the pin names the simulator wires to', () => {
    const expected: Record<string, string[]> = {
      'battery-pack-4aaa': ['+', '−'],
      'battery-12v-sla': ['+', '−'],
      'battery-24v-sla': ['+', '−'],
      'battery-48v-sla': ['+', '−'],
      'solar-panel-6v': ['+', '−'],
      'fuse-5x20': ['1', '2'],
      transformer: ['P1', 'P2', 'S1', 'S2'],
      'ldo-ka78r05': ['VIN', 'VOUT', 'GND'],
      'boost-ncp1400': ['VIN', 'VOUT', 'GND'],
      'buck-lm2596': ['IN+', 'IN-', 'OUT+', 'OUT-'],
      'lipo-charger-mcp73831': ['VIN', 'VBAT', 'GND', 'PROG', 'STAT'],
      'motor-driver-tb6612fng': [
        'AIN1',
        'AIN2',
        'PWMA',
        'STBY',
        'AO1',
        'AO2',
        'BIN1',
        'BIN2',
        'PWMB',
        'BO1',
        'BO2',
        'VCC',
        'VM',
        'GND',
      ],
      'ldo-lm1117': ['VIN', 'VOUT', 'GND'],
      'bjt-bd237': ['B', 'C', 'E'],
      'bjt-bd238': ['B', 'C', 'E'],
      'diode-rectifier-10a': ['K', 'A'],
      'tvs-sma': ['K', 'A'],
      'mosfet-n-power': ['D', 'G', 'S'],
      'dc-link-capacitor': ['-', '+'],
      'current-sensor-acs712': ['IP+', 'IP-', 'VCC', 'VOUT', 'GND'],
      'h-bridge-power': [
        'GND',
        'VLOGIC',
        'OUT2',
        'IN2',
        'VPOWER',
        'EN34',
        'IN3',
        'OUT3',
        'EN12',
        'IN1',
        'OUT1',
        'IN4',
        'OUT4',
      ],
      'bridge-rectifier-1a': ['AC1', 'AC2', '+', '−'],
      'diode-schottky-power': ['A', 'K'],
      'zener-power-5v1': ['A', 'K'],
      'mosfet-p-power': ['D', 'G', 'S'],
      'current-shunt-10m': ['1', '2'],
      'ic-tp4056': ['VIN', 'PROG', 'BAT', 'ST', 'GND'],
      'ic-mp1584': ['VIN+', 'VIN-', 'VOUT+', 'VOUT-'],
      'ic-xl6009': ['VIN', 'VOUT', 'GND'],
      'ic-ir2110': ['HIN', 'LIN', 'SD', 'VCC', 'COM', 'VB', 'VS', 'HO', 'LO'],
      'ic-l7812': ['VIN', 'GND', 'VOUT'],
      'ic-ams1117': ['VIN', 'GND', 'VOUT'],
      'ic-sg3525': [
        'INV',
        'NINV',
        'SYNC',
        'OSC_OUT',
        'CT',
        'RT',
        'DISCH',
        'SOFT_START',
        'COMP',
        'SHUTDOWN',
        'OUT_A',
        'GND',
        'VC',
        'OUT_B',
        'VCC',
        'VREF',
      ],
      'ic-acs714': ['IP+', 'IP-', 'VCC', 'VOUT', 'GND'],
      'igbt-ikp15n60t': ['C', 'G', 'E'],
      'igbt-ikw40n120h3': ['C', 'G', 'E'],
      'scr-bt151-800r': ['A', 'G', 'K'],
      'triac-bta16-600b': ['A2', 'G', 'A1'],
      'mppt-solar-charger': ['PV+', 'PV-', 'BAT+', 'BAT-'],
      'ptc-ruef090': ['1', '2'],
      'mov-v10e275p': ['1', '2'],
      'diode-ultrafast-stth8r06': ['A', 'K'],
      'diode-sic-idh10g65c5': ['A', 'K'],
      'diode-dual-schottky-mbr20100ct': ['A1', 'A2', 'K'],
      'bridge-rectifier-12a': ['AC1', 'AC2', '+', '−'],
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
  it('adds the requested driver, regulator, PWM controller, and current-sensor IC models', () => {
    expect(emit('ic-l7812', { VIN: 'vin', GND: '0', VOUT: 'out' })?.supplies).toEqual(['out']);
    expect(emit('ic-ams1117', { VIN: 'vin', GND: '0', VOUT: 'out' })?.cards[0]).toContain(
      '-1.2, 3.3',
    );
    expect(
      emit('ic-ir2110', {
        VCC: 'vcc',
        COM: '0',
        HIN: 'hin',
        LIN: 'lin',
        SD: 'sd',
        HO: 'ho',
        LO: 'lo',
      })?.drives,
    ).toEqual(['ho', 'lo']);
    expect(emit('ic-sg3525', { VCC: 'vcc', GND: '0', OUT_A: 'a', OUT_B: 'b' })?.drives).toEqual([
      'a',
      'b',
    ]);
    expect(
      emit('ic-acs714', { 'IP+': 'ip+', 'IP-': 'ip-', VCC: 'vcc', VOUT: 'sense', GND: '0' })
        ?.drives,
    ).toEqual(['sense']);
  });

  it('battery pack is 6 V behind 0.6 ohm, supplying its + net', () => {
    const e = emit('battery-pack-4aaa', { '+': 'vbat', '−': '0' });
    expect(e?.cards).toEqual(['V_p1 vbat p1_int DC 6', 'R_p1_esr p1_int 0 0.6']);
    expect(e?.supplies).toEqual(['vbat']);
  });

  it('lead-acid packs are 12, 24 and 48 V behind 0.05, 0.10 and 0.20 ohm, supplying their + net', () => {
    const v12 = emit('battery-12v-sla', { '+': 'vbat', '−': '0' });
    expect(v12?.cards).toEqual(['V_p1 vbat p1_int DC 12', 'R_p1_esr p1_int 0 0.05']);
    expect(v12?.supplies).toEqual(['vbat']);
    const v24 = emit('battery-24v-sla', { '+': 'vbat', '−': '0' });
    expect(v24?.cards).toEqual(['V_p1 vbat p1_int DC 24', 'R_p1_esr p1_int 0 0.1']);
    expect(v24?.supplies).toEqual(['vbat']);
    const v48 = emit('battery-48v-sla', { '+': 'vbat', '−': '0' });
    expect(v48?.cards).toEqual(['V_p1 vbat p1_int DC 48', 'R_p1_esr p1_int 0 0.2']);
    expect(v48?.supplies).toEqual(['vbat']);
  });

  it('solar panel is a photocurrent source with a diode, scaled by light', () => {
    const full = emit('solar-panel-6v', { '+': 'pv', '−': '0' });
    expect(full?.cards).toEqual(['I_p1 0 pv DC 0.1', 'D_p1 pv 0 PV_CELL']);
    expect(full?.modelsUsed.has('.model PV_CELL D(Is=1e-12 N=9.15)')).toBe(true);
    expect(full?.supplies).toEqual(['pv']);

    const half = emit('solar-panel-6v', { '+': 'pv', '−': '0' }, { light: '50' });
    expect(half?.cards[0]).toBe('I_p1 0 pv DC 0.05');
  });

  it('fuse is a 50 milliohm conductor', () => {
    const e = emit('fuse-5x20', { '1': 'a', '2': 'b' }, { rating: '1' });
    expect(e?.cards).toEqual(['R_p1 a b 0.05']);
  });

  it('DC-link capacitor emits capacitance with ESR', () => {
    const e = emit(
      'dc-link-capacitor',
      { '+': 'dc+', '-': 'dc-' },
      { capacitance: '4700u', esr: '20m' },
    );
    expect(e?.cards).toEqual([
      'R_p1_esr dc+ p1_cap_internal 0.02',
      'C_p1 p1_cap_internal dc- 0.0047',
    ]);
  });

  it('ACS712 emits an isolated current path and scaled feedback output', () => {
    const e = emit('current-sensor-acs712', {
      'IP+': 'ip+',
      'IP-': 'ip-',
      VCC: '5v',
      VOUT: 'sense',
      GND: '0',
    });
    expect(e?.cards[0]).toBe('V_p1_path ip+ ip- DC 0');
    expect(e?.cards[1]).toContain('2.5 + 0.185*i(V_p1_path)');
    expect(e?.drives).toEqual(['sense']);
  });

  it('power H-bridge exposes bounded behavioural outputs and drives all four channels', () => {
    const pins = Object.fromEntries([
      ['VPOWER', 'bus'],
      ['GND', '0'],
      ['VLOGIC', '5v'],
      ['EN12', 'en12'],
      ['EN34', 'en34'],
      ['IN1', 'i1'],
      ['IN2', 'i2'],
      ['IN3', 'i3'],
      ['IN4', 'i4'],
      ['OUT1', 'o1'],
      ['OUT2', 'o2'],
      ['OUT3', 'o3'],
      ['OUT4', 'o4'],
    ]);
    const e = emit('h-bridge-power', pins);
    expect(e?.cards).toHaveLength(5);
    expect(e?.cards[0]).toContain('V(bus)');
    expect(e?.drives).toEqual(['o1', 'o2', 'o3', 'o4']);
  });

  it('transformer couples two inductors with the turns ratio squared', () => {
    const e = emit('transformer', { P1: 'a', P2: '0', S1: 'c', S2: '0' }, { ratio: '2' });
    expect(e?.cards).toEqual(['L_p1_p a 0 0.01', 'L_p1_s c 0 0.04', 'K_p1 L_p1_p L_p1_s 0.98']);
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

  it('LM1117 defaults to 3.3 V and takes its setpoint from vout', () => {
    const d = emit('ldo-lm1117', { VIN: 'vin', GND: '0', VOUT: 'vout' });
    expect(d?.cards[0]).toContain('max(0, min(V(vin)-V(0)-1.2, 3.3))');
    const e = emit('ldo-lm1117', { VIN: 'vin', GND: '0', VOUT: 'vout' }, { vout: '5' });
    expect(e?.cards[0]).toContain('min(V(vin)-V(0)-1.2, 5)');
    expect(d?.supplies).toEqual(['vout']);
  });

  it('LiPo charger holds VBAT at 4.2 V less the 0.3 V it needs above the cell', () => {
    const e = emit('lipo-charger-mcp73831', {
      VIN: 'vin',
      GND: '0',
      VBAT: 'vbat',
      PROG: null,
      STAT: null,
    });
    expect(e?.cards[0]).toContain('max(0, min(4.2, V(vin)-V(0)-0.3))');
    expect(e?.supplies).toEqual(['vbat']);
  });

  it('BD237 and BD238 emit a Gummel-Poon card of their own polarity', () => {
    const npn = emit('bjt-bd237', { C: 'c', B: 'b', E: 'e' });
    const pnp = emit('bjt-bd238', { C: 'c', B: 'b', E: 'e' });
    expect([...npn!.modelsUsed].join('\n')).toMatch(/\.model QBD237 NPN\(/);
    expect([...pnp!.modelsUsed].join('\n')).toMatch(/\.model QBD238 PNP\(/);
  });

  it('TB6612 short-brakes on PWM low: the low side sinks while the other input is low', () => {
    const e = emit('motor-driver-tb6612fng', {
      AIN1: 'a1',
      AIN2: 'a2',
      PWMA: 'pwm',
      STBY: 'stby',
      AO1: 'o1',
      AO2: 'o2',
      VCC: 'vcc',
      VM: 'vm',
      GND: '0',
    });
    const snk = e!.cards.find((c) => c.startsWith('B_p1_a1_snk'));
    expect(snk).toBeDefined();
    expect(snk).toContain('min(1,');
    expect(snk).toContain('(1 - ');
  });

  it('returns null for a part with a pin left unwired', () => {
    expect(emit('transformer', { P1: 'a', P2: '0', S1: 'c' })).toBeNull();
    expect(emit('buck-lm2596', { 'IN+': 'vin', 'IN-': '0', 'OUT+': 'vout' })).toBeNull();
  });

  it('maps the KiCad-aligned bridge, protection, PMOS, and current shunt parts', () => {
    const bridge = emit('bridge-rectifier-1a', { AC1: 'a1', AC2: 'a2', '+': 'p', '−': 'n' });
    expect(bridge?.cards).toHaveLength(4);
    expect([...bridge!.modelsUsed].join('\n')).toContain('DBRIDGE');
    const schottky = emit('diode-schottky-power', { A: 'a', K: 'k' });
    expect(schottky?.cards).toEqual(['D_p1 a k DSCHOTTKYPOWER']);
    const zener = emit('zener-power-5v1', { A: 'a', K: 'k' }, { voltage: 12 });
    expect([...zener!.modelsUsed].join('\n')).toContain('Bv=11.9');
    const pmos = emit('mosfet-p-power', { D: 'd', G: 'g', S: 's' });
    expect(pmos?.cards[1]).toContain('MPPOWER');
    const shunt = emit('current-shunt-10m', { '1': 'a', '2': 'b' });
    expect(shunt?.cards).toEqual(['R_p1 a b 0.01']);
  });

  it('maps the TP4056, MP1584, and XL6009 power ICs as bounded rail models', () => {
    const charger = emit('ic-tp4056', { VIN: 'vin', GND: '0', BAT: 'bat', PROG: null, ST: null });
    expect(charger?.cards[0]).toContain('min(4.2, V(vin)-V(0)-0.2)');
    expect(charger?.supplies).toEqual(['bat']);
    const buck = emit(
      'ic-mp1584',
      { 'VIN+': 'vin', 'VIN-': '0', 'VOUT+': 'out', 'VOUT-': '0' },
      { vout: 3.3 },
    );
    expect(buck?.cards[0]).toContain('min(3.3, V(vin,0)-0.4)');
    expect(buck?.supplies).toEqual(['out']);
    const boost = emit('ic-xl6009', { VIN: 'vin', GND: '0', VOUT: 'out' }, { vout: 12 });
    expect(boost?.cards[0]).toContain('max(12, V(vin)-V(0)+0.8)');
    expect(boost?.supplies).toEqual(['out']);
  });

  it('maps new switches, solar charging, protection, and rectifier parts', () => {
    const igbt = emit('igbt-ikp15n60t', { C: 'c', G: 'g', E: 'e' });
    expect(igbt?.cards[0]).toBe('S_p1 c e g e IGBT_SW_p1');
    expect(igbt?.cards[1]).toBe('D_p1_freewheel e c IGBT_D_p1');
    expect(emit('igbt-ikw40n120h3', { C: 'c', G: 'g', E: 'e' })?.modelsUsed.size).toBe(2);
    const scr = emit('scr-bt151-800r', { A: 'a', G: 'g', K: 'k' });
    expect(scr?.cards).toHaveLength(2);
    const triac = emit('triac-bta16-600b', { A1: 'a1', A2: 'a2', G: 'g' });
    expect(triac?.cards[0]).toContain('a2 a1 g a1');
    const mppt = emit('mppt-solar-charger', {
      'PV+': 'pv+',
      'PV-': 'pv-',
      'BAT+': 'bat+',
      'BAT-': 'bat-',
    });
    expect(mppt?.cards[0]).toContain('max(0, min(2,');
    expect(emit('ptc-ruef090', { '1': 'a', '2': 'b' })?.cards[0]).toContain('0.15');
    expect(emit('mov-v10e275p', { '1': 'a', '2': 'b' })?.cards[0]).toContain('430');
    expect(emit('diode-ultrafast-stth8r06', { A: 'a', K: 'k' })?.modelsUsed.size).toBe(1);
    expect([...emit('diode-sic-idh10g65c5', { A: 'a', K: 'k' })!.modelsUsed].join()).toContain(
      'Bv=650',
    );
    expect(
      emit('diode-dual-schottky-mbr20100ct', { A1: 'a1', A2: 'a2', K: 'k' })?.cards,
    ).toHaveLength(2);
    expect(
      emit('bridge-rectifier-12a', { AC1: 'a1', AC2: 'a2', '+': 'p', '−': 'n' })?.cards,
    ).toHaveLength(4);
  });

  it('maps the rectifier, TVS, and power MOSFET with their expected models', () => {
    const rect = emit('diode-rectifier-10a', { A: 'a', K: 'k' });
    expect(rect?.cards).toEqual(['D_p1 a k DRECT10A']);
    expect([...rect!.modelsUsed].join('\n')).toContain('Bv=1000');

    const tvs = emit('tvs-sma', { A: 'a', K: 'k' }, { standoff: '24' });
    expect(tvs?.cards).toEqual(['D_p1 a k DTVS_p1']);
    expect([...tvs!.modelsUsed].join('\n')).toContain('Bv=27.6');

    const mosfet = emit('mosfet-n-power', { D: 'd', G: 'g', S: 's' });
    expect(mosfet?.cards).toEqual(['V_p1_d d p1_di DC 0', 'M_p1 p1_di g s MNPOWER']);
    expect([...mosfet!.modelsUsed].join('\n')).toContain('Vto=2.5');
  });
});

describe('power parts: assistant contracts', () => {
  it('exposes required electrical pins to wiring audit inference', () => {
    expect(inferPinContract('bridge-rectifier-1a', ['AC1', 'AC2', '+', '−']).requiredPins).toEqual([
      'AC1',
      'AC2',
      '+',
      '−',
    ]);
    expect(inferPinContract('mosfet-p-power', ['D', 'G', 'S']).requiredPins).toEqual([
      'D',
      'G',
      'S',
    ]);
    expect(inferPinContract('current-shunt-10m', ['1', '2']).requiredPins).toEqual(['1', '2']);
  });
});
