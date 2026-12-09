// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { elf2image, mergeFlashImage, sha256 } from '../image';

// Minimal ELF with a descriptor, a flash code section and RAM section. It tests
// format mechanics, not whether synthetic code could boot on an ESP32.
function elf(): Uint8Array {
  const bytes = new Uint8Array(0x400);
  const d = new DataView(bytes.buffer);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
  d.setUint16(16, 2, true);
  d.setUint16(18, 94, true);
  d.setUint32(20, 1, true);
  d.setUint16(40, 52, true);
  d.setUint32(24, 0x40080000, true);
  d.setUint32(32, 0x300, true);
  d.setUint16(46, 40, true);
  d.setUint16(48, 4, true);
  const sec = (i: number, addr: number, off: number, size: number) => {
    const p = 0x300 + 40 * i;
    d.setUint32(p + 4, 1, true);
    d.setUint32(p + 8, 2, true);
    d.setUint32(p + 12, addr, true);
    d.setUint32(p + 16, off, true);
    d.setUint32(p + 20, size, true);
  };
  sec(1, 0x3f400020, 0x40, 256);
  bytes.set([0x32, 0x54, 0xcd, 0xab], 0x40);
  sec(2, 0x400d0020, 0x140, 4);
  bytes.set([1, 2, 3, 4], 0x140);
  sec(3, 0x40080000, 0x144, 4);
  bytes.set([5, 6, 7, 8], 0x144);
  return bytes;
}
function header(): Uint8Array {
  const b = new Uint8Array(24);
  b[0] = 0xe9;
  b[2] = 2;
  b[3] = 0x20;
  return b;
}
function table(): Uint8Array {
  const b = new Uint8Array(64);
  const d = new DataView(b.buffer);
  d.setUint16(0, 0x50aa, true);
  b[2] = 0;
  b[3] = 0x10;
  d.setUint32(4, 0x10000, true);
  d.setUint32(8, 0x300000, true);
  b.fill(0xff, 32);
  return b;
}

