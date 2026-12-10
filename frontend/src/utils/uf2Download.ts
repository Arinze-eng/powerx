/**
 * UF2 download helpers for RP2040 / RP2350 boards.
 *
 * Every Pico-family board ships a bootloader that mounts as a USB drive
 * (RPI-RP2 on RP2040, RP2350 on RP2350) when BOOTSEL is held at plug-in;
 * dropping a .uf2 on that drive programs the chip. That path needs no
 * driver, no Web Serial and no WebUSB, so it is the one route that works
 * in every browser. The compile endpoint returns the .uf2 picotool built
 * (`CompileResult.uf2_content`; the flash dialog asks for a build for real
 * hardware, see utils/boardCompile.ts hardwareBuildDiffers); these helpers
 * turn it into a file the user can save.
 */

import { BOARD_KIND_FQBN } from '../types/board';

/** Whether arduino-cli programs this FQBN with a .uf2 (the rp2040 core). */
export function fqbnUsesUf2(fqbn: string | null | undefined): boolean {
  return !!fqbn && fqbn.startsWith('rp2040:rp2040:');
}

/** Whether boards of this kind produce a .uf2 the user can copy by hand. */
export function boardKindHasUf2(boardKind: string): boolean {
  return fqbnUsesUf2((BOARD_KIND_FQBN as Record<string, string | null>)[boardKind]);
}

/** Decode the base64 the compile endpoint returns. */
export function base64ToBytes(b64: string): Uint8Array {
  const raw = atob(b64.replace(/\s+/g, ''));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * A safe file name for the download: the project (or board) name with
 * anything outside [A-Za-z0-9._-] folded to '-', plus the .uf2 extension.
 */
export function uf2FileName(base: string | null | undefined, fallback: string): string {
  const stem = (base && base.trim()) || fallback;
  const safe = stem.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || fallback;
  return `${safe}.uf2`;
}

/**
 * Hand the .uf2 to the browser as a download. Uses a transient object URL
 * on an anchor click; the URL is revoked once the click has been dispatched.
 */
export function downloadUf2(uf2Base64: string, fileName: string): void {
  const bytes = base64ToBytes(uf2Base64);
  // base64ToBytes allocates its own ArrayBuffer, so the whole buffer IS
  // the file (a Uint8Array<ArrayBufferLike> is not a BlobPart to TS 5.7+).
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke on the next tick: some browsers start the download after the
  // click handler returns and need the URL alive until then.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── File System Access: write the .uf2 onto the BOOTSEL drive ─────────────
//
// The bootloader's drive is a plain USB mass-storage volume, so a browser
// with the File System Access API (Chromium) can write the file there
// itself: no driver, no WebUSB claim. It is the route that still works for
// an RP2040 on Windows before WinUSB is installed, and it costs the user a
// directory picker instead of a file manager.

type DirectoryPicker = (options?: { mode?: 'read' | 'readwrite'; id?: string }) => Promise<FileSystemDirectoryHandle>;

function directoryPicker(): DirectoryPicker | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { showDirectoryPicker?: DirectoryPicker };
  return typeof w.showDirectoryPicker === 'function' ? w.showDirectoryPicker.bind(window) : null;
}

/** Whether this browser can write to the drive directly. */
export function canSaveToDrive(): boolean {
  return directoryPicker() !== null;
}

/** Thrown when the picked folder is not a BOOTSEL drive. */
export class NotBootselDriveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotBootselDriveError';
  }
}

/** No output file was opened because the proposed name already exists. */
export class Uf2DestinationExistsError extends Error {
  constructor(fileName: string) {
    super(`A file named "${fileName}" already exists on the selected drive. No write was started.`);
    this.name = 'Uf2DestinationExistsError';
  }
}

