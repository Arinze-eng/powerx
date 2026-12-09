import { afterAll, describe, expect, it } from 'vitest';
import {
  emitIna180a1,
  emitLm317,
  emitLm4040_2v5,
  emitTl431,
  kicadReferenceMappers,
} from '../simulation/spice/kicadReferenceModels';
import type { Mapper, SpiceEmission } from '../simulation/spice/componentToSpice';
import { __disposeTestSolver, runNetlist } from './helpers/testSolver';

const parts = [
  ['ic-tl431', emitTl431, ['K', 'A', 'REF']],
  ['ic-lm4040-2v5', emitLm4040_2v5, ['K', 'A']],
  ['ic-ina180a1', emitIna180a1, ['IN+', 'IN-', 'VS', 'OUT', 'GND']],
  ['ic-lm317', emitLm317, ['IN', 'OUT', 'ADJ']],
] as const;

function emit(mapper: Mapper, metadataId: string, pins: Record<string, string>, id = 'u-1') {
  // Use an intentionally unrelated board rail; none of these parts may use it.
  return mapper({ id, metadataId, properties: {} }, (pin) => pins[pin] ?? null, { vcc: 12 });
}

function solve(emission: SpiceEmission | null, external: string[]) {
  if (!emission) throw new Error('Expected SPICE model cards');
  expect(emission.modelsUsed.size).toBe(0);
  return runNetlist(
    ['* KiCad reference model', ...external, ...emission.cards, '.op', '.end', ''].join('\n'),
  );
}

afterAll(__disposeTestSolver);

describe('KiCad reference mapper contracts', () => {
  it('publishes exactly the intended mapper keys and named implementations', () => {
    expect(Object.keys(kicadReferenceMappers).sort()).toEqual(parts.map(([id]) => id).sort());
    for (const [id, mapper] of parts) expect(kicadReferenceMappers[id]).toBe(mapper);
  });

  it.each(parts.map(([id, mapper, pins]) => ({ id, mapper, pins })))(
    '$id requires each exact pin',
    ({ id, mapper, pins }) => {
      const seen: string[] = [];
      const connected = Object.fromEntries(pins.map((pin, i) => [pin, `n${i}`]));
      mapper(
        { id: 'u', metadataId: id, properties: {} },
        (pin) => {
          seen.push(pin);
          return connected[pin] ?? null;
        },
        { vcc: 12 },
      );
      expect(seen.sort()).toEqual([...pins].sort());
      for (const pin of pins) {
        const incomplete = { ...connected };
        delete incomplete[pin];
        expect(emit(mapper, id, incomplete)).toBeNull();
      }
    },
  );

  it('keeps deterministic, collision-free instance cards in the same deck', async () => {
    const pins = { K: 'k', A: '0' };
    const a = emit(emitLm4040_2v5, 'ic-lm4040-2v5', pins, 'U-1')!;
    const b = emit(emitLm4040_2v5, 'ic-lm4040-2v5', pins, 'u-1')!;
    const c = emit(emitLm4040_2v5, 'ic-lm4040-2v5', pins, 'u_1')!;
    expect(emit(emitLm4040_2v5, 'ic-lm4040-2v5', pins, 'U-1')).toEqual(a);
    const cards = [...a.cards, ...b.cards, ...c.cards];
    const names = cards.map((card) => card.split(' ')[0]!.toLowerCase());
    expect(new Set(names).size).toBe(cards.length);
    const result = await solve({ cards, modelsUsed: new Set() }, [
      'Vfeed feed 0 5',
      'Rfeed feed k 1k',
    ]);
    expect(result.dcValue('v(k)')).toBeCloseTo(2.5, 2);
  });
});

