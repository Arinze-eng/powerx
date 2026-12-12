import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from './helpers/testSolver';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import type { BuildNetlistInput } from '../simulation/spice/types';

function input(signal: number, reverse = false): BuildNetlistInput {
  const wires: BuildNetlistInput['wires'] = [];
  const w = (a: [string, string], b: [string, string]) =>
    wires.push({
      id: `w${wires.length}`,
      start: { componentId: a[0], pinName: a[1] },
      end: { componentId: b[0], pinName: b[1] },
    });
  w(['uno', '5V'], ['valve', reverse ? '-' : '+']);
  w(['valve', reverse ? '+' : '-'], ['driver', 'OUT']);
  w(['uno', 'GND'], ['driver', 'GND']);
  w(['uno', '9'], ['driver', 'SIG']);
  return {
    components: [
      { id: 'valve', metadataId: 'solenoid-valve-5v', properties: {} },
      { id: 'driver', metadataId: 'mosfet-driver-2n7000', properties: {} },
    ],
    wires,
    boards: [
      {
        id: 'uno',
        vcc: 5,
        pins: { '9': { type: 'digital', v: signal } },
        groundPinNames: ['GND'],
        vccPinNames: ['5V'],
      },
    ],
    analysis: { kind: 'op' },
  };
}

describe('solenoid and real 2N7000 driver', () => {
  it('stamps a series RL coil, GPIO gate resistor and pull-down', () => {
    const { netlist, voltageSources } = buildNetlist(input(5));
    expect(netlist).toMatch(/R_valve_coil\s+valve_sense_mid\s+valve_coil_mid\s+50/i);
    expect(netlist).toMatch(/L_valve_coil\s+valve_coil_mid\s+\S+\s+50m/i);
    expect(netlist).toMatch(/R_driver_gate\b/);
    expect(netlist).toMatch(/R_driver_pull\b/);
    expect(netlist).toMatch(/M_driver\b/);
    expect(voltageSources.map((s) => s.toLowerCase())).toContain('v_valve_sense');
  });
  it(
    'switches real coil current with 5 V GPIO, and a bare coil is not polarised',
    { timeout: 60000 },
    async () => {
      const off = await runNetlist(buildNetlist(input(0)).netlist);
      expect(Math.abs(off.dcValue('i(v_valve_sense)'))).toBeLessThan(1e-5);
      const on = await runNetlist(buildNetlist(input(5)).netlist);
      expect(on.dcValue('i(v_valve_sense)')).toBeGreaterThan(0.075);
      expect(on.dcValue('i(v_valve_sense)')).toBeLessThan(0.1);
      const reversed = await runNetlist(buildNetlist(input(5, true)).netlist);
      expect(reversed.dcValue('i(v_valve_sense)')).toBeLessThan(-0.075);
    },
  );
  it('does not assume 3.3 V drive has the same current as 5 V', { timeout: 60000 }, async () => {
    const weak = await runNetlist(buildNetlist(input(3.3)).netlist);
    const strong = await runNetlist(buildNetlist(input(5)).netlist);
    expect(weak.dcValue('i(v_valve_sense)')).toBeLessThan(strong.dcValue('i(v_valve_sense)'));
  });
  it(
    'inductance stores energy and an external diode clamps switch-off',
    { timeout: 60000 },
    async () => {
      const valve = componentToSpice(
        { id: 'v', metadataId: 'solenoid-valve-5v', properties: {} } as Parameters<
          typeof componentToSpice
        >[0],
        (p) => ({ '+': 'supply', '-': 'drain' })[p] ?? null,
        { vcc: 5 },
      )!;
      const driver = componentToSpice(
        { id: 'q', metadataId: 'mosfet-driver-2n7000', properties: {} } as Parameters<
          typeof componentToSpice
        >[0],
        (p) => ({ SIG: 'input', OUT: 'drain', GND: '0' })[p] ?? null,
        { vcc: 5 },
      )!;
      async function run(diode: boolean) {
        const deck = [
          'transient valve',
          'V_supply supply 0 DC 5',
          'V_input input 0 PULSE(0 5 2m 1u 1u 3m 10m)',
          ...valve.cards,
          ...driver.cards,
          ...driver.modelsUsed,
          ...(diode ? ['D_flyback drain supply Dfly', '.model Dfly D(Is=1n)'] : []),
          '.tran 10u 8m',
          '.end',
        ].join('\n');
        return runNetlist(deck);
      }
      const unclamped = await run(false);
      const clamped = await run(true);
      const volts = (r: typeof clamped) => r.vec('v(drain)').map(Number);
      expect(Math.max(...volts(unclamped))).toBeGreaterThan(10);
      expect(Math.max(...volts(clamped))).toBeLessThan(6.5);
      expect(Math.max(...clamped.vec('i(v_v_sense)').map(Number))).toBeGreaterThan(0.075);
    },
  );
});
