import type { Mapper } from './componentToSpice';

// External nodes come from NetLookup (e.g. n1, vcc_rail, 0), never pin labels.
// Escape everything outside lowercase ASCII/digits, including underscores, so
// distinct ids are still distinct in ngspice's case-insensitive namespace.
function instancePrefix(id: string): string {
  return `pxs_${id.replace(/[^a-z0-9]/g, (c) => `_${c.charCodeAt(0).toString(16)}_`)}`;
}

function volts(high: string, low: string): string {
  if (high === low) return '0';
  if (low === '0') return `V(${high})`;
  if (high === '0') return `(-V(${low}))`;
  return `V(${high},${low})`;
}

// KiCad Power_Management:TPS22919DCK has IN (1), GND (2), ON (3), NC (4),
// QOD (5), OUT (6). PowerX renames IN/OUT to VIN/VOUT, omits NC, and
// abstracts QOD as permanently strapped to VOUT, as in the TI EVM default.
// A finite pass resistance means that the load is drawn from VIN, not from
// an ideal dependent rail. The 0.675 V enable threshold is the midpoint of
// TI's guaranteed low/high boundaries (0.35/1 V); below 1.6 V VIN we leave
// the pass switch off (a model boundary, not a specified UVLO threshold).
// The Smart ON pull-down is approximated by a fixed 530 kΩ resistor. RON
// and the active discharge resistor use TI typical values (SLVSEN5B).
// For normal loads only: no controlled turn-on slew, short-circuit or thermal
// protection, body diode/reverse-current behavior, or supply current model.
const tps22919: Mapper = (comp, net) => {
  const vin = net('VIN');
  const out = net('VOUT');
  const gnd = net('GND');
  const on = net('ON');
  if (vin === null || out === null || gnd === null) return null;
  const p = instancePrefix(comp.id);
  const ctrl = `${p}_enable`;
  const cards = [
    `B_${ctrl} ${ctrl} 0 V = u(${volts(vin, gnd)}-1.6)*u(${on === null ? '0' : volts(on, gnd)}-0.675)`,
  ];
  const modelsUsed = new Set<string>();
  if (on !== null && on !== gnd) cards.push(`R_${p}_on_pull ${on} ${gnd} 530k`);
  if (vin !== out) {
    cards.push(`S_${p}_pass ${vin} ${out} ${ctrl} 0 PX_TPS22919_PASS`);
    modelsUsed.add('.model PX_TPS22919_PASS SW(Vt=0.5 Ron=0.09 Roff=1G)');
  }
  if (out !== gnd) {
    cards.push(`S_${p}_qod ${out} ${gnd} ${ctrl} 0 PX_TPS22919_QOD`);
    modelsUsed.add('.model PX_TPS22919_QOD SW(Vt=0.5 Ron=1G Roff=24)');
  }
  return { cards, modelsUsed, ...(out !== vin && out !== gnd ? { supplies: [out] } : {}) };
};

// KiCad Power_Supervisor:MCP100-300D inherits MCP100-270D: active-low ~{RST}
// (1) is PowerX RESET; VDD (2), VSS (3) are unchanged. From Microchip DS11187:
// typical falling trip 2.925 V, 50 mV hysteresis, and 350 ms release delay.
// The RC timer is clamped low in brownout and charges from a 1 V reference;
// 505 kΩ * 1 µF * ln(2) is about 350 ms to the half-volt release point.
// Its DC operating point is the steady state, so use a low-to-high VDD ramp
// in .tran to see power-on delay. Hysteresis/timer history is local to a run;
// no state transfer between independent solves. Fixed nominal thresholds,
// timing and output impedance; no glitch filtering model, temperature or
// quiescent current. RESET is not specified below 1 V VDD; this model lets
// it go high impedance there rather than promise a valid logic low.
const mcp100300: Mapper = (comp, net) => {
  const vdd = net('VDD');
  const vss = net('VSS');
  const reset = net('RESET');
  if (vdd === null || vss === null || reset === null || vdd === vss) return null;
  const p = instancePrefix(comp.id);
  const ref = `${p}_ref`;
  const timer = `${p}_timer`;
  const release = `${p}_release`;
  const assert = `${p}_assert`;
  const supply = volts(vdd, vss);
  const cards = [
    `V_${ref} ${ref} 0 DC 1`,
    `R_${p}_charge ${ref} ${timer} 505k`,
    `C_${timer} ${timer} 0 1u`,
    `S_${p}_brownout ${timer} 0 ${vdd} ${vss} PX_MCP100_BROWNOUT`,
    `B_${release} ${release} 0 V = u(${supply}-1)*u(V(${timer})-0.5)`,
    `B_${assert} ${assert} 0 V = u(${supply}-1)*(1-V(${release}))`,
  ];
  const modelsUsed = new Set(['.model PX_MCP100_BROWNOUT SW(Vt=2.95 Vh=0.025 Ron=1G Roff=10)']);
  if (reset !== vdd) cards.push(`S_${p}_high ${reset} ${vdd} ${release} 0 PX_MCP100_OUTPUT`);
  if (reset !== vss) cards.push(`S_${p}_low ${reset} ${vss} ${assert} 0 PX_MCP100_OUTPUT`);
  modelsUsed.add('.model PX_MCP100_OUTPUT SW(Vt=0.5 Ron=100 Roff=1G)');
  return { cards, modelsUsed, ...(reset !== vdd && reset !== vss ? { drives: [reset] } : {}) };
};