describe('experimental classic ESP32 image', () => {
  it('matches independent SHA-256 at padding boundaries and accepts subarrays', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 1000, 100000]) {
      const data = Uint8Array.from({ length: n + 4 }, (_, i) => i * 7).subarray(2, n + 2);
      expect(Buffer.from(sha256(data)).toString('hex')).toBe(
        createHash('sha256').update(data).digest('hex'),
      );
    }
  });
  it('emits valid headers, aligned flash segments, XOR and SHA without mutating input', () => {
    const src = elf();
    const before = src.slice();
    const out = elf2image(src, { elfSha256Offset: 0xb0 });
    expect(src).toEqual(before);
    expect(Array.from(out.slice(0, 4))).toEqual([0xe9, 4, 2, 0x20]);
    expect(out.slice(0xb0, 0xd0)).toEqual(sha256(src));
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    let pos = 24,
      checksum = 0xef;
    for (let i = 0; i < out[1]; i++) {
      const addr = view.getUint32(pos, true),
        len = view.getUint32(pos + 4, true);
      pos += 8;
      if ((addr >= 0x3f400000 && addr < 0x3fc00000) || (addr >= 0x400d0000 && addr < 0x40400000))
        expect(pos % 65536).toBe(addr % 65536);
      for (const v of out.subarray(pos, pos + len)) checksum ^= v;
      pos += len;
    }
    const checksumPos = Math.ceil((pos + 1) / 16) * 16 - 1;
    expect(out[checksumPos]).toBe(checksum);
    expect(out.slice(checksumPos + 1)).toEqual(sha256(out.subarray(0, checksumPos + 1)));
  });
  it('rejects invalid ELF metadata, ranges, overlaps, descriptor and options', () => {
    expect(() => elf2image(new Uint8Array(1))).toThrow();
    const machine = elf();
    new DataView(machine.buffer).setUint16(18, 243, true);
    expect(() => elf2image(machine)).toThrow(/Xtensa/);
    const truncated = elf().slice(0, 0x360);
    expect(() => elf2image(truncated)).toThrow(/section table/);
    const badRange = elf();
    new DataView(badRange.buffer).setUint32(0x300 + 40 + 16, 0x3ff, true);
    expect(() => elf2image(badRange)).toThrow(/section exceeds/);
    const badAddr = elf();
    new DataView(badAddr.buffer).setUint32(0x300 + 80 + 12, 0x100000, true);
    expect(() => elf2image(badAddr)).toThrow(/memory range/);
    const overlap = elf();
    new DataView(overlap.buffer).setUint32(0x300 + 80 + 12, 0x3f400030, true);
    expect(() => elf2image(overlap)).toThrow(/overlapping/);
    const many = new Uint8Array(0x800);
    many.set(elf());
    const manyView = new DataView(many.buffer);
    manyView.setUint16(48, 22, true);
    for (let i = 3; i < 22; i++) {
      const p = 0x300 + 40 * i;
      manyView.setUint32(p + 4, 1, true);
      manyView.setUint32(p + 8, 2, true);
      manyView.setUint32(p + 12, 0x40080000 + (i - 3) * 8, true);
      manyView.setUint32(p + 16, 0x144, true);
      manyView.setUint32(p + 20, 4, true);
    }
    expect(() => elf2image(many)).toThrow(/too many image segments/);
    const unknownType = elf();
    new DataView(unknownType.buffer).setUint32(0x300 + 80 + 4, 7, true);
    expect(() => elf2image(unknownType)).toThrow(/section type/);
    const noDescriptor = elf();
    noDescriptor[0x40] = 0;
    expect(() => elf2image(noDescriptor)).toThrow(/descriptor/);
    expect(() => elf2image(elf(), { flashMode: 'toString' as never })).toThrow(/flash mode/);
    expect(() => elf2image(elf(), { flashSize: '32MB' as never })).toThrow(/flash mode/);
    const unaligned = elf();
    new DataView(unaligned.buffer).setUint32(0x300 + 80 + 12, 0x400d0021, true);
    expect(() => elf2image(unaligned)).toThrow(/unaligned/);
    expect(() => elf2image(elf(), { chip: 'esp32s3' as never })).toThrow(/classic/);
    expect(() => elf2image(elf(), { elfSha256Offset: 0 })).toThrow(/offset/);
    const notZero = elf();
    notZero[0x40 + 0x90] = 1;
    expect(() => elf2image(notZero, { elfSha256Offset: 0xb0 })).toThrow(/zero-filled/);
  });
  it('places assets at correct offsets, fills erased bytes and rejects unsafe layouts', () => {
    const boot = header(),
      app = header(),
      parts = table();
    const image = mergeFlashImage(boot, parts, app);
    expect(image.length).toBe(4 * 1024 * 1024);
    expect(image.slice(0x1000, 0x1000 + boot.length)).toEqual(boot);
    expect(image.slice(0x8000, 0x8000 + parts.length)).toEqual(parts);
    expect(image.slice(0x10000, 0x10000 + app.length)).toEqual(app);
    expect(image[0]).toBe(0xff);
    expect(image.at(-1)).toBe(0xff);
    expect(() => mergeFlashImage(boot, parts, app, 3)).toThrow(/size/);
    expect(() => mergeFlashImage(new Uint8Array(0x7001), parts, app)).toThrow(/overlaps/);
    const mismatch = header();
    mismatch[3] = 0x30;
    expect(() => mergeFlashImage(boot, parts, mismatch)).toThrow(/configuration/);
    const small = table();
    new DataView(small.buffer).setUint32(8, 1, true);
    expect(() => mergeFlashImage(boot, small, app)).toThrow(/undersized/);
    const enc = table();
    new DataView(enc.buffer).setUint32(28, 1, true);
    expect(() => mergeFlashImage(boot, enc, app)).toThrow(/encrypted/);
    const missing = table();
    missing[2] = 1;
    expect(() => mergeFlashImage(boot, missing, app)).toThrow(/app partition/);
    const overlapping = new Uint8Array(96);
    overlapping.set(table().slice(0, 32));
    const overlapView = new DataView(overlapping.buffer);
    overlapView.setUint16(32, 0x50aa, true);
    overlapping[34] = 1;
    overlapView.setUint32(36, 0x20000, true);
    overlapView.setUint32(40, 0x1000, true);
    overlapping.fill(0xff, 64);
    expect(() => mergeFlashImage(boot, overlapping, app)).toThrow(/overlapping partition/);
    const noTerminator = table().slice(0, 32);
    expect(() => mergeFlashImage(boot, noTerminator, app)).toThrow(/terminator/);
  });
});

