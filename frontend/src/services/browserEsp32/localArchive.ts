/* Experimental: read an independently supplied, pinned archive locally. */
import sha256 from './vendor/js-sha256.js';
import { validateArchive } from './archiveValidation';

const SIZE = 192747520;
const DIGEST = 'ce2bdd62c0a0bde5876b941679ec6c626e0b54de28e1e7bdbeddc34220aad5e1';
const BLOCK = 512;
const CHUNK = 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

function stringField(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end));
}
function canonicalPath(path: string): string {
  if (!path || path.startsWith('/') || /[\\%?#:\x00-\x1f\x7f]/.test(path)) throw Error('Unsafe archive path');
  const segments = path.split('/');
  if (segments.some((p) => p === '..')) throw Error('Unsafe archive path');
  return segments.filter((p) => p && p !== '.').join('/');
}

/**
 * The digest pins the inspected bytes, not their provenance or legal status.
 * No archive JS or WASM is accessed until the entire snapshot hashes correctly
 * and its tar structure passes validation. Each entry remains a Blob slice.
 */
export async function openPinnedLocalArchive(blob: Blob): Promise<{ get(path: string): Blob }> {
  if (!(blob instanceof Blob) || blob.size !== SIZE) throw Error('Unexpected experimental compiler archive size');
  const hash = sha256.create();
  for (let start = 0; start < blob.size; start += CHUNK) {
    const end = Math.min(blob.size, start + CHUNK);
    const bytes = new Uint8Array(await blob.slice(start, end).arrayBuffer());
    if (bytes.byteLength !== end - start) throw Error('Compiler archive changed or was truncated');
    hash.update(bytes);
  }
  if (hash.hex() !== DIGEST) throw Error('Compiler archive SHA-256 mismatch');
  await validateArchive(blob);
  const entries = new Map<string, Blob>();
  let pos = 0;
  let pendingLongName: string | undefined;
  while (pos + BLOCK <= blob.size) {
    const header = new Uint8Array(await blob.slice(pos, pos + BLOCK).arrayBuffer());
    if (header.every((b) => b === 0)) break;
    pos += BLOCK;
    const sizeString = stringField(header.subarray(124, 136)).trim();
    const size = parseInt(sizeString, 8);
    if (!Number.isSafeInteger(size) || size < 0 || pos + size > blob.size) throw Error('Invalid archive entry');
    const type = header[156];
    let name = stringField(header.subarray(0, 100));
    const prefix = stringField(header.subarray(345, 500));
    if (prefix) name = `${prefix}/${name}`;
    if (type === 76) {
      pendingLongName = stringField(new Uint8Array(await blob.slice(pos, pos + size).arrayBuffer()));
    } else {
      name = canonicalPath(pendingLongName ?? name);
      pendingLongName = undefined;
      if (type === 0 || type === 48) {
        if (entries.has(name)) throw Error('Duplicate archive entry');
        entries.set(name, blob.slice(pos, pos + size));
      }
    }
    pos += Math.ceil(size / BLOCK) * BLOCK;
  }
  return { get(path: string) {
    const name = canonicalPath(path);
    const entry = entries.get(name);
    if (!entry) throw Error(`Experimental compiler asset unavailable: ${name}`);
    return entry;
  }};
}
