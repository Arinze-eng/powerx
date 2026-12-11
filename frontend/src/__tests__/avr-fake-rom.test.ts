/**
 * AVR upload against a fake bootloader. These tests drive the real
 * WebSerialLink (its read loop, buffering and timeouts) over a port whose
 * streams carry bytes to FakeAvrBoard. Nothing here touched a real board:
 * the bootloader replies are written from the protocol layouts, so a pass
 * shows the host and the fake agree, not that a real Optiboot or stk500boot
 * behaves the same way.
 */
import { describe, expect, it } from 'vitest';
import { AvrUploadError } from '../lib/avrUpload/avrLink';
import type { AvrBoardKind } from '../lib/avrUpload/boards';
import { uploadAvrHex } from '../lib/avrUpload/uploadAvr';
import { WebSerialLink } from '../lib/avrUpload/webSerialLink';
import { identifyPort, portMismatch, usbIdsOf } from '../lib/avrUpload/usbPortIdentity';
import { FakeAvrBoard, type FakeAvrSpec, toIntelHex } from './helpers/fakeAvrBoard';

const TEST_TIMEOUT_MS = 60_000;

const UNO_SIG = [0x1e, 0x95, 0x0f] as const;
const MEGA_SIG = [0x1e, 0x98, 0x01] as const;

const UNO: FakeAvrSpec = { bootloader: 'optiboot', signature: UNO_SIG, flashSize: 32 * 1024, pageSize: 128, baud: 115200 };
const NANO_115: FakeAvrSpec = { ...UNO };
const NANO_57600: FakeAvrSpec = { ...UNO, baud: 57600 };
const MEGA: FakeAvrSpec = { bootloader: 'stk500boot', signature: MEGA_SIG, flashSize: 256 * 1024, pageSize: 256, baud: 115200 };

/** A program that is not a multiple of the page size, so padding is exercised. */
const SMALL_PROGRAM = Uint8Array.from({ length: 300 }, (_, i) => (i * 7 + 3) & 0xff);
const MEGA_PROGRAM = Uint8Array.from({ length: 600 }, (_, i) => (i * 13 + 5) & 0xff);

function firstDiff(actual: Uint8Array, expected: Uint8Array): number {
  const n = Math.min(actual.length, expected.length);
  for (let i = 0; i < n; i++) if (actual[i] !== expected[i]) return i;
  return actual.length === expected.length ? -1 : n;
}

/** The flash a correct upload leaves: the program, padded with 0xFF to a page boundary, then the old sketch. */
function expectedFlash(old: Uint8Array, program: Uint8Array, pageSize: number): Uint8Array {
  const out = new Uint8Array(old);
  const padded = Math.ceil(program.length / pageSize) * pageSize;
  out.fill(0xff, 0, padded);
  out.set(program, 0);
  return out;
}

function upload(kind: AvrBoardKind, board: FakeAvrBoard, program: Uint8Array, approve = true) {
  return uploadAvrHex(kind, toIntelHex(program), {
    openLink: (baud) => WebSerialLink.open(board.createPort(), baud),
    confirm: async () => approve,
  });
}

async function failure(promise: Promise<unknown>): Promise<AvrUploadError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AvrUploadError) return error;
    throw error;
  }
  throw new Error('expected the upload to fail');
}

describe('Arduino Uno over Optiboot (STK500 v1)', () => {
  it('writes the program, pads the last page with 0xFF, and leaves the rest of the old sketch', async () => {
    const board = new FakeAvrBoard(UNO);
    const old = board.flash.slice();

    const result = await upload('arduino-uno', board, SMALL_PROGRAM);

    expect(result).toEqual({ baud: 115200, pages: 3, bytes: 300, verified: true });
    expect(board.pages.map((p) => p.address)).toEqual([0, 128, 256]);
    expect(firstDiff(board.flash, expectedFlash(old, SMALL_PROGRAM, 128))).toBe(-1);
    // The bootloader is still in its loop: LEAVE_PROGMODE is acknowledged, the
    // chip only restarts on its own watchdog timeout. That is what lets the
    // verify pass read flash over the same session.
    expect(board.mode).toBe('bootloader');
    expect(board.resets).toBe(1);
  }, TEST_TIMEOUT_MS);

  it('refuses a board whose signature is not an Uno and writes nothing', async () => {
    const board = new FakeAvrBoard({ ...UNO, signature: MEGA_SIG });
    const old = board.flash.slice();

    const error = await failure(upload('arduino-uno', board, SMALL_PROGRAM));

    expect(error.kind).toBe('signature');
    expect(error.written).toBe(false);
    expect(error.message).toContain('1e 98 01');
    expect(board.pages).toEqual([]);
    expect(firstDiff(board.flash, old)).toBe(-1);
    // Leave-programming was sent on the way out, but the bootloader keeps
    // answering until it times out, exactly as a real one does.
    expect(board.mode).toBe('bootloader');
  }, TEST_TIMEOUT_MS);

  it('does not reset the board when the user declines at confirm', async () => {
    const board = new FakeAvrBoard(UNO);
    const old = board.flash.slice();

    const error = await failure(upload('arduino-uno', board, SMALL_PROGRAM, false));

    expect(error.kind).toBe('cancelled');
    expect(error.written).toBe(false);
    expect(board.resets).toBe(0);
    expect(board.pages).toEqual([]);
    expect(firstDiff(board.flash, old)).toBe(-1);
  }, TEST_TIMEOUT_MS);

  it('reports a sync failure with an Optiboot hint when the board does not reset', async () => {
    const board = new FakeAvrBoard({ ...UNO, autoReset: false });
    const old = board.flash.slice();

    const error = await failure(upload('arduino-uno', board, SMALL_PROGRAM));

    expect(error.kind).toBe('sync');
    expect(error.written).toBe(false);
    expect(error.message).toContain('Optiboot');
    expect(board.resets).toBe(0);
    expect(board.pages).toEqual([]);
    expect(firstDiff(board.flash, old)).toBe(-1);
  }, TEST_TIMEOUT_MS);
});

