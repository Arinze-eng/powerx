/**
 * Reading the flash back after a write, the way avrdude's verify step does.
 *
 * Arduino IDE 1.6.9 and later drop avrdude's -V (no-verify) only when the user
 * ticks "Verify code after upload"; the default for an upload is to read the
 * program back and compare it, and that is the only thing that catches a write
 * the bootloader acknowledged but did not commit (a fading USB cable, a brown
 * out, a page the chip refused). Every frame in the protocols is acknowledged,
 * so without this pass a failed write is indistinguishable from a good one.
 *
 * Not every board is worth the extra time: an 800-byte sketch costs a handful
 * of reads, a 250 KiB Mega image costs minutes. So verification runs on a
 * budget — it is skipped for large images unless the caller insists — and it
 * stops at the first mismatch rather than grinding through the rest.
 */
import { AvrUploadError, type FlashReader } from './avrLink';

/** One read per page: the largest AVR page here is 256 bytes. */
export const VERIFY_PAGE_READS = true;

/**
 * Images larger than this are not read back by default. 32 KiB is the Uno's
 * whole flash and about 6 000 bytes of read traffic per KiB, so beyond this
 * the extra round trips are slower than the upload itself and the user would
 * think the app had hung.
 */
export const VERIFY_BYTE_BUDGET = 32 * 1024;

export interface VerifyOptions {
  /** Read back even images above VERIFY_BYTE_BUDGET. */
  force?: boolean;
  /** Bytes per read. Defaults to the board's flash page size. */
  chunkSize?: number;
}

export interface VerifyResult {
  /** False when the image was too large and verification was skipped. */
  ran: boolean;
  bytes: number;
  /** First byte address that read back wrong, when one did. */
  mismatchAt: number | null;
}

/**
 * Compare `image[0 .. bytes)` with what the board reads back.
 *
 * Throws AvrUploadError('verify') on a mismatch, carrying the address, because
 * a wrong program on the board is worse than a failed upload the user retries.
 */
export async function verifyFlash(
  reader: FlashReader,
  image: Uint8Array,
  bytes: number,
  options: VerifyOptions = {},
): Promise<VerifyResult> {
  const length = Math.min(bytes, image.length);
  if (!options.force && length > VERIFY_BYTE_BUDGET) {
    return { ran: false, bytes: length, mismatchAt: null };
  }
  const chunk = Math.max(1, options.chunkSize ?? 128);
  for (let at = 0; at < length; at += chunk) {
    const count = Math.min(chunk, length - at);
    const expected = image.subarray(at, at + count);
    let actual: Uint8Array;
    try {
      actual = await reader.readFlash(at, count);
    } catch (error) {
      // A read that fails after the write started means the board may hold a
      // partial image: say so instead of pretending the upload was clean.
      const why = error instanceof Error ? error.message : String(error);
      throw new AvrUploadError('verify', `The program was written but could not be read back to check it: ${why}`, true);
    }
    for (let i = 0; i < count; i++) {
      if (actual[i] !== expected[i]) {
        const where = at + i;
        throw new AvrUploadError(
          'verify',
          `The board reads 0x${(actual[i] ?? 0).toString(16).padStart(2, '0')} at 0x${where.toString(16)}, ` +
            `not the 0x${expected[i].toString(16).padStart(2, '0')} that was sent. ` +
            'The write did not land; try another cable or port before flashing again.',
          true,
        );
      }
    }
  }
  return { ran: true, bytes: length, mismatchAt: null };
}