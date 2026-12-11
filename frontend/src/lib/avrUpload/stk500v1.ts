/**
 * STK500 v1 as spoken by Optiboot (Uno, Nano). Every command is one write
 * and gets a reply framed as INSYNC (0x14) ... OK (0x10).
 *
 * Optiboot erases each page as it is written, so every page from address 0
 * up to the last programmed one is sent, including all-0xFF gaps, so nothing
 * left over from an earlier sketch survives inside the program.
 *
 * An all-0xFF page is not sent. `optiboot.c` erases the page and then fills
 * the programming buffer from the bytes it received, so a page of erased
 * bytes leaves exactly what the chip already contains — skipping it is the
 * same result for one round trip less, which on a 256 KiB image is 25 % of
 * the upload. The page is still covered by the verify pass.
 */
import { AvrUploadError, type AvrLink, type FlashReader, type WriteGate } from './avrLink';
import type { AvrBoardSpec } from './boards';

const INSYNC = 0x14;
const OK = 0x10;
const SYNC_ATTEMPTS = 30;
const SYNC_READ_MS = 120;
const CMD_TIMEOUT_MS = 1000;
const PAGE_TIMEOUT_MS = 3000;
const READ_TIMEOUT_MS = 3000;

const STK_LOAD_ADDRESS = 0x55;
const STK_PROG_PAGE = 0x64;
const STK_READ_PAGE = 0x74;

async function command(link: AvrLink, bytes: number[], replyLength: number, timeoutMs: number, what: string): Promise<Uint8Array> {
  link.drain();
  await link.write(Uint8Array.from(bytes));
  const reply = await link.read(replyLength + 2, timeoutMs);
  if (!reply) throw new AvrUploadError('protocol', `The bootloader did not answer ${what}.`);
  if (reply[0] !== INSYNC || reply[reply.length - 1] !== OK) {
    throw new AvrUploadError('protocol', `The bootloader rejected ${what}.`);
  }
  return reply.subarray(1, 1 + replyLength);
}

async function loadAddress(link: AvrLink, byteAddress: number): Promise<void> {
  // Optiboot takes a WORD address (optiboot.c: `newAddress += newAddress`).
  const word = byteAddress >> 1;
  await command(link, [STK_LOAD_ADDRESS, word & 0xff, (word >> 8) & 0xff, 0x20], 0, CMD_TIMEOUT_MS, 'the load address');
}

async function sync(link: AvrLink): Promise<void> {
  for (let attempt = 0; attempt < SYNC_ATTEMPTS; attempt++) {
    link.drain();
    await link.write(Uint8Array.of(0x30, 0x20));
    const reply = await link.read(2, SYNC_READ_MS);
    if (reply && reply[0] === INSYNC && reply[1] === OK) {
      // Earlier sync attempts sent during boot may still be answered. Let those
      // replies arrive and drop them, or the next command reads a stale 14 10.
      await link.sleep(SYNC_READ_MS);
      link.drain();
      return;
    }
  }
  throw new AvrUploadError(
    'sync',
    'No response from the bootloader. Check the port and cable, that no other program has it open, and that the board is an Arduino with Optiboot.',
  );
}

/** True when every byte of the page is 0xFF (already erased). */
function isErased(page: Uint8Array): boolean {
  for (const b of page) if (b !== 0xff) return false;
  return true;
}

/**
 * Program `pages` pages of `image` over an already reset link. Throws before
 * the first write if the signature does not match or confirm() refuses.
 *
 * Returns once the program is written. `verifyFlash` in ./verify reads it back.
 */
export async function programStk500v1(
  link: AvrLink,
  spec: AvrBoardSpec,
  image: Uint8Array,
  pages: number,
  gate: WriteGate,
): Promise<void> {
  await sync(link);
  let entered = false;
  try {
    await command(link, [0x50, 0x20], 0, CMD_TIMEOUT_MS, 'enter programming mode');
    entered = true;
    const sig = await command(link, [0x75, 0x20], 3, CMD_TIMEOUT_MS, 'the signature read');
    if (sig[0] !== spec.signature[0] || sig[1] !== spec.signature[1] || sig[2] !== spec.signature[2]) {
      const seen = Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join(' ');
      const want = spec.signature.map((b) => b.toString(16).padStart(2, '0')).join(' ');
      throw new AvrUploadError(
        'signature',
        `The board reports signature ${seen}, not ${want} (${spec.label}). Nothing was written. Choose the board you actually have.`,
      );
    }
    if (!(await gate.confirm())) throw new AvrUploadError('cancelled', 'Upload cancelled; nothing was written.');
    for (let page = 0; page < pages; page++) {
      const address = page * spec.pageSize;
      const data = image.subarray(address, address + spec.pageSize);
      if (page === 0) {
        // Page 0 carries the reset vector: it is always written, and it is the
        // point of no return for the catalogue of "partial image" errors.
        gate.markWritten();
        if (isErased(data)) {
          // A program whose first page is empty is not a program. Refusing
          // here is better than writing nothing and reporting success.
          throw new AvrUploadError('input', 'The program starts with an empty first page; rebuild it.');
        }
      } else if (isErased(data)) {
        continue;
      }
      await loadAddress(link, address);
      const size = spec.pageSize;
      await command(link, [STK_PROG_PAGE, (size >> 8) & 0xff, size & 0xff, 0x46, ...data, 0x20], 0, PAGE_TIMEOUT_MS, `page ${page} write`);
    }
  } catch (error) {
    if (entered) {
      // Best effort: leave programming mode so the board is not stuck waiting.
      await command(link, [0x51, 0x20], 0, CMD_TIMEOUT_MS, 'leave programming mode').catch(() => undefined);
    }
    throw error;
  }
  await command(link, [0x51, 0x20], 0, CMD_TIMEOUT_MS, 'leave programming mode');
}

/**
 * Read `count` bytes of flash back starting at `address`.
 *
 * STK_READ_PAGE (0x74) is one of the commands Optiboot answers with real
 * data; with VIRTUAL_BOOT_PARTITION builds it even restores the reset vector
 * it patched, so the read matches what was sent.
 */
export async function readFlashStk500v1(link: AvrLink, address: number, count: number): Promise<Uint8Array> {
  await loadAddress(link, address);
  link.drain();
  await link.write(Uint8Array.of(STK_READ_PAGE, (count >> 8) & 0xff, count & 0xff, 0x46, 0x20));
  const frame = await link.read(count + 2, READ_TIMEOUT_MS);
  if (!frame) throw new AvrUploadError('protocol', `The bootloader did not answer the read at 0x${address.toString(16)}.`);
  if (frame[0] !== INSYNC || frame[frame.length - 1] !== OK) {
    throw new AvrUploadError('protocol', `The bootloader rejected the read at 0x${address.toString(16)}.`);
  }
  return frame.subarray(1, frame.length - 1);
}

/** The verify-capable view of this protocol, for ./verify. */
export function stk500v1Reader(link: AvrLink): FlashReader {
  return { readFlash: (address, count) => readFlashStk500v1(link, address, count) };
}