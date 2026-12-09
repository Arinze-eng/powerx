/*
Adapted from Kalo08 esp32-wasm-toolchain src/elf2image.js, commit
8d73d19f030305551d2db5f4fbec5733e0fe1ed9.

MIT License

Copyright (c) 2026 Kalo08

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

*/
// Adapted from MIT licensed Kalo08 esp32-wasm-toolchain src/elf2image.js.
// The upstream MIT license is reproduced above; restricted to classic ESP32.
// Experimental dependency-free classic ESP32 Arduino app ELF -> binary converter.
// For the supported release layout only. See README.md for strict limits and evidence.
// Usage: elf2image(elf, {flashMode:'dio', flashFreq:'40m', flashSize:'4MB', elfSha256Offset:0xb0})
//
// Image layout: 8-byte header, 16-byte extended header, then segments (address, length, data), padding,
// one XOR checksum byte at the end of a 16-byte row, and a SHA-256 of everything before it.
// Segments that live in flash (the MMU maps them in 64 KB pages) must sit at a file offset that has the
// same low 16 bits as their address, so RAM segments are used to fill the gap, split when too long.

const CHIPS = {
  esp32: {
    id: 0x0000,
    flash: [
      [0x3f400000, 0x3fc00000],
      [0x400d0000, 0x40400000],
    ],
  },
};
const FLASH_MODES = { qio: 0, qout: 1, dio: 2, dout: 3 };
const FLASH_FREQS = { '80m': 0xf, '40m': 0x0, '26m': 0x1, '20m': 0x2 };
const FLASH_SIZES = { '1MB': 0x00, '2MB': 0x10, '4MB': 0x20, '8MB': 0x30, '16MB': 0x40 };
const IMAGE_MAGIC = 0xe9,
  CHECKSUM_INIT = 0xef,
  ALIGN = 0x10000,
  SEG_HDR = 8;

// ---------- SHA-256 ----------
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256(data: Uint8Array): Uint8Array {
  if (!(data instanceof Uint8Array) || data.length > 64 * 1024 * 1024)
    throw new Error('invalid or oversized SHA-256 input');
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const n = data.length,
    padded = new Uint8Array(Math.ceil((n + 9) / 64) * 64);
  padded.set(data);
  padded[n] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, Math.floor(n / 0x20000000));
  dv.setUint32(padded.length - 4, (n << 3) >>> 0);
  const w = new Uint32Array(64);
  const rotr = (x: number, k: number) => (x >>> k) | (x << (32 - k));
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 =
        (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    H[0] += a;
    H[1] += b;
    H[2] += c;
    H[3] += d;
    H[4] += e;
    H[5] += f;
    H[6] += g;
    H[7] += h;
  }
  const out = new Uint8Array(32),
    ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, H[i]);
  return out;
}

// ---------- ELF32 little-endian: the sections that get loaded ----------
type Segment = { addr: number; data: Uint8Array };

