import { describe, expect, it } from 'vitest';
import { KICAD_SUPPLY_MODELS } from '../simulation/spice/kicadSupplyModels';
import { runNetlist, type SpiceTestResult } from './helpers/testSolver';

type Part = keyof typeof KICAD_SUPPLY_MODELS;

function emit(part: Part, pins: Record<string, string>, id = 'u-1') {
  return KICAD_SUPPLY_MODELS[part](
    { id, metadataId: part, properties: {} },
    (pin) => pins[pin] ?? null,
    {
      vcc: 5,
    },
  );
}

function solve(part: Part, pins: Record<string, string>, circuit: string[], analysis = '.op') {
  const model = emit(part, pins);
  if (!model) throw new Error(`No SPICE emission for ${part}`);
  return runNetlist(
    [
      `* ${part} solver regression`,
      ...circuit,
      ...model.cards,
      ...model.modelsUsed,
      analysis,
      '.end',
    ].join('\n'),
  );
}

function at(result: SpiceTestResult, vector: string, seconds: number): number {
  const index = (result.vec('time') as number[]).findIndex((t) => t >= seconds);
  if (index < 0) throw new Error(`Transient did not reach ${seconds} s`);
  return result.vec(vector)[index] as number;
}

describe('KiCad supply mappers (bundled ngspice)', () => {
  it('TPS22919 draws the load through VIN, with a finite pass drop and GND-relative ON', async () => {
    const model = await solve(
      'ic-tps22919',
      { VIN: 'vin', VOUT: 'out', GND: 'local_gnd', ON: 'enable' },
      [
        'V_ref local_gnd 0 1.2',
        'V_in vin local_gnd 5',
        'V_on enable local_gnd 1',
        'R_load out local_gnd 10',
      ],
    );
    expect(model.dcValue('v(out)')).toBeCloseTo(1.2 + (5 * 10) / 10.09, 3);
    expect(-model.dcValue('i(v_in)')).toBeCloseTo(5 / 10.09, 4);
  });

  it('TPS22919 isolates VIN and discharges VOUT via the abstracted QOD strap', async () => {
    const r = await solve(
      'ic-tps22919',
      { VIN: 'vin', VOUT: 'out', GND: '0', ON: 'enable' },
      ['V_in vin 0 5', 'V_on enable 0 PWL(0 3.3 1m 3.3 1.001m 0)', 'C_load out 0 10u'],
      '.tran 1u 4m',
    );
    expect(at(r, 'v(out)', 0.5e-3)).toBeCloseTo(5, 3);
    // A 24 Ω discharge path should drop 5 V to ~1.84 V in 240 µs.
    expect(at(r, 'v(out)', 1.241e-3)).toBeCloseTo(5 / Math.E, 1);
    expect(Math.abs(at(r, 'i(v_in)', 2e-3))).toBeLessThan(1e-7);
    expect(at(r, 'v(out)', 3e-3)).toBeLessThan(0.01);
  });

  it('TPS22919 defaults an unwired ON to off without assuming any board rails', async () => {
    const r = await solve('ic-tps22919', { VIN: 'vin', VOUT: 'out', GND: '0' }, ['V_in vin 0 5']);
    expect(r.dcValue('v(out)')).toBeCloseTo(0, 6);
    expect(emit('ic-tps22919', { VIN: 'vin', VOUT: 'out', ON: '0' })).toBeNull();
  });

  it('MCP100-300 really sources and sinks RESET relative to VDD and VSS', async () => {
    const pins = { VDD: 'vdd', VSS: 'vss', RESET: 'reset_n' };
    const ref = 'V_ref vss 0 1';
    const above = await solve('ic-mcp100-300', pins, [
      ref,
      'V_in vdd vss 3.05',
      'R_load reset_n vss 10k',
    ]);
    expect(above.dcValue('v(reset_n)')).toBeCloseTo(1 + (3.05 * 10_000) / 10_100, 3);
    expect(-above.dcValue('i(v_in)')).toBeCloseTo(3.05 / 10_100, 6);
    const below = await solve('ic-mcp100-300', pins, [
      ref,
      'V_in vdd vss 2.90',
      'R_pull vdd reset_n 10k',
    ]);
    expect(below.dcValue('v(reset_n)')).toBeCloseTo(1 + (2.9 * 100) / 10_100, 3);
  });

  it('MCP100-300 holds RESET low until ~350 ms of good supply, and restarts after brownout', async () => {
    const r = await solve(
      'ic-mcp100-300',
      { VDD: 'vdd', VSS: '0', RESET: 'reset_n' },
      [
        'V_in vdd 0 PWL(0 0 10m 0 11m 3.3 600m 3.3 601m 2.80 650m 2.80 651m 3.3)',
        'R_load reset_n 0 100k',
      ],
      '.tran 100u 1.1',
    );
    expect(at(r, 'v(reset_n)', 0.35)).toBeLessThan(0.05);
    expect(at(r, 'v(reset_n)', 0.37)).toBeGreaterThan(3.28);
    expect(at(r, 'v(reset_n)', 0.602)).toBeLessThan(0.05);
    expect(at(r, 'v(reset_n)', 0.99)).toBeLessThan(0.05);
    expect(at(r, 'v(reset_n)', 1.01)).toBeGreaterThan(3.28);
  });

  const pumpPins = { 'V+': 'vp', VOUT: 'out', GND: '0', 'CAP+': 'cp', 'CAP-': 'cm' };
  const pumpCircuit = ['V_in vp 0 5', 'R_load out 0 1k', 'C_reservoir 0 out 10u'];

  it('ICL7660 inverts through the external flying capacitor and draws supply current', async () => {
    const r = await solve(
      'ic-icl7660',
      pumpPins,
      [...pumpCircuit, 'C_fly cp cm 10u'],
      '.tran 1u 20m',
    );
    expect(at(r, 'v(out)', 19.7e-3)).toBeLessThan(-4);
    expect(at(r, 'v(out)', 19.7e-3)).toBeGreaterThan(-5);
    expect(at(r, 'i(v_in)', 19.65e-3)).toBeLessThan(-1e-3);
    expect(at(r, 'v(cp)', 19.65e-3)).toBeGreaterThan(4.5);
    expect(at(r, 'v(cp)', 19.75e-3)).toBeLessThan(0.5);
  });

  it('ICL7660 output depends on flying capacitance, and cannot pump without it', async () => {
    const tiny = await solve(
      'ic-icl7660',
      pumpPins,
      [...pumpCircuit, 'C_fly cp cm 220n'],
      '.tran 1u 20m',
    );
    expect(at(tiny, 'v(out)', 19.7e-3)).toBeGreaterThan(-3.5);
    expect(at(tiny, 'v(out)', 19.7e-3)).toBeLessThan(-1);
    const noFly = await solve('ic-icl7660', pumpPins, pumpCircuit, '.tran 1u 20m');
    expect(Math.abs(at(noFly, 'v(out)', 19.7e-3))).toBeLessThan(0.01);
    expect(emit('ic-icl7660', { ...pumpPins, OSC: 'osc' })).toBeNull();
  });

  it('ICL7660 reservoir capacitance controls between-cycle droop', async () => {
    const r = await solve(
      'ic-icl7660',
      pumpPins,
      ['V_in vp 0 5', 'R_load out 0 1k', 'C_fly cp cm 10u', 'C_reservoir 0 out 1u'],
      '.tran 1u 20m',
    );
    expect(at(r, 'v(out)', 19.69e-3) - at(r, 'v(out)', 19.61e-3)).toBeGreaterThan(0.2);
  });

  it('ICL7660 operates at low supply with LV grounded; pin 1 remains NC', async () => {
    const circuit = [
      'V_in vp 0 2.5',
      'R_load out 0 1k',
      'C_fly cp cm 10u',
      'C_reservoir 0 out 10u',
    ];
    const enabled = await solve(
      'ic-icl7660',
      { ...pumpPins, LV: '0', NC: 'vp' },
      circuit,
      '.tran 1u 20m',
    );
    const disabled = await solve('ic-icl7660', pumpPins, circuit, '.tran 1u 20m');
    expect(at(enabled, 'v(out)', 19.7e-3)).toBeLessThan(-2);
    expect(Math.abs(at(disabled, 'v(out)', 19.7e-3))).toBeLessThan(0.01);
  });
});
