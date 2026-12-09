/** Standalone experimental archive storage. Not a compiler or an asset loader. */
import sha256 from './vendor/js-sha256.js';
import { validateArchive } from './archiveValidation';

export const ARCHIVE_BYTES = 192747520;
export const ARCHIVE_SHA256 = 'ce2bdd62c0a0bde5876b941679ec6c626e0b54de28e1e7bdbeddc34220aad5e1';
const CHUNK_BYTES = 1024 * 1024;
const STORAGE_PREFIX = 'experimental-esp32-archive-';

async function hashFile(file: File): Promise<string> {
  const hash = sha256.create();
  for (let start = 0; start < file.size; start += CHUNK_BYTES) {
    const end = Math.min(file.size, start + CHUNK_BYTES);
    const chunk = new Uint8Array(await file.slice(start, end).arrayBuffer());
    if (chunk.length !== end - start) throw new Error('Archive changed or was truncated');
    hash.update(chunk);
  }
  return hash.hex();
}

/**
 * Explicitly opted-in caller supplies a user-selected File. Bytes remain local.
 * Returns an opaque OPFS filename, not an executable or trusted manifest.
 * No persistence is attempted until both integrity and tar structure pass.
 */
export async function importExperimentalArchive(file: File, enabled = false): Promise<{ storageName: string; entries: number }> {
  if (enabled !== true) throw new Error('Experimental archive import is disabled');
  if (!(file instanceof File)) throw new Error('Select a local File');
  if (file.size !== ARCHIVE_BYTES) throw new Error('Unexpected archive size');
  if (await hashFile(file) !== ARCHIVE_SHA256) throw new Error('Archive SHA-256 mismatch');
  const { entries } = await validateArchive(file);
  if (!navigator.storage?.getDirectory) throw new Error('OPFS is unavailable; use a secure context');

  const root = await navigator.storage.getDirectory();
  const storageName = STORAGE_PREFIX + crypto.randomUUID() + '.tar';
  let created = false;
  let writer: FileSystemWritableFileStream | undefined;
  try {
    const handle = await root.getFileHandle(storageName, { create: true });
    created = true;
    writer = await handle.createWritable();
    // Hash again before commit to guard against a file changing between passes.
    const hash = sha256.create();
    for (let start = 0; start < file.size; start += CHUNK_BYTES) {
      const end = Math.min(file.size, start + CHUNK_BYTES);
      const chunk = new Uint8Array(await file.slice(start, end).arrayBuffer());
      if (chunk.length !== end - start) throw new Error('Archive changed or was truncated');
      hash.update(chunk);
      await writer.write(chunk);
    }
    if (hash.hex() !== ARCHIVE_SHA256) throw new Error('Archive changed during import');
    await writer.close();
    writer = undefined;
    return { storageName, entries };
  } catch (error) {
    if (writer) await writer.abort().catch(() => {});
    if (created) await root.removeEntry(storageName).catch(() => {});
    throw error;
  }
}

function checkStorageName(storageName: string): void {
  if (!/^experimental-esp32-archive-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tar$/.test(storageName)) throw new Error('Invalid storage name');
}

/** Re-verify persisted bytes on each use. The returned File is the exact snapshot
 * verified, not the mutable handle. This does not parse, extract or execute assets. */
export async function openVerifiedExperimentalArchive(storageName: string, enabled = false): Promise<{ file: File; entries: number }> {
  if (enabled !== true) throw new Error('Experimental archive import is disabled');
  checkStorageName(storageName);
  if (!navigator.storage?.getDirectory) throw new Error('OPFS is unavailable; use a secure context');
  const root = await navigator.storage.getDirectory();
  const file = await (await root.getFileHandle(storageName)).getFile();
  if (file.size !== ARCHIVE_BYTES) throw new Error('Unexpected archive size');
  if (await hashFile(file) !== ARCHIVE_SHA256) throw new Error('Archive SHA-256 mismatch');
  const { entries } = await validateArchive(file);
  return { file, entries };
}

/** Remove only an archive created by this experiment. */
export async function removeExperimentalArchive(storageName: string): Promise<void> {
  checkStorageName(storageName);
  if (!navigator.storage?.getDirectory) throw new Error('OPFS is unavailable; use a secure context');
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(storageName);
}
