/**
 * Educational, nominal DC models for four KiCad-aligned PowerX parts. These
 * memoryless B sources also follow voltages in transient solves, but do not
 * predict bandwidth, stability, noise, tolerances, temperature, or damage.
 * Pin keys below are the PowerX catalog keys, not footprint pin numbers.
 */
import type { Mapper } from './componentToSpice';

// ngspice element names are case-insensitive. Encode every UTF-16 code unit
// so even IDs differing only in case, or by '-' vs '_', cannot collide.
function instanceName(part: string, id: string): string {
  let hex = '';
  for (let i = 0; i < id.length; i++) hex += id.charCodeAt(i).toString(16).padStart(4, '0');
  return `pxref_${part}_${hex}`;
}

function voltage(positive: string, negative: string): string {
  if (positive === negative) return '0';
  if (negative === '0') return `V(${positive})`;
  if (positive === '0') return `(-V(${negative}))`;
  return `V(${positive},${negative})`;
}

function resistance(cards: string[], name: string, a: string, b: string, ohms: string): void {
  if (a !== b) cards.push(`R_${name} ${a} ${b} ${ohms}`);
}

function current(cards: string[], name: string, from: string, to: string, amps: string): void {
  if (from !== to) cards.push(`B_${name} ${from} ${to} I = ${amps}`);
}

/** TL431: a 2.495 V REF-to-A servo which can only sink K-to-A current.
 * Cathode compliance and the 100 mA ceiling prevent an ideal clamp with an
 * inadequate/excessive feed. REF has about 2 µA bias near regulation; the
 * linear knee is nominal, not a specification of minimum operating current.
 */
export const emitTl431: Mapper = (comp, net) => {
  const k = net('K');
  const a = net('A');
  const ref = net('REF');
  if (!k || !a || !ref || k === a) return null;
  const name = instanceName('tl431', comp.id);
  const cards: string[] = [];
  resistance(cards, `${name}_leak`, k, a, '1G');
  resistance(cards, `${name}_ref`, ref, a, '1.25Meg');
  const vka = voltage(k, a);
  const vref = voltage(ref, a);
  current(
    cards,
    `${name}_shunt`,
    k,
    a,
    `max(0, min(0.1, min(2*(${vref}-2.495), 0.1*(${vka}-1.5))))`,
  );
  return { cards, modelsUsed: new Set() };
};

/** LM4040-2.5: reverse shunt with a 2.5 V knee, 1 Ω on-slope and a 15 mA
 * ceiling. It needs external bias and cannot source a load. Like the TL431
 * approximation, this is not a forward diode or a reverse-fault model.
 */
export const emitLm4040_2v5: Mapper = (comp, net) => {
  const k = net('K');
  const a = net('A');
  if (!k || !a || k === a) return null;
  const name = instanceName('lm4040', comp.id);
  const cards: string[] = [];
  resistance(cards, `${name}_leak`, k, a, '1G');
  current(cards, `${name}_shunt`, k, a, `max(0, min(0.015, ${voltage(k, a)}-2.5))`);
  return { cards, modelsUsed: new Set() };
};

/** INA180A1: unidirectional 20 V/V, referred to the actual GND pin, with
 * finite output resistance/current, rail headroom and quiescent draw. The
 * drive comes from VS or returns to GND; no hidden power/reference is used.
 * The soft 2.5–2.7 V enable is a numerical approximation, not device UVLO.
 * Input common-mode limits, offset, and dynamic response aren't modeled.
 */
export const emitIna180a1: Mapper = (comp, net) => {
  const plus = net('IN+');
  const minus = net('IN-');
  const vs = net('VS');
  const out = net('OUT');
  const gnd = net('GND');
  if (!plus || !minus || !vs || !out || !gnd) return null;
  const name = instanceName('ina180', comp.id);
  const cards: string[] = [];
  resistance(cards, `${name}_vs`, vs, gnd, '100Meg');
  resistance(cards, `${name}_out`, out, gnd, '100Meg');
  resistance(cards, `${name}_plus`, plus, gnd, '1G');
  resistance(cards, `${name}_minus`, minus, gnd, '1G');
  const supply = voltage(vs, gnd);
  const enable = `max(0, min(1, (${supply}-2.5)/0.2))`;
  const target = `max(0.02, min(${supply}-0.1, 20*${voltage(plus, minus)}))`;
  const output = voltage(out, gnd);
  current(cards, `${name}_iq`, vs, gnd, `0.00026*max(0, min(1, ${supply}/2.7))`);
  current(
    cards,
    `${name}_source`,
    vs,
    out,
    `${enable}*max(0, min(0.02, (${target}-${output})/10))`,
  );
  current(cards, `${name}_sink`, out, gnd, `${enable}*max(0, min(0.02, (${output}-${target})/10))`);
  const drives = out !== vs && out !== gnd && vs !== gnd ? [out] : [];
  return cards.length ? { cards, modelsUsed: new Set(), drives } : null;
};

/** LM317: approximately 1.25 V OUT-to-ADJ with load-dependent droop, about
 * 2 V plus a series term of dropout, 50 µA ADJ bias, and a 1.5 A ceiling.
 * Program it with the usual OUT–ADJ–return divider and a minimum load.
 * Minimum-load failure, foldback, reverse conduction and thermal limits are
 * not modeled. The pass element only sources current from IN; it does not
 * use node 0 as a hidden load return or discharge an externally raised OUT.
 */
export const emitLm317: Mapper = (comp, net) => {
  const input = net('IN');
  const out = net('OUT');
  const adj = net('ADJ');
  if (!input || !out || !adj || input === out) return null;
  const name = instanceName('lm317', comp.id);
  const cards: string[] = [];
  resistance(cards, `${name}_off`, input, out, '1G');
  resistance(cards, `${name}_adj`, out, adj, '1G');
  const headroom = voltage(input, out);
  const feedback = voltage(out, adj);
  current(
    cards,
    `${name}_pass`,
    input,
    out,
    `max(0, min(1.5, min((1.25-${feedback})/0.1, (${headroom}-2)/0.15)))`,
  );
  // Draw the bias from IN and taper it as ADJ approaches IN, so a dangling
  // ADJ node can't be driven arbitrarily high by a constant current source.
  current(cards, `${name}_bias`, input, adj, `0.00005*max(0, min(1, ${voltage(input, adj)}))`);
  return { cards, modelsUsed: new Set(), supplies: [out] };
};

/** Mapper-table entries for direct integration in componentToSpice. A missing
 * required pin returns null; a connected but floating net stays its own net.
 * The builder provides one weak reference for wholly isolated DC groups.
 */
export const kicadReferenceMappers = {
  'ic-tl431': emitTl431,
  'ic-lm4040-2v5': emitLm4040_2v5,
  'ic-ina180a1': emitIna180a1,
  'ic-lm317': emitLm317,
} as const satisfies Readonly<Record<string, Mapper>>;
