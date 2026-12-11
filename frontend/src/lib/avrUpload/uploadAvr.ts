/**
 * Upload an Intel HEX program to an Uno, Nano or Mega over a serial link.
 *
 * Order of operations matters for safety: the HEX is fully validated before
 * anything else; the caller's confirm() runs before the board is reset into
 * its bootloader (bootloaders give up when idle, so a human-paced prompt must
 * not run inside that window); the signature is checked before the first
 * write. Falling back to another baud rate happens only when the board never
 * answered (sync), and never after a write has started.
 *
 * After the write the program is read back and compared (see ./verify), which
 * is what the Arduino IDE does by default. The readback happens before the
 * link is closed, so it uses the same bootloader session the write used.
 */
import { AvrUploadError, type AvrLink, type WriteGate } from './avrLink';
import { AVR_BOARDS, type AvrBoardKind, type AvrBoardSpec } from './boards';
import { parseIntelHex, pagesToWrite } from './intelHex';
import { programStk500v1, stk500v1Reader } from './stk500v1';
import { programStk500v2, stk500v2Reader } from './stk500v2';
import { verifyFlash } from './verify';

export interface UploadInfo {
  board: AvrBoardKind;
  label: string;
  pages: number;
  /** Bytes covered by the program, from address 0 to the last programmed byte. */
  bytes: number;
}

export interface UploadDeps {
  /** Open the port at this baud rate. Called once per attempt. */
  openLink(baud: number): Promise<AvrLink>;
  /** Final go-ahead, before any reset. False aborts with nothing touched. */
  confirm(info: UploadInfo): Promise<boolean>;
  onStatus?(message: string): void;
  /** Read the program back after writing. Default true, as the IDE does. */
  verify?: boolean;
}

export interface UploadResult {
  baud: number;
  pages: number;
  bytes: number;
  /** False when the image was above the readback budget and was not checked. */
  verified: boolean;
}

function asUploadError(error: unknown): AvrUploadError {
  if (error instanceof AvrUploadError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new AvrUploadError('protocol', `Upload failed: ${message}`);
}

async function runProtocol(link: AvrLink, spec: AvrBoardSpec, image: Uint8Array, pages: number, gate: WriteGate): Promise<void> {
  if (spec.protocol === 'stk500v2') return programStk500v2(link, spec, image, pages, gate);
  return programStk500v1(link, spec, image, pages, gate);
}

function readerFor(link: AvrLink, spec: AvrBoardSpec) {
  return spec.protocol === 'stk500v2' ? stk500v2Reader(link) : stk500v1Reader(link);
}

export async function uploadAvrHex(board: AvrBoardKind, hexText: string, deps: UploadDeps): Promise<UploadResult> {
  const spec = AVR_BOARDS[board];
  const parsed = parseIntelHex(hexText, spec.flashSize, spec.protectedFrom, spec.pageSize);
  const pages = pagesToWrite(parsed.dataEnd, spec.pageSize);
  const bytes = parsed.dataEnd;
  const wantVerify = deps.verify !== false;

  // Approved before any reset. The protocol still refuses to write on a
  // signature mismatch, so a wrong board is caught even after a yes.
  const approved = await deps.confirm({ board, label: spec.label, pages, bytes });
  if (!approved) throw new AvrUploadError('cancelled', 'Upload cancelled; nothing was written.');

  for (let attempt = 0; attempt < spec.bauds.length; attempt++) {
    const baud = spec.bauds[attempt];
    let link: AvrLink;
    try {
      link = await deps.openLink(baud);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AvrUploadError('input', `Could not open the serial port: ${message}`);
    }
    let written = false;
    try {
      deps.onStatus?.(`Resetting ${spec.label} at ${baud} baud…`);
      await link.resetBoard();
      await runProtocol(link, spec, parsed.data, pages, {
        confirm: async () => true,
        markWritten: () => { written = true; },
      });

      // Back in the bootloader's command loop after leaving programming mode,
      // so the same link can read the flash: no second reset, no second baud
      // negotiation, and the board is still the one that was just written.
      let verified = false;
      if (wantVerify) {
        deps.onStatus?.(`Reading ${bytes} bytes back to check them…`);
        const outcome = await verifyFlash(readerFor(link, spec), parsed.data, bytes, {
          chunkSize: spec.pageSize,
        });
        verified = outcome.ran;
      }
      return { baud, pages, bytes, verified };
    } catch (error) {
      const err = asUploadError(error);
      if (err.kind === 'sync' && !written && attempt < spec.bauds.length - 1) {
        deps.onStatus?.(`No answer at ${baud} baud; trying ${spec.bauds[attempt + 1]}…`);
        continue;
      }
      throw new AvrUploadError(err.kind, err.message, written || err.written);
    } finally {
      await link.close().catch(() => undefined);
    }
  }
  // Unreachable: every board spec has at least one baud and the loop returns or throws.
  throw new AvrUploadError('sync', 'No baud rate to try.');
}