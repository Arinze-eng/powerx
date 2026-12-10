/**
 * Experimental: download the ESP32 toolchain archive from a short-lived
 * presigned URL and store it in OPFS. Integrity-checked before and after
 * storage. Not a compiler; nothing is extracted or executed here.
 */
import axios from 'axios';
import sha256 from './vendor/js-sha256.js';
import { getApiBase } from '../../lib/apiBase';
import { compileAuthHeaders } from '../../lib/compileAuth';
import { ARCHIVE_BYTES, ARCHIVE_SHA256, openVerifiedExperimentalArchive } from './archiveImporter';

export interface BundleTicket {
  url: string;
  sha256: string;
  sizeBytes: number;
  expiresInSeconds: number;
}

export interface DownloadedBundle {
  storageName: string;
  entries: number;
}

const STORAGE_PREFIX = 'experimental-esp32-archive-';
const CHUNK_BYTES = 1024 * 1024;

/** Ask the backend for a presigned URL. Requires a signed-in, free-tier user. */
export async function fetchBundleTicket(): Promise<BundleTicket> {
  const url = `${getApiBase()}/compile/esp32-browser-bundle`;
  const resp = await axios.get<BundleTicket>(url, {
    headers: compileAuthHeaders(url),
    withCredentials: true,
    timeout: 30000,
  });
  const ticket = resp.data;
  // Pin the expected digest and size on the client. A server that changes
  // either must not be able to redirect the download to other bytes.
  if (ticket.sha256 !== ARCHIVE_SHA256) throw new Error('Bundle digest does not match this build');
  if (ticket.sizeBytes !== ARCHIVE_BYTES) throw new Error('Bundle size does not match this build');
  let parsed: URL;
  try {
    parsed = new URL(ticket.url);
  } catch {
    throw new Error('Bundle URL is invalid');
  }
  if (parsed.protocol !== 'https:') throw new Error('Bundle URL must use HTTPS');
  return ticket;
}

async function removeQuietly(root: FileSystemDirectoryHandle, name: string): Promise<void> {
  await root.removeEntry(name).catch(() => {});
}

/**
 * Stream the bundle into OPFS, hashing as it goes. On any mismatch the partial
 * file is removed. On success the stored copy is re-verified through
 * openVerifiedExperimentalArchive, which also validates the tar structure.
 */
export async function downloadExperimentalBundle(
  ticket: BundleTicket,
  enabled = false,
): Promise<DownloadedBundle> {
  if (enabled !== true) throw new Error('Experimental bundle download is disabled');
  if (!navigator.storage?.getDirectory) throw new Error('OPFS is unavailable; use a secure context');

  const res = await fetch(ticket.url, {
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
  });
  if (!res.ok || !res.body) throw new Error(`Bundle download failed (HTTP ${res.status})`);

  const root = await navigator.storage.getDirectory();
  const storageName = STORAGE_PREFIX + crypto.randomUUID() + '.tar';
  const handle = await root.getFileHandle(storageName, { create: true });
  let writer: FileSystemWritableFileStream | undefined;
  try {
    writer = await handle.createWritable();
    const hash = sha256.create();
    const reader = res.body.getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      total += value.length;
      if (total > ARCHIVE_BYTES) throw new Error('Bundle is larger than expected');
      // Hash the exact bytes written, in bounded pieces.
      for (let start = 0; start < value.length; start += CHUNK_BYTES) {
        const part = value.subarray(start, Math.min(value.length, start + CHUNK_BYTES));
        hash.update(part);
        await writer.write(part);
      }
    }
    if (total !== ARCHIVE_BYTES) throw new Error('Bundle size mismatch');
    if (hash.hex() !== ARCHIVE_SHA256) throw new Error('Bundle SHA-256 mismatch');
    await writer.close();
    writer = undefined;
  } catch (error) {
    if (writer) await writer.abort().catch(() => {});
    await removeQuietly(root, storageName);
    throw error;
  }

  try {
    const { entries } = await openVerifiedExperimentalArchive(storageName, true);
    return { storageName, entries };
  } catch (error) {
    await removeQuietly(root, storageName);
    throw error;
  }
}
