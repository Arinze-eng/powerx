import { describe, it, expect } from 'vitest';
import { crcA, Mfrc522, parseUid } from '../simulation/parts/mfrc522';
import { SpiBus } from '../simulation/buses/spiBus';
import type { BusDiagnostic } from '../simulation/buses/types';

function write(d: Mfrc522, reg: number, ...data: number[]) {
  d.select();
  d.transfer(reg << 1, 8);
  for (const n of data) d.transfer(n, 8);
  d.deselect();
}
function read(d: Mfrc522, reg: number, count = 1): number[] {
  d.select();
  d.transfer(0x80 | (reg << 1), 8);
  const v = Array.from(
    { length: count },
    (_, i) => d.transfer(i + 1 < count ? 0x80 | (reg << 1) : 0, 8) ?? 0xff,
  );
  d.deselect();
  return v;
}
function exchange(d: Mfrc522, tx: number[], bits = 0) {
  write(d, 1, 0);
  write(d, 4, 0x7f);
  write(d, 0x0a, 0x80);
  write(d, 9, ...tx);
  write(d, 0x0d, bits);
  write(d, 1, 0x0c);
  write(d, 0x0d, 0x80 | bits);
  const irq = read(d, 4)[0];
  const n = read(d, 0x0a)[0];
  return { irq, data: read(d, 9, n) };
}
describe('MFRC522 SPI UID subset', () => {
  it('validates card UID and CRC vectors', () => {
    expect(parseUid('01:23:45:ab')).toEqual([1, 35, 69, 171]);
    expect(parseUid('88 01 02 03')).toBeNull();
    expect(parseUid('garbage')).toBeNull();
    expect(crcA([0x50, 0])).toEqual([0x57, 0xcd]);
  });
  it('resets registers, bounds FIFO, supports IRQ clearing and peek without consuming', () => {
    const d = new Mfrc522();
    expect(read(d, 0x37)).toEqual([0x92]);
    write(d, 9, ...new Array(65).fill(0x42));
    expect(read(d, 0x0a)).toEqual([64]);
    expect(read(d, 6)[0] & 0x10).toBe(0x10);
    d.select();
    d.transfer(0x92, 8);
    expect(d.peekMiso()).toBe(0x42);
    expect(d.peekMiso()).toBe(0x42);
    expect(d.transfer(0, 8)).toBe(0x42);
    d.deselect();
    expect(read(d, 0x0a)).toEqual([63]);
    write(d, 0x0a, 0x80);
    expect(read(d, 0x0a)).toEqual([0]);
    write(d, 9, 0x50, 0);
    write(d, 1, 3);
    expect(read(d, 5)[0] & 4).toBe(4);
    expect(read(d, 0x22)).toEqual([0x57]);
    expect(read(d, 0x21)).toEqual([0xcd]);
    write(d, 5, 4);
    expect(read(d, 5)[0] & 4).toBe(0);
    write(d, 1, 15);
    expect(read(d, 0x37)).toEqual([0x92]);
  });
  it('honors antenna, request, anticollision, select CRC, halt and wakeup', () => {
    const d = new Mfrc522();
    expect(exchange(d, [0x26], 7).irq & 1).toBe(1);
    write(d, 0x14, 3);
    expect(exchange(d, [0x26], 7).data).toEqual([4, 0]);
    const uid = exchange(d, [0x93, 0x20]).data;
    expect(uid).toEqual([0xde, 0xad, 0xbe, 0xef, 0x22]);
    const select = [0x93, 0x70, ...uid];
    expect(exchange(d, [...select, 0, 0]).irq & 1).toBe(1);
    expect(exchange(d, [...select, ...crcA(select)]).data).toEqual([8, ...crcA([8])]);
    const halt = [0x50, 0];
    expect(exchange(d, [...halt, ...crcA(halt)]).irq & 1).toBe(1);
    expect(exchange(d, [0x26], 7).irq & 1).toBe(1);
    expect(exchange(d, [0x52], 7).data).toEqual([4, 0]);
    write(d, 1, 0x0e);
    expect(read(d, 4)[0] & 1).toBe(1); // unsupported authentication must not succeed
    d.setCard(false, [1, 2, 3, 4]);
    expect(exchange(d, [0x52], 7).irq & 1).toBe(1);
    d.setCard(true, [1, 2, 3, 4]);
    expect(exchange(d, [0x26], 7).data).toEqual([4, 0]);
    expect(exchange(d, [0x93, 0x20]).data).toEqual([1, 2, 3, 4, 4]);
  });
  it('holds reset low and clears state when reset', () => {
    const d = new Mfrc522();
    write(d, 0x14, 3);
    d.setReset(true);
    expect(read(d, 0x37)).toEqual([0xff]);
    d.setReset(false);
    expect(read(d, 0x37)).toEqual([0x92]);
    expect(read(d, 0x14)).toEqual([0]);
  });
  it('reports that a remote master has no synchronous responder', () => {
    const diagnostics: BusDiagnostic[] = [];
    const bus = new SpiBus('remote', 13, (d) => diagnostics.push(d));
    bus.controller = { name: 'QEMU', remote: true, config: () => ({ enabled: true, mode: 0 }) };
    const member = {
      owner: 'reader',
      desc: { owner: 'reader', pins: { sck: 'SCK', mosi: 'MOSI', miso: 'MISO', cs: 'SDA' } },
      device: new Mfrc522(),
      selected: false,
      reverse: false,
      checked: false,
      misoPin: 12,
    };
    bus.add(member);
    bus.setSelected(member, true);
    expect(diagnostics.some((d) => d.code === 'bus-remote-responder-missing')).toBe(true);
  });
});