// Opt in only when independent esptool and the separately generated, local
// artifacts exist. Missing oracle is a failure, never a substituted expected value.
// ESP32_IMAGE_TEST_DIR points to tools/esp32-browser-poc/image; the files are
// ignored test artifacts, not distributed fixtures. ESPTOOL_PYTHONPATH is optional.
const fixtureDir = process.env.ESP32_IMAGE_TEST_DIR;
describe.skipIf(!fixtureDir)('independent esptool oracle (explicit opt-in)', () => {
  it('matches two real independently compiled sketches and real asset merge byte-for-byte', () => {
    const dir = mkdtempSync(join(tmpdir(), 'esp32-image-test-'));
    const source = fixtureDir!;
    const run = (...args: string[]) => {
      const proc = spawnSync('python3', ['-m', 'esptool', '--chip', 'esp32', ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PYTHONPATH: process.env.ESPTOOL_PYTHONPATH ?? process.env.PYTHONPATH,
        },
      });
      if (proc.status !== 0)
        throw new Error(
          `independent esptool failed: ${proc.stdout}\n${proc.stderr}\n${proc.error ?? ''}`,
        );
    };
    try {
      let lastApp: Uint8Array = new Uint8Array();
      for (const name of ['.test-app.elf', 'serial-test.elf']) {
        const src = join(source, name),
          target = join(dir, 'oracle.bin');
        run(
          'elf2image',
          '--flash_mode',
          'dio',
          '--flash_freq',
          '40m',
          '--flash_size',
          '4MB',
          '--elf-sha256-offset',
          '0xb0',
          '-o',
          target,
          src,
        );
        lastApp = elf2image(readFileSync(src), { elfSha256Offset: 0xb0 });
        expect(Buffer.compare(Buffer.from(lastApp), readFileSync(target))).toBe(0);
      }
      const alternate = join(dir, 'alternate.bin'),
        serial = join(source, 'serial-test.elf');
      run(
        'elf2image',
        '--flash_mode',
        'qio',
        '--flash_freq',
        '80m',
        '--flash_size',
        '8MB',
        '-o',
        alternate,
        serial,
      );
      expect(
        Buffer.compare(
          Buffer.from(
            elf2image(readFileSync(serial), {
              flashMode: 'qio',
              flashFreq: '80m',
              flashSize: '8MB',
            }),
          ),
          readFileSync(alternate),
        ),
      ).toBe(0);
      const boot = join(source, 'bootloader_dio_40m.arduino-3.1.1.bin');
      const parts = join(source, 'huge_app.arduino-3.1.1.bin');
      const app = join(dir, 'app.bin'),
        target = join(dir, 'merged.bin');
      writeFileSync(app, lastApp);
      run(
        'merge_bin',
        '--fill-flash-size',
        '4MB',
        '-o',
        target,
        '0x1000',
        boot,
        '0x8000',
        parts,
        '0x10000',
        app,
      );
      expect(
        Buffer.compare(
          Buffer.from(mergeFlashImage(readFileSync(boot), readFileSync(parts), lastApp)),
          readFileSync(target),
        ),
      ).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
