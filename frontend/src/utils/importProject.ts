/**
 * Unified project import dispatcher.
 *
 * Velxio accepts two on-disk project formats:
 *
 *   - `.vlx`  — Velxio's native single-file JSON (boards + components + wires +
 *               file groups, optionally multi-board).  Handled by importVlxFile,
 *               which writes directly into the simulator + editor stores.
 *
 *   - `.zip`  — Wokwi-compatible bundle (diagram.json + sketch.ino + headers +
 *               libraries.txt).  Handled by importFromWokwiZip, which returns a
 *               structured payload that callers apply to the stores themselves
 *               (so the toolbar can also pop the "install missing libraries"
 *               modal afterwards).
 *
 * Both UI entry points (the toolbar "Import" button and the file-explorer
 * "Open project" button) route through this dispatcher so the user sees the
 * same behaviour regardless of which button they click — and so we have ONE
 * place to extend if a third format ever shows up.
 */

import { importVlxFile, VlxParseError } from './vlxFile';
import { importFromWokwiZip } from './wokwiZip';
import type { ImportResult } from './wokwiZip';

/**
 * Common result shape: `kind` tells callers which path ran, so they can
 * react appropriately (e.g. only the zip path needs the library-install
 * modal — the .vlx format inlines library state).
 */
export type ProjectImportResult =
  | { kind: 'vlx' }
  // Derived from ImportResult rather than restated. The zip branch used to
  // hand-copy a four-literal board union that the importer also declared, so
  // the two could disagree — and widening one without the other is a compile
  // error nobody would connect to a lost board (#268).
  | ({ kind: 'zip' } & ImportResult);

/** First bytes of the file, used to sniff the format when the name lies. */
async function readHeadBytes(file: File, count: number): Promise<Uint8Array> {
  try {
    const buf = await file.slice(0, count).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return new Uint8Array(0);
  }
}

/**
 * Work out what `file` actually is, without trusting its name or MIME type.
 *
 * The extension is checked first because it is cheap and right almost
 * everywhere. The fallbacks exist because mobile pickers routinely hand us a
 * file whose metadata does not match its contents:
 *
 *   - Android's DocumentsProvider implementations (Downloads, Drive, and some
 *     third-party file managers) can return a `name` with the extension
 *     stripped and an empty `type`. Rejecting on the name alone told those
 *     users their perfectly valid project was "an unsupported file".
 *   - iOS Files reports a downloaded `.vlx` as `application/octet-stream`
 *     because the OS has no UTI registered for the extension, so a MIME check
 *     cannot identify it either.
 *
 * So when the name is inconclusive we look at the bytes: a zip starts with
 * `PK`, and a `.vlx` is JSON carrying `"format": "velxio-project"`.
 */
async function detectProjectFormat(file: File): Promise<'vlx' | 'zip' | 'unknown'> {
  const lower = (file.name || '').toLowerCase();
  if (lower.endsWith('.vlx')) return 'vlx';
  if (lower.endsWith('.zip')) return 'zip';

  const head = await readHeadBytes(file, 4);
  // "PK\x03\x04" — also matches the empty-archive and spanned signatures.
  if (head[0] === 0x50 && head[1] === 0x4b) return 'zip';

  let text = '';
  try {
    text = await file.text();
  } catch {
    // Fall through to the MIME hint below.
  }
  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { format?: unknown };
      if (parsed && parsed.format === 'velxio-project') return 'vlx';
    } catch {
      // A truncated or renamed JSON file is not our format; keep looking.
    }
  }

  // Last resort: the browser's own guess. Only trusted once the byte-level
  // checks came up empty, so a mislabelled zip is never parsed as JSON.
  if (file.type === 'application/json' && !text.toLowerCase().includes('<html')) return 'vlx';

  return 'unknown';
}

/**
 * Detect the format and dispatch to the right loader. Returns the loader's
 * result so callers can chain UI behaviour (e.g. show the install-libraries
 * modal for zips). Throws when the format is unrecognised or the loader
 * fails — callers should catch and surface to the user.
 *
 * Note: `.vlx` loads itself directly into the stores; `.zip` returns a
 * payload that the caller must apply (we keep that asymmetry so the toolbar
 * can still trigger the libraries modal at the end).
 */
export async function importProjectFile(file: File): Promise<ProjectImportResult> {
  const format = await detectProjectFormat(file);

  if (format === 'vlx') {
    try {
      await importVlxFile(file);
      return { kind: 'vlx' };
    } catch (err) {
      // Re-raise with a friendlier prefix.  VlxParseError already has a
      // good message; native errors get a clear context label.
      const msg = err instanceof VlxParseError ? err.message : (err as Error).message;
      throw new Error(`Could not load .vlx file:\n\n${msg}`);
    }
  }

  if (format === 'zip') {
    const result = await importFromWokwiZip(file);
    return { kind: 'zip', ...result };
  }

  throw new Error(
    `Unsupported project file: ${file.name || '(unnamed)'}.\n` +
      `Velxio accepts .vlx (Velxio projects) and .zip (Wokwi bundles).`,
  );
}

/**
 * Desktop `accept` list: the extensions are honoured by desktop pickers and
 * still hide unrelated files there.
 */
export const PROJECT_FILE_ACCEPT_DESKTOP = '.vlx,.zip';

/**
 * Resolve the `accept` value for a project-import `<input type="file">`.
 *
 * Touch platforms get NO filter (empty string). This is the fix for "I cannot
 * import my .vlx on my phone" — do not "simplify" it back to a constant
 * extension list.
 *
 * Why: iOS WebKit does not hand an `accept` extension to the Files app
 * literally. It resolves each entry against the OS extension→MIME table and
 * DROPS the ones with no entry (WKFileUploadPanel). `.zip` is registered,
 * `.vlx` is not, so `'.vlx,.zip'` collapses to "zip only" and every `.vlx` in
 * the user's Downloads folder renders greyed out and untappable — with no
 * error and no console warning (WebKit bug 279606;
 * mdn/browser-compat-data#26043). Android's Chromium pickers have the same
 * lookup gap for extensions they cannot map to a MIME type, which is why this
 * reproduced on both platforms and never on desktop.
 *
 * An empty `accept` is not a filter, so the picker lists everything and the
 * `.vlx` becomes reachable again. No safety is lost: `accept` is only a
 * picker hint, never validation. importProjectFile re-detects the real format
 * from the extension, then the magic bytes, then the content before anything
 * is loaded into the stores.
 *
 * Read at click time (not module load) so a platform answer can never be
 * frozen by an eager import or by SSR.
 */
export function projectFileAccept(): string {
  if (typeof navigator === 'undefined') return PROJECT_FILE_ACCEPT_DESKTOP;
  const ua = navigator.userAgent || '';
  // iPadOS 13+ reports a desktop "Macintosh" UA, so touch points are the only
  // reliable way to tell an iPad from a Mac.
  const touchMac = /Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1;
  const mobile = /Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(ua) || touchMac;
  return mobile ? '' : PROJECT_FILE_ACCEPT_DESKTOP;
}