/** Ask for the drive directly from a user gesture, before any async compilation. */
export async function pickBootselDrive(
  pick: DirectoryPicker | null = directoryPicker(),
): Promise<FileSystemDirectoryHandle> {
  if (!pick) throw new Error('This browser cannot write to the drive directly.');
  const dir = await pick({ mode: 'readwrite', id: 'velxio-bootsel' });
  try {
    await dir.getFileHandle('INFO_UF2.TXT');
  } catch (err) {
    if (!(err instanceof DOMException && err.name === 'NotFoundError')) throw err;
    throw new NotBootselDriveError(
      `"${dir.name}" has no INFO_UF2.TXT. Pick the RPI-RP2 or RP2350 drive.`,
    );
  }
  return dir;
}

/** Bound a browser filesystem operation. A timeout does not cancel the OS I/O. */
async function boundedIo<T>(operation: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Filesystem operation timed out')), ms); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

/** Write a byte snapshot to an already user-selected drive. An error on close
 * is uncertain, not proof of success: the board may have rebooted or the
 * write may have failed. This helper does not validate the UF2 contents or
 * authenticate the selected drive; callers must do both checks they can. */
export async function writeUf2BytesToDrive(
  dir: FileSystemDirectoryHandle,
  input: Uint8Array,
  fileName: string,
): Promise<{ drive: string }> {
  if (!(input instanceof Uint8Array) || input.length === 0) throw new Error('No firmware bytes to write.');
  if (!/^[A-Za-z0-9._-]+\.uf2$/i.test(fileName)) throw new Error('Invalid firmware filename.');
  // Take a separate snapshot before any awaits, so the file we write cannot
  // be changed by a caller while the destination is being checked.
  const bytes = new Uint8Array(input);
  // Recheck after the user has selected and confirmed the destination. The
  // marker is only a guard against mistakes, not device authentication.
  try {
    await dir.getFileHandle('INFO_UF2.TXT');
  } catch (err) {
    if (!(err instanceof DOMException && err.name === 'NotFoundError')) throw err;
    throw new NotBootselDriveError('The selected drive no longer has INFO_UF2.TXT.');
  }
  // A selected directory is not proof of a genuine device: a normal folder
  // can contain INFO_UF2.TXT too. Do not intentionally replace an existing
  // file. The API has no atomic exclusive-create operation, so the picker
  // must still be used only on the user's chosen BOOTSEL volume.
  try {
    await dir.getFileHandle(fileName);
    throw new Uf2DestinationExistsError(fileName);
  } catch (err) {
    if (!(err instanceof DOMException && err.name === 'NotFoundError')) throw err;
  }
  const handle = await dir.getFileHandle(fileName, { create: true });
  const writable = await handle.createWritable();
  try {
    await boundedIo(writable.write(bytes.buffer as ArrayBuffer), 120_000);
  } catch {
    // Abort is best effort and bounded: a timed-out write may still be active.
    try { await boundedIo(writable.abort(), 2000); } catch { /* device may have disconnected */ }
    throw new Error('The write failed or timed out and may still be in progress. The board may be partially programmed; disconnect it and use a fresh BOOTSEL session before retrying.');
  }
  try {
    await boundedIo(writable.close(), 120_000);
  } catch {
    throw new Error('The write could not be confirmed and may still be in progress. The board may have rebooted, disconnected or encountered another error; disconnect and verify it before retrying.');
  }
  return { drive: dir.name };
}

/** Decode a base64 firmware image and write it to an already selected drive. */
export async function writeUf2ToDrive(
  dir: FileSystemDirectoryHandle,
  uf2Base64: string,
  fileName: string,
): Promise<{ drive: string }> {
  return writeUf2BytesToDrive(dir, base64ToBytes(uf2Base64), fileName);
}

/** Pick and write immediately. Call from a user gesture. */
export async function saveUf2ToDrive(
  uf2Base64: string,
  fileName: string,
  pick: DirectoryPicker | null = directoryPicker(),
): Promise<{ drive: string }> {
  return writeUf2ToDrive(await pickBootselDrive(pick), uf2Base64, fileName);
}