function readElf(elf: Uint8Array): { entry: number; sections: Segment[] } {
  if (!(elf instanceof Uint8Array) || elf.byteLength > 64 * 1024 * 1024)
    throw new Error('invalid or oversized ELF');
  const dv = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
  if (elf.length < 52 || dv.getUint32(0, false) !== 0x7f454c46) throw new Error('not an ELF file');
  if (elf[4] !== 1 || elf[5] !== 1)
    throw new Error('expected a 32-bit little-endian ELF (Xtensa/RISC-V ESP32)');
  if (
    dv.getUint16(18, true) !== 94 ||
    dv.getUint16(16, true) !== 2 ||
    elf[6] !== 1 ||
    dv.getUint32(20, true) !== 1 ||
    dv.getUint16(40, true) < 52
  )
    throw new Error('expected executable Xtensa ELF');
  const entry = dv.getUint32(0x18, true),
    shoff = dv.getUint32(0x20, true);
  const shentsize = dv.getUint16(0x2e, true),
    shnum = dv.getUint16(0x30, true);
  if (!shnum || shoff < 52 || shentsize < 40 || shoff + shnum * shentsize > elf.length)
    throw new Error('invalid section table');
  const sections: Segment[] = [];
  let sectionBytes = 0;
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize;
    const type = dv.getUint32(o + 4, true),
      flags = dv.getUint32(o + 8, true);
    const addr = dv.getUint32(o + 12, true),
      offset = dv.getUint32(o + 16, true),
      size = dv.getUint32(o + 20, true);
    // NOBITS is intentionally omitted; the loader zeros those regions.
    if (flags & 2 && addr !== 0 && size > 0 && type !== 8) {
      if (type !== 1 && type !== 14 && type !== 15)
        throw new Error('unsupported allocated section type');
      if (offset + size > elf.length || addr + size > 0x100000000)
        throw new Error('section exceeds ELF/address space');
      sectionBytes += size;
      if (sectionBytes > 16 * 1024 * 1024 || sections.length >= 1024)
        throw new Error('ELF sections too large or numerous');
      sections.push({ addr, data: elf.subarray(offset, offset + size) });
    }
  }
  if (!sections.length) throw new Error('no loadable sections');
  sections.sort((a, b) => a.addr - b.addr);
  for (let i = 1; i < sections.length; i++)
    if (sections[i - 1].addr + sections[i - 1].data.length > sections[i].addr)
      throw new Error('overlapping ELF sections');
  return { entry, sections };
}

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const o = new Uint8Array(a.length + b.length);
  o.set(a);
  o.set(b, a.length);
  return o;
};
const pad4 = (d: Uint8Array): Uint8Array =>
  d.length % 4 ? concat(d, new Uint8Array(4 - (d.length % 4))) : d;

function mergeAdjacent(segs: Segment[]): Segment[] {
  const out: Segment[] = [];
  for (let i = 0; i < segs.length; ) {
    const start = i;
    let length = segs[i++].data.length;
    while (i < segs.length && segs[start].addr + length === segs[i].addr)
      length += segs[i++].data.length;
    if (i === start + 1) {
      out.push({ ...segs[start] });
      continue;
    }
    const data = new Uint8Array(length);
    let offset = 0;
    for (let j = start; j < i; j++) {
      data.set(segs[j].data, offset);
      offset += segs[j].data.length;
    }
    out.push({ addr: segs[start].addr, data });
  }
  return out;
}

export type ImageOptions = {
  chip?: 'esp32';
  flashMode?: 'qio' | 'qout' | 'dio' | 'dout';
  flashFreq?: '80m' | '40m' | '26m' | '20m';
  flashSize?: '1MB' | '2MB' | '4MB' | '8MB' | '16MB';
  elfSha256Offset?: number;
};
/**
 * Converts the narrowly supported unsigned Arduino classic-ESP32 app ELF into an
 * app image (not a whole flash image). Does not authenticate firmware or prove it
 * will boot; ELF checks are bounded, not a complete adversarial ELF verifier.
 * Only fixed 64KiB MMU pages, the standard app descriptor and the standard
 * optional ELF digest at 0xb0 are supported. No bootloaders, secure boot,
 * encryption, signing, alternate chips or custom layouts. Not for hardware
 * flashing without independent review and compatible build assets.
 */
