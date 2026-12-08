/**
 * The five new power parts, solved by ngspice in DC. Each deck is the mapper's
 * own cards plus the sources and loads a builder would wire around them.
 */
import { describe, it, expect } from 'vitest';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import { runNetlist } from './helpers/testSolver';

type Spice = Parameters<typeof componentToSpice>[0];

function emit(
  metadataId: string,
  pins: Record<string, string | null>,
  properties: Record<string, unknown> = {},
) {
  const comp = { id: 'p1', metadataId, properties } as Spice;
  return componentToSpice(comp, (pin) => pins[pin] ?? null, { vcc: 5 });
}

function deck(
  emission: NonNullable<ReturnType<typeof emit>>,
  sources: string[],
): string {
  return [
    'power part deck',
    ...sources,
    ...emission.cards,
    ...[...emission.modelsUsed],
    '.op',
    '.end',
  ].join('\n');
}

describe('TB6612FNG, ngspice truth table (datasheet H-SW control function)', () => {
  // Channel A wired, channel B left unwired (its outputs are skipped).
  const e = emit('motor-driver-tb6612fng', {
    AIN1: 'ain1',
    AIN2: 'ain2',
    PWMA: 'pwma',
    STBY: 'stby',
    AO1: 'ao1',
    AO2: 'ao2',
    VCC: 'vcc',
    VM: 'vm',
    GND: '0',
  });

  const run = async (stby: number, pwm: number, in1: number, in2: number) => {
    const net = deck(e!, [
      'V_vm vm 0 DC 5',
      'V_vcc vcc 0 DC 5',
      `V_stby stby 0 DC ${stby}`,
      `V_pwma pwma 0 DC ${pwm}`,
      `V_ain1 ain1 0 DC ${in1}`,
      `V_ain2 ain2 0 DC ${in2}`,
      'R_motor ao1 ao2 10',
    ]);
    const { dcValue } = await runNetlist(net);
    return { a1: dcValue('v(ao1)'), a2: dcValue('v(ao2)') };
  };

  it('is a clockwise drive with IN1 high, IN2 low, PWM high', { timeout: 30_000 }, async () => {
    const { a1, a2 } = await run(5, 5, 5, 0);
    expect(a1 - a2).toBeGreaterThan(3);
  });

  it('is a counter-clockwise drive with IN1 low, IN2 high, PWM high', { timeout: 30_000 }, async () => {
    const { a1, a2 } = await run(5, 5, 0, 5);
    expect(a2 - a1).toBeGreaterThan(3);
  });

  it('short-brakes with IN1 high, IN2 low, PWM low (both outputs low)', { timeout: 30_000 }, async () => {
    const { a1, a2 } = await run(5, 0, 5, 0);
    expect(a1).toBeLessThan(0.3);
    expect(a2).toBeLessThan(0.3);
  });

  it('short-brakes with IN1 low, IN2 high, PWM low (both outputs low)', { timeout: 30_000 }, async () => {
    const { a1, a2 } = await run(5, 0, 0, 5);
    expect(a1).toBeLessThan(0.3);
    expect(a2).toBeLessThan(0.3);
  });

  it('short-brakes with IN1 = IN2 = high at PWM high', { timeout: 30_000 }, async () => {
    const { a1, a2 } = await run(5, 5, 5, 5);
    expect(a1).toBeLessThan(0.3);
    expect(a2).toBeLessThan(0.3);
  });

  it('stops with IN1 = IN2 = low: no drive across the motor', { timeout: 30_000 }, async () => {
    const { a1, a2 } = await run(5, 5, 0, 0);
    expect(Math.abs(a1 - a2)).toBeLessThan(0.05);
  });

  it('is in standby with STBY low, whatever the inputs', { timeout: 30_000 }, async () => {
    const { a1, a2 } = await run(0, 5, 5, 0);
    expect(Math.abs(a1 - a2)).toBeLessThan(0.05);
  });
});