// KiCad Regulator_SwitchedCapacitor:ICL7660 inherits MAX1044, but physical
// pin 1 is NC on the ICL7660 (BOOST is MAX1044 only), so it has no effect.
// LV tied low enables low-voltage mode (1.5–3.5 V); leave LV open otherwise. Only the internal clock mode is supported: OSC
// must be unwired (no timing capacitor or external clock). Based on the
// Analog Devices MAX1044/ICL7660 datasheet: 10 kHz typical oscillator at 5 V,
// half that at the pump. Frequency and switch resistance are fixed.
//
// Inverter topology requires a flying capacitor on CAP+/CAP- and a reservoir
// capacitor on GND/VOUT, both supplied by the circuit. The switches alternately
// charge the flying capacitor from V+ and put its positive end at GND while
// its negative end shares charge with VOUT. No ideal negative source: without
// the flying capacitor there is no sustained negative output, and with it the
// input supplies the load current. Use .tran (e.g. 1 µs step, tens of ms stop);
// .op/.ac do not represent switching operation; componentToSpice.ts registers
// the pump clock for automatic transients. Small edge/dead times and finite off resistance
// help convergence; no parasitic diodes, startup/latch-up or quiescent model.
const icl7660: Mapper = (comp, net) => {
  const vp = net('V+');
  const out = net('VOUT');
  const gnd = net('GND');
  const cp = net('CAP+');
  const cm = net('CAP-');
  const lv = net('LV');
  if (vp === null || out === null || gnd === null || cp === null || cm === null) return null;
  if (net('OSC') !== null || vp === gnd || out === gnd || out === vp) return null;
  const p = instancePrefix(comp.id);
  const clocks = [`${p}_chargeclk`, `${p}_pumpclk`];
  const charge = `${p}_charge`;
  const pump = `${p}_pump`;
  const supply = volts(vp, gnd);
  const lowMode = lv === null ? '0' : `u(0.3-abs(${volts(lv, gnd)}))`;
  const enabled = `u(${supply}-(3.5-2*${lowMode}))*u(10-${supply})`;
  const cards = [
    `V_${clocks[0]} ${clocks[0]} 0 PULSE(0 1 1u 100n 100n 98u 200u)`,
    `V_${clocks[1]} ${clocks[1]} 0 PULSE(0 1 101u 100n 100n 98u 200u)`,
    `B_${charge} ${charge} 0 V = V(${clocks[0]})*${enabled}`,
    `B_${pump} ${pump} 0 V = V(${clocks[1]})*${enabled}`,
  ];
  if (lv !== null && lv !== vp && lv !== gnd) cards.push(`R_${p}_lv ${lv} ${vp} 1Meg`);
  const contacts = [
    ['charge_p', vp, cp, charge],
    ['charge_m', cm, gnd, charge],
    ['pump_p', cp, gnd, pump],
    ['pump_m', cm, out, pump],
  ] as const;
  for (const [name, a, b, control] of contacts) {
    if (a !== b) cards.push(`S_${p}_${name} ${a} ${b} ${control} 0 PX_ICL7660_SW`);
  }
  return {
    cards,
    modelsUsed: new Set(['.model PX_ICL7660_SW SW(Vt=0.5 Ron=12 Roff=1G)']),
    supplies: [out],
  };
};

/** Standalone mapper table; importing this module does not register anything.
 * A host can pass its entries to registerSpiceMapper when ready to wire them in. */
export const KICAD_SUPPLY_MODELS = {
  'ic-tps22919': tps22919,
  'ic-mcp100-300': mcp100300,
  'ic-icl7660': icl7660,
} as const satisfies Readonly<Record<string, Mapper>>;