export function elf2image(elfBytes: Uint8Array, opts: ImageOptions = {}): Uint8Array {
  if (opts.chip !== undefined && opts.chip !== 'esp32')
    throw new Error('only classic esp32 supported');
  const chip = CHIPS.esp32;
  if (!chip) throw new Error('unknown chip: ' + opts.chip);
  const modeKey = opts.flashMode ?? 'dio',
    freqKey = opts.flashFreq ?? '40m',
    sizeKey = opts.flashSize ?? '4MB';
  if (
    !Object.hasOwn(FLASH_MODES, modeKey) ||
    !Object.hasOwn(FLASH_FREQS, freqKey) ||
    !Object.hasOwn(FLASH_SIZES, sizeKey)
  )
    throw new Error('bad flash mode, frequency or size');
  const mode = FLASH_MODES[modeKey],
    freq = FLASH_FREQS[freqKey],
    size = FLASH_SIZES[sizeKey];
  const isFlash = (a: number) => chip.flash.some(([lo, hi]) => a >= lo && a < hi);

  const { entry, sections } = readElf(elfBytes);
  // This converter intentionally accepts only the known classic ESP32 app memory map.
  const memory = [
    [0x3f400000, 0x3fc00000],
    [0x3ff80000, 0x40000000],
    [0x40070000, 0x400c0000],
    [0x400d0000, 0x40400000],
    [0x50000000, 0x50002000],
  ];
  for (const s of sections) {
    if (s.addr % 4 !== 0) throw new Error('unaligned section address');
    const end = s.addr + Math.ceil(s.data.length / 4) * 4;
    if (!memory.some(([lo, hi]) => s.addr >= lo && end <= hi))
      throw new Error('unsupported section memory range');
  }
  if (
    !sections.some(
      (s) =>
        s.addr === 0x3f400020 &&
        s.data.length >= 256 &&
        s.data[0] === 0x32 &&
        s.data[1] === 0x54 &&
        s.data[2] === 0xcd &&
        s.data[3] === 0xab,
    )
  )
    throw new Error('unsupported ELF: expected ESP32 app descriptor at 0x3f400020');
  sections.sort((a, b) => a.addr - b.addr);
  for (const s of sections) s.data = pad4(s.data);
  for (let i = 1; i < sections.length; i++) {
    if (sections[i - 1].addr + sections[i - 1].data.length > sections[i].addr)
      throw new Error('overlapping padded ELF sections');
  }
  const flashSegs = mergeAdjacent(sections.filter((s) => isFlash(s.addr)));
  const ramSegs = mergeAdjacent(sections.filter((s) => !isFlash(s.addr)));

  const parts: (Segment & { at: number })[] = []; // written segments, in file order
  let pos = 8 + 16; // after the two headers
  const emit = (addr: number, data: Uint8Array) => {
    if (parts.length >= 16) throw new Error('too many image segments for ESP32 bootloader');
    parts.push({ addr, data, at: pos + SEG_HDR });
    pos += SEG_HDR + data.length;
  };

  while (flashSegs.length) {
    const f = flashSegs[0];
    if ((pos + SEG_HDR) % ALIGN === f.addr % ALIGN) {
      // ESP-IDF's bootloader skips the last MMU page of a flash segment that ends < 0x24 bytes into it
      const rem = (pos + SEG_HDR + f.data.length) % ALIGN;
      if (rem < 0x24) f.data = concat(f.data, new Uint8Array(0x24 - rem));
      emit(f.addr, f.data);
      flashSegs.shift();
      continue;
    }
    // bytes of filler (one segment header plus data) that bring the next flash segment onto its alignment
    let n = ((f.addr % ALIGN) - pos - 2 * SEG_HDR) % ALIGN;
    if (n < 0) n += ALIGN;
    if (n === 0) n = ALIGN;
    if (ramSegs.length && n > SEG_HDR) {
      const r = ramSegs[0];
      if (r.data.length > n) {
        emit(r.addr, r.data.slice(0, n));
        ramSegs[0] = { addr: r.addr + n, data: r.data.slice(n) };
      } else {
        emit(r.addr, r.data);
        ramSegs.shift();
      }
    } else emit(0, new Uint8Array(n));
  }
  for (const r of ramSegs) emit(r.addr, r.data);

  if (!parts[0] || parts[0].addr !== 0x3f400020 || parts[0].at !== 0x20)
    throw new Error('unsupported app descriptor image position');
  // zero padding up to the last byte of a 16-byte row, which holds the checksum; then 32 bytes of SHA-256
  const padLen = 15 - (pos % 16);
  const total = pos + padLen + 1 + 32;
  const img = new Uint8Array(total),
    dv = new DataView(img.buffer);
  img[0] = IMAGE_MAGIC;
  img[1] = parts.length;
  img[2] = mode;
  img[3] = size | freq;
  dv.setUint32(4, entry, true);
  img[8] = 0xee; // WP pin: disabled
  dv.setUint16(12, chip.id, true); // chip id
  dv.setUint16(17, 0xffff, true); // max chip revision
  img[23] = 1; // a SHA-256 digest follows the checksum
  for (const p of parts) {
    dv.setUint32(p.at - 8, p.addr, true);
    dv.setUint32(p.at - 4, p.data.length, true);
    img.set(p.data, p.at);
  }
  if (opts.elfSha256Offset !== undefined) {
    if (
      opts.elfSha256Offset !== 0xb0 ||
      !parts.some(
        (p) => opts.elfSha256Offset! >= p.at && opts.elfSha256Offset! + 32 <= p.at + p.data.length,
      )
    )
      throw new Error('ELF SHA offset not within a segment');
    if (img.subarray(opts.elfSha256Offset, opts.elfSha256Offset + 32).some((b) => b !== 0))
      throw new Error('ELF SHA offset is not zero-filled');
    img.set(sha256(elfBytes), opts.elfSha256Offset);
  } // app descriptor
  let sum = CHECKSUM_INIT;
  for (const p of parts) for (let i = 0; i < p.data.length; i++) sum ^= img[p.at + i];
  img[pos + padLen] = sum;
  img.set(sha256(img.subarray(0, pos + padLen + 1)), pos + padLen + 1);
  return img;
}

