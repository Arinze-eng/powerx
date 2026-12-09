/** Internal strict tar validator; never executes or extracts archive contents. */
const BLOCK = 512;
const MAX_ENTRIES = 10000;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_NAME_BYTES = 4096;
const MAX_TOTAL_NAME_BYTES = 256 * 1024;
const MAX_DEPTH = 64;
const MAX_ARCHIVE_BYTES = 192747520;
const decoder = new TextDecoder('utf-8', { fatal: true });

async function read(blob: Blob, start: number, length: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(await blob.slice(start, start + length).arrayBuffer());
  if (bytes.length !== length) throw new Error('Truncated tar');
  return bytes;
}

function field(data: Uint8Array): string {
  const nul = data.indexOf(0);
  if (nul >= 0 && data.subarray(nul).some((b) => b !== 0)) throw new Error('Malformed tar string');
  return decoder.decode(nul < 0 ? data : data.subarray(0, nul));
}
function octal(data: Uint8Array): number {
  const s = decoder.decode(data);
  // Do not silently ignore garbage following a NUL (different tar readers disagree).
  if (!/^[ \0]*[0-7]+[ \0]*$/.test(s)) throw new Error('Malformed tar number');
  const n = parseInt(s, 8);
  if (!Number.isSafeInteger(n)) throw new Error('Oversized tar number');
  return n;
}
function pathName(value: string): string {
  if (!value || value.startsWith('/') || /[\\:\x00-\x1f\x7f]/.test(value)) throw new Error('Unsafe tar path');
  const parts = value.split('/');
  if (parts.length > MAX_DEPTH || parts.includes('..') || parts.slice(0, -1).includes('')) throw new Error('Unsafe tar path');
  const name = parts.filter((p) => p !== '.' && p !== '').join('/');
  if (new TextEncoder().encode(name).length > MAX_NAME_BYTES) throw new Error('Oversized tar path');
  return name;
}

/** Accepts GNU long names but rejects links, extensions, duplicate and ambiguous paths. */
export async function validateArchive(blob: Blob): Promise<{ entries: number }> {
  if (blob.size > MAX_ARCHIVE_BYTES || blob.size % BLOCK) throw new Error('Malformed tar length');
  let offset = 0, entries = 0, totalNameBytes = 0, longName: string | undefined;
  const paths = new Map<string, 'file' | 'directory'>();
  const parents = new Set<string>();
  while (offset + BLOCK <= blob.size) {
    const h = await read(blob, offset, BLOCK);
    offset += BLOCK;
    if (h.every((b) => b === 0)) {
      if (longName !== undefined || offset + BLOCK > blob.size) throw new Error('Malformed tar ending');
      // Require two zero blocks, and only zero padding thereafter, in bounded chunks.
      while (offset < blob.size) {
        const n = Math.min(1024 * 1024, blob.size - offset);
        if ((await read(blob, offset, n)).some((b) => b !== 0)) throw new Error('Malformed tar ending');
        offset += n;
      }
      return { entries };
    }
    const expected = octal(h.subarray(148, 156));
    const sum = h.reduce((v, b, i) => v + (i >= 148 && i < 156 ? 32 : b), 0);
    if (sum !== expected) throw new Error('Invalid tar checksum');
    const magic = field(h.subarray(257, 263));
    const version = h.subarray(263, 265);
    const gnu = magic === 'ustar ' && version[0] === 32 && version[1] === 0;
    const posix = magic === 'ustar' && version[0] === 48 && version[1] === 48;
    if (!gnu && !posix) throw new Error('Unsupported tar format');
    for (const [start, end] of [[100, 108], [108, 116], [116, 124], [136, 148]]) octal(h.subarray(start, end));
    if (field(h.subarray(157, 257))) throw new Error('Unsupported tar link');
    const size = octal(h.subarray(124, 136));
    const type = h[156];
    if (size > MAX_ENTRY_BYTES || offset + Math.ceil(size / BLOCK) * BLOCK > blob.size) throw new Error('Oversized or truncated tar entry');
    const name = field(h.subarray(0, 100));
    // GNU uses this area for other metadata, not the POSIX prefix.
    const prefix = posix ? field(h.subarray(345, 500)) : '';
    const headerName = prefix ? `${prefix}/${name}` : name;
    pathName(headerName);
    if (type === 76) { // GNU LongLink, followed by one regular entry.
      if (longName !== undefined || !size || size > MAX_NAME_BYTES + 1) throw new Error('Malformed GNU long name');
      pathName(headerName);
      const value = await read(blob, offset, size);
      if (value[value.length - 1] !== 0) throw new Error('Malformed GNU long name');
      longName = field(value);
      pathName(longName);
    } else {
      if (type !== 0 && type !== 48 && type !== 53) throw new Error('Unsupported tar entry type');
      const nameToUse = longName ?? headerName;
      longName = undefined;
      const clean = pathName(nameToUse);
      totalNameBytes += new TextEncoder().encode(clean).length;
      if (totalNameBytes > MAX_TOTAL_NAME_BYTES) throw new Error('Too many tar path bytes');
      const directory = type === 53;
      if (!directory && nameToUse.endsWith('/')) throw new Error('Malformed tar file path');
      if (directory && size !== 0) throw new Error('Malformed tar directory');
      if (!clean && !directory) throw new Error('Invalid root entry');
      if (paths.has(clean)) throw new Error('Duplicate tar path');
      const components = clean.split('/');
      for (let i = 1; i < components.length; i++) {
        const parent = components.slice(0, i).join('/');
        if (paths.get(parent) === 'file') throw new Error('Tar path beneath a file');
        parents.add(parent);
      }
      if (!directory && parents.has(clean)) throw new Error('Tar file replaces a directory');
      paths.set(clean, directory ? 'directory' : 'file');
      if (++entries > MAX_ENTRIES) throw new Error('Too many tar entries');
    }
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (padded > size && (await read(blob, offset + size, padded - size)).some((b) => b !== 0)) {
      throw new Error('Malformed tar padding');
    }
    offset += padded;
  }
  throw new Error('Missing tar ending');
}
