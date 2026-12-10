import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_PICO_UF2_BYTES, validatePicoUf2 } from '../services/validatePicoUf2';
import type { PicoUf2Board } from '../services/validatePicoUf2';

const BASE = 0x10000000;
const FAMILY = 0xe48bff56;
function blocks(count = 1): Uint8Array {
  const bytes = new Uint8Array(count * 512);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < count; i++) {
    const o = i * 512;
    [0x0a324655, 0x9e5d5157, 0x2000, BASE + i * 256, 256, i, count, FAMILY].forEach((v, j) =>
      view.setUint32(o + j * 4, v, true),
    );
    view.setUint32(o + 508, 0x0ab16f30, true);
  }
  return bytes;
}
function setWord(bytes: Uint8Array, block: number, offset: number, value: number) {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(
    block * 512 + offset,
    value,
    true,
  );
}
function validate(bytes: Uint8Array, board: PicoUf2Board = 'raspberry-pi-pico') {
  return validatePicoUf2(bytes, board);
}
function reject(bytes: Uint8Array) {
  expect(validate(bytes).ok).toBe(false);
}

describe('validatePicoUf2', () => {
  it.each([
    ['micropython-rp2040.uf2', 'raspberry-pi-pico'],
    ['micropython-rp2040w.uf2', 'pi-pico-w'],
  ] as const)('accepts the bundled real firmware %s', (name, board) => {
    const bytes = readFileSync(resolve(process.cwd(), 'public/firmware', name));
    const result = validate(bytes, board);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Buffer.compare(Buffer.from(result.bytes), bytes)).toBe(0);
    expect(result.fileName).toBe('firmware.uf2');
    expect(result.blockCount).toBe(bytes.length / 512);
  });

  it('rejects the bundled RP2350 firmware and unsupported board types', () => {
    reject(readFileSync(resolve(process.cwd(), 'public/firmware/micropython-rp2350-arm.uf2')));
    expect(validate(blocks(), 'pico-2' as PicoUf2Board).ok).toBe(false);
  });

  it('accepts out-of-order blocks and returns only an isolated subarray snapshot', () => {
    const source = blocks(2);
    const surrounded = new Uint8Array(1024 + 10);
    surrounded.set(source.subarray(512), 5);
    surrounded.set(source.subarray(0, 512), 517);
    const selected = surrounded.subarray(5, 1029);
    const result = validate(selected, 'pi-pico-w');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bytes).toEqual(selected);
    selected.fill(0);
    expect(result.bytes[0]).toBe(0x55);
    expect(result.minAddress).toBe(BASE);
    expect(result.maxAddressExclusive).toBe(BASE + 512);
  });

  it('rejects empty, truncated, trailing and oversized data', () => {
    reject(new Uint8Array());
    reject(new Uint8Array(511));
    reject(new Uint8Array(513));
    reject(new Uint8Array(MAX_PICO_UF2_BYTES + 512));
  });
  it('rejects shared memory', () => {
    if (typeof SharedArrayBuffer !== 'undefined') {
      const shared = new Uint8Array(new SharedArrayBuffer(512));
      shared.set(blocks());
      reject(shared);
    }
  });
  it.each([0, 4, 508])('rejects bad magic at %i in any block', (offset) => {
    const bytes = blocks(2);
    setWord(bytes, 1, offset, 0);
    reject(bytes);
  });
  it.each([0, 1, 0x1000, 0x2001, 0x6000, 0xa000, 0x2002])(
    'rejects unsupported flags %#',
    (flags) => {
      const bytes = blocks();
      setWord(bytes, 0, 8, flags);
      reject(bytes);
    },
  );
  it.each([0, 0xe48bff59, 0xffffffff])('rejects missing or foreign family %#', (family) => {
    const bytes = blocks(2);
    setWord(bytes, 1, 28, family);
    reject(bytes);
  });
  it.each([0, 4, 128, 252, 260, 476, 512, 0xffffffff])('rejects payload size %i', (size) => {
    const bytes = blocks();
    setWord(bytes, 0, 16, size);
    reject(bytes);
  });
  it.each([0x0fffff00, BASE + 1, 0x10200000, 0x20000000, 0xffffff00])(
    'rejects invalid address %#',
    (address) => {
      const bytes = blocks();
      setWord(bytes, 0, 12, address);
      reject(bytes);
    },
  );
  it('accepts the last page of physical flash but rejects wrapping beyond it', () => {
    const bytes = blocks();
    setWord(bytes, 0, 12, 0x101fff00);
    expect(validate(bytes).ok).toBe(true);
    setWord(bytes, 0, 12, 0x10200000);
    reject(bytes);
  });
  it('rejects inconsistent counts, absent numbers and duplicate numbers', () => {
    const badCount = blocks(2);
    setWord(badCount, 1, 24, 3);
    reject(badCount);
    const missing = blocks(2);
    setWord(missing, 1, 20, 2);
    reject(missing);
    const duplicate = blocks(2);
    setWord(duplicate, 1, 20, 0);
    reject(duplicate);
    const zeroCount = blocks();
    setWord(zeroCount, 0, 24, 0);
    reject(zeroCount);
  });
  it('rejects overlapping target pages even with distinct block numbers', () => {
    const bytes = blocks(2);
    setWord(bytes, 1, 12, BASE);
    reject(bytes);
  });
  it('rejects erase groups spanning sectors and sectors shared by groups (RP2040-E14)', () => {
    const split = blocks(2);
    setWord(split, 1, 12, BASE + 4096);
    reject(split);
    const shared = blocks(17);
    setWord(shared, 16, 12, BASE + 15 * 256);
    // Avoid a page overlap: move block 15 to the next sector; this is still
    // an unsafe grouping and must be rejected regardless of arrival order.
    setWord(shared, 15, 12, BASE + 4096);
    reject(shared);
  });
  it('allows separate complete, non-contiguous sectors', () => {
    const bytes = blocks(32);
    for (let i = 16; i < 32; i++) setWord(bytes, i, 12, BASE + 8192 + (i - 16) * 256);
    expect(validate(bytes).ok).toBe(true);
  });
});
