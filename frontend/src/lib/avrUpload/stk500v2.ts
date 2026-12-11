/**
 * STK500 v2 framing as spoken by the stk500boot bootloader (Mega 2560).
 *
 * Frame: 0x1B, sequence, size hi, size lo, 0x0E token, body..., XOR checksum
 * over every byte before it. The bootloader erases each page when a PROGRAM
 * call reaches it, counting up from address 0, so pages are sent contiguously
 * from 0 with no gaps.
 */
import { AvrUploadError, type AvrLink, type FlashReader, type WriteGate } from './avrLink';
import type { AvrBoardSpec } from './boards';

const START = 0x1b;
const TOKEN = 0x0e;
const SEQ = 1;
const SYNC_ATTEMPTS = 30;
const SYNC_TIMEOUT_MS = 600;
const CMD_TIMEOUT_MS = 1000;
const PAGE_TIMEOUT_MS = 3000;

const CMD_SIGN_ON = 0x01;
const CMD_ENTER_PROGMODE_ISP = 0x10;
const CMD_LEAVE_PROGMODE_ISP = 0x11;
const CMD_LOAD_ADDRESS = 0x06;
const CMD_PROGRAM_FLASH_ISP = 0x13;
const CMD_READ_FLASH_ISP = 0x14;
const CMD_READ_SIGNATURE_ISP = 0x1b;

function frame(body: number[]): Uint8Array {
  const out = new Uint8Array(6 + body.length);
  out[0] = START;
  out[1] = SEQ;
  out[2] = (body.length >> 8) & 0xff;
  out[3] = body.length & 0xff;
  out[4] = TOKEN;
  out.set(body, 5);
  let check = 0;
  for (let i = 0; i < 5 + body.length; i++) check ^= out[i];
  out[5 + body.length] = check;
  return out;
}

/**
 * Read one reply frame, reporting a corrupt one as `malformed` instead of
 * throwing: during sync a half frame from the reset is normal and must not be
 * fatal, while anywhere else it is a real protocol error the caller decides
 * about.
 */
async function receiveFrame(
  link: AvrLink,
  timeoutMs: number,
): Promise<{ body: Uint8Array } | { malformed: string } | null> {
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(0, deadline - Date.now());
  for (;;) {
    if (left() === 0) return null;
    const first = await link.read(1, left());
    if (!first) return null;
    if (first[0] === START) break;
  }
  const head = await link.read(4, left());
  if (!head) return null;
  if (head[3] !== TOKEN) return { malformed: 'Malformed reply from the bootloader.' };
  const size = (head[1] << 8) | head[2];
  const rest = await link.read(size + 1, left());
  if (!rest) return null;
  let check = START;
  for (const b of head) check ^= b;
  for (let i = 0; i < size; i++) check ^= rest[i];
  if (check !== rest[size]) return { malformed: 'Reply from the bootloader failed its checksum.' };
  return { body: rest.subarray(0, size) };
}

/** Read one reply frame. Resolves null on timeout; throws on a corrupt frame. */
async function receive(link: AvrLink, timeoutMs: number): Promise<Uint8Array | null> {
  const result = await receiveFrame(link, timeoutMs);
  if (result === null) return null;
  if ('malformed' in result) throw new AvrUploadError('protocol', result.malformed);
  return result.body;
}

async function exchange(link: AvrLink, body: number[], timeoutMs: number, what: string): Promise<Uint8Array> {
  await link.write(frame(body));
  const reply = await receive(link, timeoutMs);
  if (!reply) throw new AvrUploadError('protocol', `The bootloader did not answer ${what}.`);
  if (reply[0] !== body[0] || reply[1] !== 0x00) throw new AvrUploadError('protocol', `The bootloader rejected ${what}.`);
  return reply;
}