/**
 * Experimental raw-flash assembly, NOT asset authentication or firmware validation.
 * Assets must come from the exact compatible SDK/build configuration. The partition
 * table MD5, bootloader provenance and signatures are not verified. No encryption,
 * secure boot, custom table offset or alternate app slot is supported. Do not flash
 * hardware based on these checks. ESP32 QEMU needs the full returned flash size.
 */
export function mergeFlashImage(
  bootloader: Uint8Array,
  partitions: Uint8Array,
  app: Uint8Array,
  flashBytes: number = 4 * 1024 * 1024,
): Uint8Array {
  if (![2, 4, 8, 16].map((n) => n * 1024 * 1024).includes(flashBytes))
    throw new Error('unsupported QEMU flash size');
  const entries = [
    { name: 'bootloader', offset: 0x1000, data: bootloader },
    { name: 'partitions', offset: 0x8000, data: partitions },
    { name: 'app', offset: 0x10000, data: app },
  ];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!(e.data instanceof Uint8Array) || !e.data.length) throw new Error('missing ' + e.name);
    const end = e.offset + e.data.length;
    if (end > flashBytes || (i < entries.length - 1 && end > entries[i + 1].offset))
      throw new Error(e.name + ' overlaps or exceeds flash');
  }
  if (
    bootloader.length < 24 ||
    app.length < 24 ||
    bootloader[0] !== 0xe9 ||
    app[0] !== 0xe9 ||
    partitions[0] !== 0xaa ||
    partitions[1] !== 0x50
  )
    throw new Error('invalid image magic');
  const sizes: Record<number, number> = { 0: 1, 1: 2, 2: 4, 3: 8, 4: 16 };
  if (
    sizes[bootloader[3] >>> 4] * 1024 * 1024 !== flashBytes ||
    bootloader[3] !== app[3] ||
    bootloader[2] !== app[2]
  )
    throw new Error('flash header configuration mismatch');
  if (bootloader[12] !== 0 || bootloader[13] !== 0 || app[12] !== 0 || app[13] !== 0)
    throw new Error('expected classic ESP32 images');
  const table = new DataView(partitions.buffer, partitions.byteOffset, partitions.byteLength);
  const ranges: { start: number; end: number }[] = [];
  let appSlot = false,
    terminated = false;
  for (let pos = 0; pos + 32 <= partitions.length; pos += 32) {
    const magic = table.getUint16(pos, true);
    if (magic === 0xffff || magic === 0xebeb) {
      terminated = true;
      break;
    }
    if (magic !== 0x50aa) throw new Error('invalid partition table entry');
    const type = partitions[pos + 2],
      subtype = partitions[pos + 3];
    const start = table.getUint32(pos + 4, true),
      length = table.getUint32(pos + 8, true);
    const flags = table.getUint32(pos + 28, true),
      end = start + length;
    if (
      !length ||
      start < 0x9000 ||
      end > flashBytes ||
      ranges.some((r) => start < r.end && r.start < end)
    )
      throw new Error('invalid or overlapping partition');
    if (type === 0 && start === 0x10000 && (subtype === 0 || subtype === 0x10)) {
      if (flags & 1 || app.length > length)
        throw new Error('encrypted or undersized app partition');
      appSlot = true;
    }
    ranges.push({ start, end });
  }
  if (!terminated || !appSlot)
    throw new Error('missing supported app partition or table terminator');
  const out = new Uint8Array(flashBytes);
  out.fill(0xff);
  for (const e of entries) out.set(e.data, e.offset);
  return out;
}