describe('Arduino Nano baud fallback', () => {
  it('reports a mid-upload drop as a protocol error and does not retry at another baud', async () => {
    const board = new FakeAvrBoard({ ...NANO_115, dropAfterPages: 1 });

    const error = await failure(upload('arduino-nano', board, SMALL_PROGRAM));

    expect(error.kind).toBe('protocol');
    expect(error.written).toBe(true);
    expect(board.pages.map((p) => p.address)).toEqual([0]);
    expect(board.resets).toBe(1);
  }, TEST_TIMEOUT_MS);

  it('falls back to 57600 when the board only answers there', async () => {
    const board = new FakeAvrBoard(NANO_57600);
    const old = board.flash.slice();

    const result = await upload('arduino-nano', board, SMALL_PROGRAM);

    expect(result).toEqual({ baud: 57600, pages: 3, bytes: 300, verified: true });
    expect(board.resets).toBe(2);
    expect(board.pages.map((p) => p.address)).toEqual([0, 128, 256]);
    expect(firstDiff(board.flash, expectedFlash(old, SMALL_PROGRAM, 128))).toBe(-1);
  }, TEST_TIMEOUT_MS);
});

describe('Arduino Mega 2560 over stk500boot (STK500 v2)', () => {
  it('writes the program in 256-byte pages from address 0', async () => {
    const board = new FakeAvrBoard(MEGA);
    const old = board.flash.slice();

    const result = await upload('arduino-mega', board, MEGA_PROGRAM);

    expect(result).toEqual({ baud: 115200, pages: 3, bytes: 600, verified: true });
    expect(board.pages.map((p) => p.address)).toEqual([0, 256, 512]);
    expect(firstDiff(board.flash, expectedFlash(old, MEGA_PROGRAM, 256))).toBe(-1);
    // stk500boot keeps answering after leave-programming-mode too: the verify
    // pass depends on that.
    expect(board.mode).toBe('bootloader');
  }, TEST_TIMEOUT_MS);

  it('sends the AVR068 ISP command bytes (0xAC 0x53) when entering programming mode', async () => {
    // Spec-based check. AVR068 lists cmd1..cmd4 as the 8th to 11th parameter
    // bytes; the uploader currently sends zeros there. Unverified on hardware.
    const board = new FakeAvrBoard(MEGA);

    await upload('arduino-mega', board, MEGA_PROGRAM);

    expect(board.enterParams).toHaveLength(1);
    expect(board.enterParams[0].slice(7, 9)).toEqual([0xac, 0x53]);
  }, TEST_TIMEOUT_MS);

  it('refuses a board whose signature is not a Mega and writes nothing', async () => {
    const board = new FakeAvrBoard({ ...MEGA, signature: UNO_SIG });
    const old = board.flash.slice();

    const error = await failure(upload('arduino-mega', board, MEGA_PROGRAM));

    expect(error.kind).toBe('signature');
    expect(error.written).toBe(false);
    expect(board.pages).toEqual([]);
    expect(firstDiff(board.flash, old)).toBe(-1);
  }, TEST_TIMEOUT_MS);
});

describe('USB port identity against the fake boards', () => {
  it('identifies a Nano on a CH340 bridge only as a bridge, and the upload still completes', async () => {
    const board = new FakeAvrBoard({ ...NANO_115, usb: { vendorId: 0x1a86, productId: 0x7523 } });

    const identity = identifyPort(usbIdsOf(board.createPort()));
    expect(identity.kind).toBe('bridge');
    expect(portMismatch('arduino-nano', identity)).toBeNull();

    const result = await upload('arduino-nano', board, SMALL_PROGRAM);
    expect(result.baud).toBe(115200);
    expect(board.pages.length).toBe(3);
  }, TEST_TIMEOUT_MS);

  it('identifies a Mega port as a Mega, so picking it for the Mega raises no mismatch', async () => {
    const board = new FakeAvrBoard({ ...MEGA, usb: { vendorId: 0x2341, productId: 0x0042 } });

    const identity = identifyPort(usbIdsOf(board.createPort()));
    expect(identity).toMatchObject({ kind: 'official', board: 'arduino-mega' });
    expect(portMismatch('arduino-mega', identity)).toBeNull();

    await upload('arduino-mega', board, MEGA_PROGRAM);
    expect(board.pages.length).toBe(3);
  }, TEST_TIMEOUT_MS);

  it('flags a Mega port picked as an Uno, and an Uno upload to it writes nothing', async () => {
    const board = new FakeAvrBoard({ ...MEGA, usb: { vendorId: 0x2341, productId: 0x0042 } });
    const old = board.flash.slice();

    const identity = identifyPort(usbIdsOf(board.createPort()));
    expect(portMismatch('arduino-uno', identity)).toContain('Arduino Mega 2560 R3');

    // The Uno protocol gets no sensible answer from a stk500boot board.
    const error = await failure(upload('arduino-uno', board, SMALL_PROGRAM));
    expect(error.written).toBe(false);
    expect(board.pages).toEqual([]);
    expect(firstDiff(board.flash, old)).toBe(-1);
  }, TEST_TIMEOUT_MS);

  it('uploads normally when the port reports no USB ids at all', async () => {
    const board = new FakeAvrBoard(UNO);

    expect(identifyPort(usbIdsOf(board.createPort())).kind).toBe('unknown');
    await upload('arduino-uno', board, SMALL_PROGRAM);
    expect(board.pages.length).toBe(3);
  }, TEST_TIMEOUT_MS);
});