async function sync(link: AvrLink): Promise<void> {
  for (let attempt = 0; attempt < SYNC_ATTEMPTS; attempt++) {
    link.drain();
    await link.write(frame([CMD_SIGN_ON]));
    const result = await receiveFrame(link, SYNC_TIMEOUT_MS);
    // A timeout, a corrupt frame or a rejection is all just "not up yet" during
    // sync: the reset line is still settling. Keep trying until the attempts
    // run out, then report it as a sync failure rather than a protocol one.
    if (result !== null && !('malformed' in result) && result.body[0] === CMD_SIGN_ON && result.body[1] === 0x00) {
      if (attempt > 0) {
        // A retried sign-on can leave a late reply in flight. Let it land and
        // drop it so the next command does not read it as its own answer.
        await link.sleep(SYNC_TIMEOUT_MS);
        link.drain();
      }
      return;
    }
  }
  throw new AvrUploadError(
    'sync',
    'No response from the Mega bootloader. Check the port and cable, that no other program has it open, and that the board is an Arduino Mega 2560.',
  );
}

export async function programStk500v2(
  link: AvrLink,
  spec: AvrBoardSpec,
  image: Uint8Array,
  pages: number,
  gate: WriteGate,
): Promise<void> {
  await sync(link);
  let entered = false;
  try {
    // Parameters per AVR068: timeout, stab delay, exe delay, synch loops, byte delay,
    // poll value, poll index, then the ISP enable command bytes cmd1..cmd4 (0xAC 0x53 0 0).
    await exchange(link, [CMD_ENTER_PROGMODE_ISP, 200, 100, 25, 32, 0, 0, 0, 0xac, 0x53, 0, 0], CMD_TIMEOUT_MS, 'enter programming mode');
    entered = true;
    const sig: number[] = [];
    for (let index = 0; index < 3; index++) {
      const reply = await exchange(link, [CMD_READ_SIGNATURE_ISP, 4, 0x30, 0x00, index, 0x00], CMD_TIMEOUT_MS, 'the signature read');
      sig.push(reply[2]);
    }
    if (sig[0] !== spec.signature[0] || sig[1] !== spec.signature[1] || sig[2] !== spec.signature[2]) {
      const seen = sig.map((b) => b.toString(16).padStart(2, '0')).join(' ');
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
      await exchange(link, [CMD_LOAD_ADDRESS, (word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff], CMD_TIMEOUT_MS, 'the load address');
      const size = spec.pageSize;
      const data = image.subarray(address, address + size);
      // 10-byte header (size, mode, delay, commands, poll bytes), then the page.
      const body = [CMD_PROGRAM_FLASH_ISP, (size >> 8) & 0xff, size & 0xff, 0xc1, 0x0a, 0x40, 0x4c, 0x20, 0x00, 0x00, ...data];
      if (page === 0) gate.markWritten();
      await exchange(link, body, PAGE_TIMEOUT_MS, `page ${page} write`);
    }
  } catch (error) {
    if (entered) {
      await exchange(link, [CMD_LEAVE_PROGMODE_ISP, 1, 1], CMD_TIMEOUT_MS, 'leave programming mode').catch(() => undefined);
    }
    throw error;
  }
  await exchange(link, [CMD_LEAVE_PROGMODE_ISP, 1, 1], CMD_TIMEOUT_MS, 'leave programming mode');
}

/**
 * Read `count` bytes of flash back, for the verify pass.
 *
 * CMD_READ_FLASH_ISP (0x14) per AVR068: size hi/lo plus the memory type
 * (0x20 = flash). The reply carries the bytes after its two status bytes.
 */
export async function readFlashStk500v2(link: AvrLink, address: number, count: number): Promise<Uint8Array> {
  const word = address >> 1;
  await exchange(link, [CMD_LOAD_ADDRESS, (word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff], CMD_TIMEOUT_MS, 'the load address');
  const reply = await exchange(
    link,
    [CMD_READ_FLASH_ISP, (count >> 8) & 0xff, count & 0xff, 0x20],
    PAGE_TIMEOUT_MS,
    `the read at 0x${address.toString(16)}`,
  );
  // reply[0] cmd, reply[1] status, reply[2] size hi, reply[3] size lo, then data.
  return reply.subarray(4, 4 + count);
}

/** The verify-capable view of this protocol, for ./verify. */
export function stk500v2Reader(link: AvrLink): FlashReader {
  return { readFlash: (address, count) => readFlashStk500v2(link, address, count) };
}