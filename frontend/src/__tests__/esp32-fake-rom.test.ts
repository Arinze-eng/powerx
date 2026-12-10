/**
 * The browser upload run end to end against an in-process ESP32 (see
 * helpers/fakeEsp32.ts). The real esptool-js drives it over a fake Web Serial
 * port, so the reset circuit, the flasher protocol, the compressed writes and
 * the restart are all exercised. Nothing here has touched real hardware.
 */
import { describe, expect, it } from 'vitest';
import { ESP32_BOARD_KINDS, ESP32_BOARDS, syncHint, type Esp32BoardKind } from '../lib/esp32Upload/boards';
import { connectEsp32 } from '../lib/esp32Upload/esptoolSession';
import { Esp32UploadError } from '../lib/esp32Upload/errors';
import { uploadEsp32, type Esp32UploadResult } from '../lib/esp32Upload/uploadEsp32';
import {
  APP_AT,
  FakeEsp32,
  NVS_END,
  NVS_START,
  NVS_SENTINEL,
  PARTITION_TABLE_AT,
  buildMergedImage,
  touchedSectors,
  unchangedOutside,
  type MergedImage,
} from './helpers/fakeEsp32';

const TIMEOUT = 60_000;

function same(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a).equals(Buffer.from(b));
}

/** Upload `image` to `board` as `kind`, through the real connect path. */
function flash(kind: Esp32BoardKind, board: FakeEsp32, image: Uint8Array, approve = true): Promise<Esp32UploadResult> {
  const port = board.createPort();
  return uploadEsp32(kind, image, {
    connect: (reset, log) => connectEsp32(port, reset, log),
    confirm: async () => approve,
  });
}

async function failureOf(promise: Promise<unknown>): Promise<Esp32UploadError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Esp32UploadError) return error;
    throw error;
  }
  throw new Error('expected the upload to fail');
}

/** The regions a normal merged image writes, and the sectors each one erases. */
function touchedBy(merged: MergedImage) {
  return [
    touchedSectors(merged.bootloaderAt, merged.bootloader.length),
    touchedSectors(PARTITION_TABLE_AT, merged.table.length),
    touchedSectors(APP_AT, merged.app.length),
  ] as Array<[number, number]>;
}

describe('fake ESP32 over the esptool-js flasher', () => {
  it.each(ESP32_BOARD_KINDS)('flashes %s and leaves the rest of flash alone', async (kind) => {
    const spec = ESP32_BOARDS[kind];
    const reset = spec.defaultReset;
    const board = new FakeEsp32(spec.chip, reset === 'native-usb');
    if (reset === 'manual') board.pressBootAndReset();
    const merged = buildMergedImage(spec.chip);
    const before = board.snapshot();

    const result = await flash(kind, board, merged.image);

    expect(result.chip).toBe(spec.chip);
    expect(result.parts).toBe(3);
    expect(result.bytes).toBe(merged.bootloader.length + merged.table.length + merged.app.length);
    expect(result.bootloaderRelocatedFrom).toBeNull();
    expect(result.resetError).toBeNull();

    expect(same(board.read(merged.bootloaderAt, merged.bootloader.length), merged.bootloader)).toBe(true);
    expect(same(board.read(PARTITION_TABLE_AT, merged.table.length), merged.table)).toBe(true);
    expect(same(board.read(APP_AT, merged.app.length), merged.app)).toBe(true);

    expect(board.read(NVS_START, NVS_END - NVS_START).every((byte) => byte === NVS_SENTINEL)).toBe(true);
    expect(unchangedOutside(board.flash, before, touchedBy(merged))).toBe(true);

    expect(board.portOpen).toBe(false);
    expect(board.bootLog[0]).toBe('download');
    if (reset !== 'native-usb') {
      // The restart: DTR/RTS (or BOOT/RESET) leaves the ROM and runs the app.
      expect(board.state).toBe('app');
    }
  }, TIMEOUT);

  it('relocates an S3 bootloader built at 0x1000 to 0x0', async () => {
    const board = new FakeEsp32('ESP32-S3');
    const merged = buildMergedImage('ESP32-S3', { bootloaderAt: 0x1000 });
    const before = board.snapshot();

    const result = await flash('esp32-s3', board, merged.image);

    expect(result.bootloaderRelocatedFrom).toBe(0x1000);
    expect(same(board.read(0, merged.bootloader.length), merged.bootloader)).toBe(true);
    expect(same(board.read(PARTITION_TABLE_AT, merged.table.length), merged.table)).toBe(true);
    expect(same(board.read(APP_AT, merged.app.length), merged.app)).toBe(true);
    expect(unchangedOutside(board.flash, before, [
      touchedSectors(0, merged.bootloader.length),
      touchedSectors(PARTITION_TABLE_AT, merged.table.length),
      touchedSectors(APP_AT, merged.app.length),
    ])).toBe(true);
    expect(board.state).toBe('app');
  }, TIMEOUT);

  it('refuses an ESP32 build sent to an S3 board before touching the port', async () => {
    const board = new FakeEsp32('ESP32-S3');
    const before = board.snapshot();
    const error = await failureOf(flash('esp32-s3', board, buildMergedImage('ESP32').image));

    expect(error.kind).toBe('input');
    expect(board.portOpenCount).toBe(0);
    expect(unchangedOutside(board.flash, before, [])).toBe(true);
  }, TIMEOUT);

  it('stops when the board answers as a different chip than the one selected', async () => {
    // An S3 build, but the board on the cable is a classic ESP32.
    const board = new FakeEsp32('ESP32');
    const before = board.snapshot();
    const error = await failureOf(flash('esp32-s3', board, buildMergedImage('ESP32-S3').image));

    expect(error.kind).toBe('chip');
    expect(error.written).toBe(false);
    expect(error.message).toContain('ESP32');
    expect(board.portOpen).toBe(false);
    expect(unchangedOutside(board.flash, before, [])).toBe(true);
  }, TIMEOUT);

  it('reports a sync failure with the manual hint when BOOT was never held', async () => {
    // ESP32-CAM is manual: with no BOOT press the chip runs its app and never answers.
    const board = new FakeEsp32('ESP32');
    const before = board.snapshot();
    const error = await failureOf(flash('esp32-cam', board, buildMergedImage('ESP32').image));

    expect(error.kind).toBe('sync');
    expect(error.written).toBe(false);
    expect(error.message).toContain(syncHint('manual'));
    expect(board.state).toBe('app');
    expect(board.portOpen).toBe(false);
    expect(unchangedOutside(board.flash, before, [])).toBe(true);
  }, TIMEOUT);

  it('writes nothing and never resets when the user cancels', async () => {
    const board = new FakeEsp32('ESP32');
    const before = board.snapshot();
    const error = await failureOf(flash('esp32', board, buildMergedImage('ESP32').image, false));

    expect(error.kind).toBe('cancelled');
    expect(board.bootLog).toEqual([]);
    expect(board.portOpenCount).toBe(0);
    expect(unchangedOutside(board.flash, before, [])).toBe(true);
  }, TIMEOUT);
});
