/** Real Arduino Uno firmware compiled from the adjacent fixture with
 * arduino:avr 1.8.8 and Miguel Balboa MFRC522 1.4.12, using bus fabric wiring. */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/Mfrc522Part';
import { busRegistry } from '../simulation/buses';
import type { NetResolver } from '../simulation/buses';

const HEX = readFileSync(
  new URL('./fixtures/mfrc522-uid/mfrc522-uid.ino.hex', import.meta.url),
  'utf8',
);
const wiring: Record<string, number> = { SDA: 10, SCK: 13, MOSI: 11, MISO: 12 };
const circuit: NetResolver = {
  resolve: (ref) =>
    ref.kind === 'board'
      ? { kind: 'board', boardId: ref.boardId, pin: ref.pin }
      : ref.componentId === 'reader' && wiring[ref.pinName] !== undefined
        ? { kind: 'board', boardId: 'uno', pin: wiring[ref.pinName] }
        : { kind: 'floating' },
  boardKind: () => 'arduino-uno',
  boards: () => ['uno'],
};
function runUntil(sim: AVRSimulator, predicate: () => boolean, budget = 30_000_000) {
  for (let i = 0; i < budget; i++) {
    sim.step();
    if ((i & 2047) === 0 && predicate()) return;
  }
}
afterEach(() => busRegistry.clear());
describe('MFRC522 library on simulated Uno and SPI fabric', () => {
  it('does not return a UID when MISO is not wired', () => {
    const sim = new AVRSimulator(new PinManager(), 'uno');
    sim.loadHex(HEX);
    const disconnected: NetResolver = {
      ...circuit,
      resolve: (ref) =>
        ref.kind === 'component' && ref.componentId === 'reader' && ref.pinName === 'MISO'
          ? { kind: 'floating' }
          : circuit.resolve(ref),
    };
    busRegistry.setResolver(disconnected);
    busRegistry.bindEngine('uno', sim.getBusBinding());
    const el = Object.assign(new EventTarget(), { uid: 'DE AD BE EF', present: true });
    const cleanup = PartSimulationRegistry.get('mfrc522')!.attachEvents!(
      el as unknown as HTMLElement,
      sim as any,
      () => null,
      'reader',
    );
    let output = '';
    sim.onSerialData = (c) => {
      output += c;
    };
    runUntil(sim, () => output.includes('VERSION:FF'));
    runUntil(sim, () => false, 2_000_000);
    expect(output).toContain('VERSION:FF');
    expect(output).not.toContain('UID:');
    cleanup();
  }, 60000);
  it('does not detect a missing card and sees one after presentation', () => {
    const sim = new AVRSimulator(new PinManager(), 'uno');
    sim.loadHex(HEX);
    busRegistry.setResolver(circuit);
    busRegistry.bindEngine('uno', sim.getBusBinding());
    const el = Object.assign(new EventTarget(), { uid: '01 23 45 67', present: false });
    const cleanup = PartSimulationRegistry.get('mfrc522')!.attachEvents!(
      el as unknown as HTMLElement,
      sim as any,
      () => null,
      'reader',
    );
    let output = '';
    sim.onSerialData = (c) => {
      output += c;
    };
    runUntil(sim, () => output.includes('VERSION:92'));
    runUntil(sim, () => false, 2_000_000);
    expect(output).not.toContain('UID:');
    el.present = true;
    el.dispatchEvent(new Event('input'));
    runUntil(sim, () => output.includes('UID:01234567'));
    expect(output).toContain('UID:01234567');
    cleanup();
  }, 60000);
  it('reads a real UID, halts, and detects a changed card through live input', () => {
    const sim = new AVRSimulator(new PinManager(), 'uno');
    sim.loadHex(HEX);
    busRegistry.setResolver(circuit);
    busRegistry.bindEngine('uno', sim.getBusBinding());
    const el = Object.assign(new EventTarget(), { uid: 'DE AD BE EF', present: true });
    const cleanup = PartSimulationRegistry.get('mfrc522')!.attachEvents!(
      el as unknown as HTMLElement,
      sim as any,
      () => null,
      'reader',
    );
    let output = '';
    sim.onSerialData = (c) => {
      output += c;
    };
    runUntil(sim, () => output.includes('UID:DEADBEEF'));
    expect(output).toContain('VERSION:92');
    expect(output).toContain('UID:DEADBEEF');
    // After HLTA the same card is not new again; change the field to a new UID.
    el.present = false;
    el.dispatchEvent(new Event('input'));
    el.uid = '01 23 45 67';
    el.present = true;
    el.dispatchEvent(new Event('input'));
    runUntil(sim, () => output.includes('UID:01234567'));
    expect(output).toContain('UID:01234567');
    cleanup();
  }, 60000);
});
