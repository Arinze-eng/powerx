import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ProtocolParts';
import { dispatchSensorUpdate } from '../simulation/SensorUpdateRegistry';
import { busRegistry } from '../simulation/buses';
import type { BusDiagnostic } from '../simulation/buses';
import { bareBoard, wireI2cPins, clearBench } from './helpers/i2cBench';
import { hexText, type VectorStep } from './helpers/busVectors';

const ADAFRUIT = readFileSync(
  fileURLToPath(
    new URL('./fixtures/avr-adafruit-bme280/avr-adafruit-bme280.ino.hex', import.meta.url),
  ),
  'utf-8',
);


const ADAFRUIT_77 = readFileSync(
  fileURLToPath(new URL('./fixtures/avr-adafruit-bme280/avr-adafruit-bme280-77.ino.hex', import.meta.url)), 'utf-8',
);

// The Uno's TWI pins (A4 / A5) as board pins of the fabric.
const UNO = 'uno';
const UNO_SDA = 18;
const UNO_SCL = 19;
const CYCLES_PER_MS = 16_000;
const PART = 'bmp';

interface Bench {
  /** Everything the sketch printed so far. */
  out(): string;
  /** Run until the sketch has printed `count` more lines that match, or fail. */
  lines(pattern: RegExp, count: number, withinMs?: number): string[];
  /** What the firmware put on the wire, as steps of the vector format. */
  traffic: VectorStep[];
  notes: BusDiagnostic[];
}

const listeners: Array<() => void> = [];

function bench(hex: string, properties: Record<string, unknown> = {}): Bench {
  const sim = new AVRSimulator(new PinManager(), 'uno');
  sim.loadHex(hex);
  let out = '';
  sim.onSerialData = (ch: string) => {
    out += ch;
  };
  bareBoard(UNO, 'arduino-uno', sim);
  wireI2cPins(PART, { boardId: UNO, pin: UNO_SDA }, { boardId: UNO, pin: UNO_SCL });
  const el = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, ...properties };
  PartSimulationRegistry.get('bme280')!.attachEvents!(
    el as unknown as HTMLElement,
    sim as never,
    () => null,
    PART,
  );

  const notes: BusDiagnostic[] = [];
  listeners.push(busRegistry.onDiagnostic((d) => notes.push(d)));

  // Every START, byte and STOP the ATmega's TWI puts on the bus.
  const bus = busRegistry.fabric(UNO).i2cBuses.get(UNO_SDA)!;
  const traffic: VectorStep[] = [];
  let phases: Array<{ read: boolean; bytes: number[] }> = [];
  const { start, write, read, stop } = bus;
  bus.start = (address, rd) => {
    phases.push({ read: rd, bytes: [] });
    return start.call(bus, address, rd);
  };
  bus.write = (byte) => {
    phases[phases.length - 1].bytes.push(byte);
    return write.call(bus, byte);
  };
  bus.read = () => {
    const v = read.call(bus);
    phases[phases.length - 1].bytes.push(v);
    return v;
  };
  bus.stop = () => {
    const [first, second] = phases;
    if (phases.length === 1 && !first.read) {
      traffic.push({ op: 'write', data: hexText(first.bytes) });
    } else if (phases.length === 2 && !first.read && first.bytes.length === 1 && second.read) {
      traffic.push({
        op: 'read',
        reg: hexText(first.bytes),
        n: second.bytes.length,
        expect: hexText(second.bytes),
      });
    } else {
      traffic.push({ op: `unexpected: ${JSON.stringify(phases)}` });
    }
    phases = [];
    stop.call(bus);
  };

  const cycles = () => (sim as unknown as { cpu: { cycles: number } }).cpu.cycles;
  let seen = 0;
  return {
    out: () => out,
    traffic,
    notes,
    lines(pattern, count, withinMs = 3000) {
      const found: string[] = [];
      const limit = cycles() + withinMs * CYCLES_PER_MS;
      for (;;) {
        for (let nl = out.indexOf('\n', seen); nl >= 0; nl = out.indexOf('\n', seen)) {
          const line = out.slice(seen, nl).trim();
          seen = nl + 1;
          if (pattern.test(line)) found.push(line);
          if (found.length === count) return found;
        }
        if (cycles() >= limit) {
          throw new Error(
            `${found.length} of ${count} lines matching ${pattern} in ${withinMs} ms of guest time; ` +
              `the sketch printed ${JSON.stringify(out)}`,
          );
        }
        for (let i = 0; i < 20_000; i++) sim.step();
      }
    },
  };
}

afterEach(() => {
  for (const off of listeners.splice(0)) off();
  clearBench();
});

describe('Adafruit BME280 2.3.0 compiled on Arduino Uno', () => {
  it('detects ID, reads three channels and follows panel changes', () => {
    const b = bench(ADAFRUIT);
    expect(b.lines(/^BEGIN=/, 1)).toEqual(['BEGIN=OK']);
    const first = b.lines(/^READ /, 1)[0];
    const parse = (line: string) => line.match(/READ T=([\d.-]+) P=([\d.-]+) H=([\d.-]+)/)!.slice(1).map(Number);
    const [t,p,h] = parse(first);
    expect(t).toBeCloseTo(24, 1); expect(p).toBeCloseTo(101325, -1); expect(h).toBeCloseTo(50, 0);
    dispatchSensorUpdate(PART, { temperature: 31.5, pressure: 990, humidity: 75 });
    const [t2,p2,h2] = parse(b.lines(/^READ /, 3).pop()!);
    expect(t2).toBeCloseTo(31.5, 1); expect(p2).toBeCloseTo(99000, -1); expect(h2).toBeCloseTo(75, 0);
    expect(b.notes).toEqual([]);
  }, 120_000);
  it('takes forced measurements through the real library', () => {
    const b = bench(ADAFRUIT);
    b.lines(/^READ /, 5);
    expect(b.lines(/^FORCED T=/, 1)[0]).toMatch(/^FORCED T=24\.00 P=10132[0-9] H=50\./);
    dispatchSensorUpdate(PART, { temperature: 10, pressure: 1000, humidity: 25 });
    expect(b.lines(/^FORCED T=/, 3).pop()).toMatch(/^FORCED T=10\.00 P=10000[0-9] H=25\./);
    expect(b.out()).not.toContain('FORCED=FAIL');
  }, 120_000);
  it('reads at the alternate 0x77 address', () => {
    const b = bench(ADAFRUIT_77, { i2cAddress: '0x77', humidity: '60' });
    expect(b.lines(/^BEGIN=/, 1)).toEqual(['BEGIN=OK']);
    expect(b.lines(/^READ /, 1)[0]).toMatch(/^READ T=24\.00 P=10132[0-9] H=60\./);
  }, 120_000);
  it('does not identify at the wrong I2C address', () => {
    expect(bench(ADAFRUIT, { i2cAddress: '0x77' }).lines(/^BEGIN=/, 1)).toEqual(['BEGIN=FAIL']);
  }, 120_000);
});
