/**
 * STK500 v1 as spoken by Optiboot (Uno, Nano). Every command is one write
 * and gets a reply framed as INSYNC (0x14) ... OK (0x10).
 *
 * Optiboot erases each page as it is written, so every page from address 0
 * up to the last programmed one is sent, including all-0xFF gaps, so nothing
 * left over from an earlier sketch survives inside the program.
 */
import { AvrUploadError, type AvrLink, type WriteGate } from './avrLink';
import type { AvrBoardSpec } from './boards';

const INSYNC = 0x14;
const OK = 0x10;
const SYNC_ATTEMPTS = 30;
const SYNC_READ_MS = 120;
const CMD_TIMEOUT_MS = 1000;
const PAGE_TIMEOUT_MS = 3000;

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

/**
 * Program `pages` pages of `image` over an already reset link. Throws before
 * the first write if the signature does not match or confirm() refuses.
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
      const word = address >> 1;
      await command(link, [0x55, word & 0xff, (word >> 8) & 0xff, 0x20], 0, CMD_TIMEOUT_MS, 'the load address');
      const data = image.subarray(address, address + spec.pageSize);
      const size = spec.pageSize;
      if (page === 0) gate.markWritten();
      await command(link, [0x64, (size >> 8) & 0xff, size & 0xff, 0x46, ...data, 0x20], 0, PAGE_TIMEOUT_MS, `page ${page} write`);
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