describe('LM1117-3.3, ngspice', () => {
  const e = emit('ldo-lm1117', { VIN: 'vin', GND: '0', VOUT: 'vout' });

  it('holds 3.3 V into a 100 ohm load from a 5 V input', { timeout: 30_000 }, async () => {
    const net = deck(e!, ['V_in vin 0 DC 5', 'R_load vout 0 100']);
    const { dcValue } = await runNetlist(net);
    expect(dcValue('v(vout)')).toBeGreaterThan(3.25);
    expect(dcValue('v(vout)')).toBeLessThan(3.35);
  });

  it('drops out at input minus 1.2 V when the input is low', { timeout: 30_000 }, async () => {
    const net = deck(e!, ['V_in vin 0 DC 3.8', 'R_load vout 0 100']);
    const { dcValue } = await runNetlist(net);
    expect(dcValue('v(vout)')).toBeGreaterThan(2.5);
    expect(dcValue('v(vout)')).toBeLessThan(2.7);
  });
});

describe('MCP73831 LiPo charger, ngspice', () => {
  const e = emit('lipo-charger-mcp73831', { VIN: 'vin', GND: '0', VBAT: 'vbat' });

  it('holds the cell at 4.2 V from a 5 V input', { timeout: 30_000 }, async () => {
    const net = deck(e!, ['V_in vin 0 DC 5', 'R_load vbat 0 1k']);
    const { dcValue } = await runNetlist(net);
    expect(dcValue('v(vbat)')).toBeGreaterThan(4.15);
    expect(dcValue('v(vbat)')).toBeLessThan(4.25);
  });

  it('falls to input minus 0.3 V when the input is close to the cell', { timeout: 30_000 }, async () => {
    const net = deck(e!, ['V_in vin 0 DC 3.8', 'R_load vbat 0 1k']);
    const { dcValue } = await runNetlist(net);
    expect(dcValue('v(vbat)')).toBeGreaterThan(3.4);
    expect(dcValue('v(vbat)')).toBeLessThan(3.6);
  });
});

describe('BD237 / BD238, ngspice as switches', () => {
  it('BD237 (NPN) saturates its collector low with base drive', { timeout: 30_000 }, async () => {
    const e = emit('bjt-bd237', { C: 'c', B: 'b', E: '0' });
    const net = deck(e!, [
      'V_cc vcc 0 DC 5',
      'R_load vcc c 10',
      'V_drv drv 0 DC 5',
      'R_b drv b 470',
    ]);
    const { dcValue } = await runNetlist(net);
    expect(dcValue('v(c)')).toBeLessThan(1);
  });

  it('BD237 (NPN) is off with no base drive, collector at the rail', { timeout: 30_000 }, async () => {
    const e = emit('bjt-bd237', { C: 'c', B: 'b', E: '0' });
    const net = deck(e!, ['V_cc vcc 0 DC 5', 'R_load vcc c 10', 'R_b b 0 470']);
    const { dcValue } = await runNetlist(net);
    expect(dcValue('v(c)')).toBeGreaterThan(4.9);
  });

  it('BD238 (PNP) conducts from its emitter with base pulled low', { timeout: 30_000 }, async () => {
    const e = emit('bjt-bd238', { C: 'c', B: 'b', E: 'e' });
    const net = deck(e!, [
      'V_cc e 0 DC 5',
      'R_load c 0 10',
      'R_b b 0 470',
    ]);
    const { dcValue } = await runNetlist(net);
    expect(dcValue('v(c)')).toBeGreaterThan(3.5);
  });

  it('BD238 (PNP) is off with its base at the emitter rail', { timeout: 30_000 }, async () => {
    const e = emit('bjt-bd238', { C: 'c', B: 'b', E: 'e' });
    const net = deck(e!, [
      'V_cc e 0 DC 5',
      'R_load c 0 10',
      'R_b e b 470',
    ]);
    const { dcValue } = await runNetlist(net);
    expect(dcValue('v(c)')).toBeLessThan(0.1);
  });
});