describe('KiCad reference models in ngspice', () => {
  it('TL431 regulates a feedback divider above a lifted anode and turns off below threshold', async () => {
    const regulated = await solve(emit(emitTl431, 'ic-tl431', { K: 'k', A: 'a', REF: 'ref' }), [
      'Va a 0 1',
      'Vfeed feed a 9',
      'Rfeed feed k 1k',
      'Rtop k ref 10k',
      'Rbottom ref a 10k',
    ]);
    expect(regulated.dcValue('v(ref)') - regulated.dcValue('v(a)')).toBeCloseTo(2.495, 2);
    expect(regulated.dcValue('v(k)') - regulated.dcValue('v(a)')).toBeCloseTo(5.01, 1);
    expect(-regulated.dcValue('i(vfeed)')).toBeGreaterThan(0.003);

    // REF has a named net but no external connection; this must not leave a
    // singular matrix, nor treat REF as wired to the cathode.
    const off = await solve(emit(emitTl431, 'ic-tl431', { K: 'k', A: 'a', REF: 'ref' }), [
      'Va a 0 1',
      'Vfeed feed a 9',
      'Rfeed feed k 1k',
    ]);
    expect(off.dcValue('v(k)')).toBeCloseTo(10, 4);
    expect(off.dcValue('v(ref)')).toBeCloseTo(1, 5);
    expect(Math.abs(off.dcValue('i(vfeed)'))).toBeLessThan(1e-7);
  });

  it('LM4040 clamps only with cathode bias to spare; a heavy load pulls it out of regulation', async () => {
    const device = emit(emitLm4040_2v5, 'ic-lm4040-2v5', { K: 'k', A: 'a' });
    const feed = ['Va a 0 1', 'Vfeed feed a 5', 'Rfeed feed k 1k'];
    const biased = await solve(device, [...feed, 'Rload k a 10k']);
    expect(biased.dcValue('v(k)')).toBeCloseTo(3.502, 3);
    expect(-biased.dcValue('i(vfeed)')).toBeGreaterThan(0.002);
    const starved = await solve(device, [...feed, 'Rload k a 470']);
    expect(starved.dcValue('v(k)')).toBeCloseTo(1 + (5 * 470) / 1470, 4);
  });

  const ina = (supply: number, delta: number, load: number) =>
    solve(
      emit(emitIna180a1, 'ic-ina180a1', {
        'IN+': 'p',
        'IN-': 'm',
        VS: 'vs',
        OUT: 'out',
        GND: 'ret',
      }),
      [
        'Vreturn ret 0 1',
        `Vs vs ret ${supply}`,
        'Vcm m ret 12',
        `Vdiff p m ${delta}`,
        `Rload out ret ${load}`,
      ],
    );

  it('INA180A1 amplifies the differential input by 20 into a load powered by its own VS', async () => {
    const light = await ina(5, 0.05, 10_000);
    const loaded = await ina(5, 0.05, 100);
    expect(light.dcValue('v(out)') - 1).toBeCloseTo(1, 2);
    expect(loaded.dcValue('v(out)') - 1).toBeCloseTo(100 / 110, 3);
    expect(-loaded.dcValue('i(vs)')).toBeCloseTo(1 / 110 + 0.00026, 6);
  });

  it('INA180A1 clips to the actual rails, and does not drive with a dead or floating supply return', async () => {
    const high = await ina(3.3, 0.3, 10_000);
    const low = await ina(3.3, -0.05, 10_000);
    const off = await ina(0, 0.1, 100);
    expect(high.dcValue('v(out)') - 1).toBeCloseTo(3.2, 2);
    expect(low.dcValue('v(out)') - 1).toBeCloseTo(0.02, 3);
    expect(off.dcValue('v(out)') - 1).toBeCloseTo(0, 6);

    const floating = await solve(
      emit(emitIna180a1, 'ic-ina180a1', {
        'IN+': 'p',
        'IN-': 'm',
        VS: 'vs',
        OUT: 'out',
        GND: 'n7',
      }),
      ['Vs vs 0 5', 'Vm m 0 1', 'Vdiff p m 0.1', 'Rload out 0 100'],
    );
    expect(floating.dcValue('v(n7)')).toBeGreaterThan(3);
    expect(Math.abs(floating.dcValue('v(out)'))).toBeLessThan(1e-5);
    expect(Math.abs(floating.dcValue('i(vs)'))).toBeLessThan(1e-6);
  });

  it('INA180A1 limits output current when OUT is shorted to ground', async () => {
    const shorted = await solve(
      emit(emitIna180a1, 'ic-ina180a1', {
        'IN+': 'p',
        'IN-': '0',
        VS: 'vs',
        OUT: '0',
        GND: '0',
      }),
      ['Vs vs 0 5', 'Vp p 0 0.05'],
    );
    expect(-shorted.dcValue('i(vs)')).toBeCloseTo(0.02026, 6);
  });

  const lm317 = (supply: number, load: number) =>
    solve(emit(emitLm317, 'ic-lm317', { IN: 'vin', OUT: 'out', ADJ: 'adj' }), [
      `Vin vin 0 ${supply}`,
      'Rtop out adj 240',
      'Rbottom adj 0 720',
      `Rload out 0 ${load}`,
    ]);

  it('LM317 regulates against ADJ and draws the divider plus load current from IN', async () => {
    const result = await lm317(9, 100);
    const out = result.dcValue('v(out)');
    expect(out).toBeCloseTo(5.014, 3);
    expect(out - result.dcValue('v(adj)')).toBeCloseTo(1.244, 3);
    expect(-result.dcValue('i(vin)')).toBeCloseTo(out / 100 + result.dcValue('v(adj)') / 720, 6);
  });

  it('LM317 drops out on a low supply, limits current, and cannot feed the load at zero input', async () => {
    const dropout = await lm317(4, 100);
    const limited = await lm317(9, 1);
    const off = await lm317(0, 100);
    expect(dropout.dcValue('v(out)')).toBeCloseTo(1.997, 2);
    expect(limited.dcValue('v(out)')).toBeCloseTo(1.498, 2);
    expect(-limited.dcValue('i(vin)')).toBeCloseTo(1.50005, 5);
    expect(off.dcValue('v(out)')).toBeCloseTo(0, 6);
    expect(off.dcValue('i(vin)')).toBeCloseTo(0, 6);
  });

  it('LM317 with a dangling ADJ net has no feedback regulation or unbounded ADJ voltage', async () => {
    const result = await solve(emit(emitLm317, 'ic-lm317', { IN: 'vin', OUT: 'out', ADJ: 'adj' }), [
      'Vin vin 0 9',
      'Rload out 0 100',
    ]);
    expect(result.dcValue('v(out)')).toBeCloseTo(7 / 1.0015, 3);
    expect(result.dcValue('v(adj)')).toBeCloseTo(9, 3);
  });
});
