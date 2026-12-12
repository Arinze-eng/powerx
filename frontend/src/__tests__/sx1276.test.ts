import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { RadioSession } from '../simulation/parts/RadioSession';
import { Sx1276 } from '../simulation/parts/Sx1276Part';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { busRegistry, type NetResolver } from '../simulation/buses';
const chips: Sx1276[] = [];
const peers = new Set<Sx1276>();
function chip(dio?: (x: boolean) => void) {
  const c = new Sx1276(dio, peers);
  chips.push(c);
  return c;
}
function wr(c: Sx1276, a: number, ...bytes: number[]) {
  c.select();
  c.transfer(a | 128, 8);
  for (const b of bytes) c.transfer(b, 8);
  c.deselect();
}
function rd(c: Sx1276, a: number, n = 1) {
  c.select();
  c.transfer(a, 8);
  const r = Array.from({ length: n }, () => c.transfer(0, 8));
  c.deselect();
  return r;
}
afterEach(() => {
  chips.splice(0).forEach((c) => c.dispose());
  busRegistry.clear();
  vi.unstubAllGlobals();
});
describe('SX1276 local LoRa', () => {
  it('models SPI bursts, FIFO wrap, IRQ mask and DIO0 clear', () => {
    const tx = chip(),
      dio = vi.fn(),
      rx = chip(dio);
    wr(tx, 1, 0x81);
    wr(rx, 1, 0x85);
    wr(rx, 0x11, 0x40);
    wr(tx, 0x0e, 0xfe);
    wr(tx, 0x0d, 0xfe);
    wr(tx, 0, 1, 2, 3);
    wr(tx, 0x22, 3);
    wr(tx, 1, 0x83);
    expect(rd(rx, 0x12)[0]).toBe(0x40);
    expect(dio).toHaveBeenLastCalledWith(false);
    wr(rx, 0x11, 0);
    expect(dio).toHaveBeenLastCalledWith(true);
    wr(rx, 0x0d, rd(rx, 0x10)[0]);
    expect(rd(rx, 0, 3)).toEqual([1, 2, 3]);
    wr(rx, 0x12, 0x40);
    expect(dio).toHaveBeenLastCalledWith(false);
    expect(rd(tx, 0x12)[0] & 8).toBe(8);
  });
  it('does not deliver to incompatible, sleeping, FSK, disposed or unread receivers', () => {
    const tx = chip(),
      rx = chip();
    wr(tx, 1, 0x81);
    wr(rx, 1, 0x85);
    wr(tx, 0x0d, 0x80);
    wr(tx, 0, 42);
    wr(tx, 0x22, 1);
    wr(rx, 0x39, 0x34);
    wr(tx, 1, 0x83);
    expect(rd(rx, 0x12)[0]).toBe(0);
    wr(rx, 0x39, 0x12);
    wr(rx, 1, 0x81);
    wr(tx, 1, 0x83);
    expect(rd(rx, 0x12)[0]).toBe(0);
    wr(rx, 1, 0x05);
    wr(tx, 1, 0x83);
    expect(rd(rx, 0x12)[0]).toBe(0);
    wr(rx, 1, 0x85);
    wr(tx, 1, 0x83);
    wr(tx, 0x0d, 0x80);
    wr(tx, 0, 99);
    wr(tx, 1, 0x83);
    wr(rx, 0x0d, 0);
    expect(rd(rx, 0)[0]).toBe(42);
    rx.dispose();
    wr(rx, 0x12, 0xff);
    wr(tx, 1, 0x83);
    expect(rd(rx, 0x12)[0]).toBe(0);
  });
  it('does not call browser network APIs when transmitting', () => {
    const fetch = vi.fn(() => {
      throw new Error('network forbidden');
    });
    const socket = vi.fn(() => {
      throw new Error('network forbidden');
    });
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('WebSocket', socket);
    const tx = chip(),
      rx = chip();
    wr(tx, 1, 0x81);
    wr(rx, 1, 0x85);
    wr(tx, 0x0d, 0x80);
    wr(tx, 0, 7);
    wr(tx, 0x22, 1);
    wr(tx, 1, 0x83);
    expect(rd(rx, 0x12)[0] & 0x40).toBe(0x40);
    expect(fetch).not.toHaveBeenCalled();
    expect(socket).not.toHaveBeenCalled();
  });
  it('reset restores version, FIFO and IRQ; FIFO peek is non-consuming', () => {
    const c = chip();
    wr(c, 0x0d, 255);
    wr(c, 0, 7, 8);
    wr(c, 0x0d, 255);
    c.select();
    c.transfer(0, 8);
    expect(c.peekMiso()).toBe(7);
    expect(c.peekMiso()).toBe(7);
    expect(c.transfer(0, 8)).toBe(7);
    expect(c.transfer(0, 8)).toBe(8);
    c.deselect();
    c.boardReset();
    expect(rd(c, 0x42)[0]).toBe(0x12);
    expect(rd(c, 0x12)[0]).toBe(0);
    expect(rd(c, 0)[0]).toBe(0);
  });
  it('runs compiled Arduino firmware over the actual SPI fabric with two wired radios', () => {
    const sim = new AVRSimulator(new PinManager(), 'uno');
    sim.loadHex(
      readFileSync(new URL('./fixtures/sx1276-spi/sx1276-spi.ino.hex', import.meta.url), 'utf8'),
    );
    const wires: Record<string, Record<string, number>> = {
      a: { SCK: 13, MOSI: 11, MISO: 12, NSS: 10 },
      b: { SCK: 13, MOSI: 11, MISO: 12, NSS: 9 },
    };
    const resolver: NetResolver = {
      resolve: (r) =>
        r.kind === 'board'
          ? { kind: 'board', boardId: r.boardId, pin: r.pin }
          : wires[r.componentId]?.[r.pinName] !== undefined
            ? { kind: 'board', boardId: 'uno', pin: wires[r.componentId][r.pinName] }
            : { kind: 'floating' },
      boardKind: () => 'arduino-uno',
      boards: () => ['uno'],
    };
    busRegistry.setResolver(resolver);
    busRegistry.bindEngine('uno', sim.getBusBinding());
    const logic = PartSimulationRegistry.get('sx1276')!;
    vi.spyOn(sim, 'isRunning').mockReturnValue(true);
    const radio = { session: new RadioSession(), boardId: 'uno' };
    const a = logic.attachEvents!(
      {} as HTMLElement,
      sim as never,
      () => null,
      'a',
      undefined,
      radio,
    );
    const b = logic.attachEvents!(
      {} as HTMLElement,
      sim as never,
      () => null,
      'b',
      undefined,
      radio,
    );
    let out = '';
    sim.onSerialData = (c) => {
      out += c;
    };
    for (let i = 0; i < 5000000 && !out.includes('OK') && !out.includes('FAIL'); i++) sim.step();
    a();
    b();
    expect(out).toContain('LORA OK');
    expect(out).not.toContain('FAIL');
  });
});
