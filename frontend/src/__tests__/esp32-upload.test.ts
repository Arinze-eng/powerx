import { describe, expect, it, vi } from 'vitest';
import { Esp32UploadError } from '../lib/esp32Upload/errors';
import { ESP32_BOARDS, ESP32_BOARD_KINDS, syncHint } from '../lib/esp32Upload/boards';
import { PARTITION_TABLE_OFFSET, prepareEsp32Image, readImageAt } from '../lib/esp32Upload/image';
import { uploadEsp32, type Esp32Session, type Esp32UploadInfo } from '../lib/esp32Upload/uploadEsp32';

// ---- synthetic flash images (same layout esptool writes) -------------------

/** One ESP image: 24-byte header, segments (addr, size, data), XOR checksum, padding, SHA-256 slot. */
function buildImage(
  chipId: number,
  segments: Array<{ addr: number; data: Uint8Array }>,
  opts: { flashSizeCode?: number; flashMode?: number } = {},
): Uint8Array {
  const header = new Uint8Array(24);
  header[0] = 0xe9;
  header[1] = segments.length;
  // Byte 2 packs flash_mode (high nibble) and flash_size_freq (middle), byte 3
  // holds the flash-size code in its low nibble — esp_image_header_t.
  header[2] = ((opts.flashMode ?? 2) << 4) | ((opts.flashSizeCode ?? 2) << 0) | 0x00;
  header[3] = opts.flashSizeCode ?? 2;
  header[12] = chipId & 0xff;
  header[13] = (chipId >> 8) & 0xff;
  header[23] = 1; // hash appended
  const body: number[] = Array.from(header);
  let sum = 0xef;
  for (const segment of segments) {
    const segHeader = new Uint8Array(8);
    const view = new DataView(segHeader.buffer);
    view.setUint32(0, segment.addr, true);
    view.setUint32(4, segment.data.length, true);
    body.push(...segHeader);
    for (const byte of segment.data) body.push(byte);
    for (const byte of segment.data) sum ^= byte;
  }
  const checksumAt = body.length + (15 - (body.length % 16));
  while (body.length < checksumAt) body.push(0);
  body.push(sum & 0xff);
  for (let i = 0; i < 32; i++) body.push(0);
  return Uint8Array.from(body);
}

function pattern(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) & 0xff;
  return out;
}

interface Entry { type: number; subtype: number; offset: number; size: number }

function partitionTable(entries: Entry[]): Uint8Array {
  const table = new Uint8Array(0xc00).fill(0xff);
  const view = new DataView(table.buffer);
  entries.forEach((entry, i) => {
    const at = i * 32;
    table[at] = 0xaa;
    table[at + 1] = 0x50;
    table[at + 2] = entry.type;
    table[at + 3] = entry.subtype;
    view.setUint32(at + 4, entry.offset, true);
    view.setUint32(at + 8, entry.size, true);
  });
  const end = entries.length * 32;
  if (end + 1 < table.length) { table[end] = 0xeb; table[end + 1] = 0xeb; }
  return table;
}

interface Layout {
  chipId?: number;
  bootAt?: number;
  appAt?: number;
  table?: Entry[];
  appSubtype?: number;
  appPartSize?: number;
  /** Flash-size code written into the bootloader header. */
  flashSizeCode?: number;
}

/** A merged flash image as the compile service returns it. */
function merged(layout: Layout = {}): Uint8Array {
  const chipId = layout.chipId ?? 0;
  const bootAt = layout.bootAt ?? 0x1000;
  const appAt = layout.appAt ?? 0x10000;
  const flashOpts = { flashSizeCode: layout.flashSizeCode ?? 2 };
  const boot = buildImage(chipId, [{ addr: 0x40080000, data: pattern(0x3000, 1) }], flashOpts);
  const app = buildImage(chipId, [
    { addr: 0x3f400000, data: pattern(0x4000, 2) },
    { addr: 0x3ffb0000, data: pattern(0x100, 3) },
  ]);
  const table = partitionTable(layout.table ?? [
    { type: 1, subtype: 2, offset: 0x9000, size: 0x5000 },
    { type: 0, subtype: layout.appSubtype ?? 0, offset: appAt, size: layout.appPartSize ?? 0x100000 },
  ]);
  const out = new Uint8Array(appAt + app.length).fill(0xff);
  out.set(boot, bootAt);
  out.set(table, PARTITION_TABLE_OFFSET);
  out.set(app, appAt);
  return out;
}

function refusal(fn: () => unknown): Esp32UploadError {
  try {
    fn();
  } catch (error) {
    if (error instanceof Esp32UploadError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

// ---- image reading ----------------------------------------------------------

describe('prepareEsp32Image', () => {
  it('splits an ESP32 merged image into bootloader, partition table and app at their offsets', () => {
    const image = merged({ chipId: 0 });
    const prepared = prepareEsp32Image(image, 'ESP32');
    expect(prepared.parts.map((p) => [p.name, p.address])).toEqual([
      ['bootloader', 0x1000],
      ['partition table', 0x8000],
      ['application', 0x10000],
    ]);
    expect(prepared.bootloaderRelocatedFrom).toBeNull();
    const app = prepared.parts[2].data;
    expect(Array.from(app)).toEqual(Array.from(image.slice(0x10000, 0x10000 + app.length)));
    expect(prepared.bytes).toBe(prepared.parts.reduce((n, p) => n + p.data.length, 0));
  });

  it('moves an ESP32-S3 bootloader found at 0x1000 to 0x0, the offset that chip boots from', () => {
    const image = merged({ chipId: 9, bootAt: 0x1000, flashSizeCode: 3 });
    const prepared = prepareEsp32Image(image, 'ESP32-S3');
    expect(prepared.parts[0].address).toBe(0x0);
    expect(prepared.bootloaderRelocatedFrom).toBe(0x1000);
    expect(prepared.parts[0].data[0]).toBe(0xe9);
  });

  it('keeps an ESP32-C3 bootloader already at 0x0 where it is', () => {
    const prepared = prepareEsp32Image(merged({ chipId: 5, bootAt: 0 }), 'ESP32-C3');
    expect(prepared.parts[0].address).toBe(0);
    expect(prepared.bootloaderRelocatedFrom).toBeNull();
  });

  it('refuses a bootloader whose flash-size header is for another variant', () => {
    // The S3 and the RISC-V parts size their heap and MMU from this field, so
    // a 4 MB build flashed to an 8 MB S3 would boot with half the RAM it has.
    const error = refusal(() =>
      prepareEsp32Image(merged({ chipId: 9, bootAt: 0, flashSizeCode: 2 }), 'ESP32-S3'),
    );
    expect(error.kind).toBe('input');
    expect(error.message).toContain('4 MB');
    expect(error.message).toContain('8 MB');
  });

  it('accepts a matching flash-size header and ignores an erased one', () => {
    // Code 3 = 8 MB, which is what an S3 carries.
    expect(prepareEsp32Image(merged({ chipId: 9, bootAt: 0, flashSizeCode: 3 }), 'ESP32-S3').parts).toHaveLength(3);
    // Code 0 is an erased field, not a claim about the hardware.
    expect(prepareEsp32Image(merged({ chipId: 0, flashSizeCode: 0 }), 'ESP32').parts).toHaveLength(3);
  });

  it('refuses an image built for another chip, and names both', () => {
    const error = refusal(() => prepareEsp32Image(merged({ chipId: 9, bootAt: 0x1000, flashSizeCode: 3 }), 'ESP32'));
    expect(error.kind).toBe('input');
    expect(error.message).toContain('chip id 9');
    expect(error.message).toContain('Nothing was written.');
  });

  it('refuses a bootloader that is missing where its chip keeps it', () => {
    const error = refusal(() => prepareEsp32Image(merged({ chipId: 0, bootAt: 0 }), 'ESP32'));
    expect(error.kind).toBe('input');
    expect(error.message).toContain('No ESP32 bootloader at 0x1000');
  });

  it('refuses an empty or oversize image before reading it', () => {
    expect(refusal(() => prepareEsp32Image(new Uint8Array(0), 'ESP32')).message).toContain('empty');
    expect(refusal(() => prepareEsp32Image(new Uint8Array(17 * 1024 * 1024), 'ESP32')).message).toContain('larger');
  });

  it('refuses a cut-short image', () => {
    const image = merged({ chipId: 0 });
    const error = refusal(() => prepareEsp32Image(image.slice(0, 0x10000 + 40), 'ESP32'));
    expect(error.kind).toBe('input');
    expect(error.message).toContain('cut short');
  });

  it('refuses an image whose checksum does not match', () => {
    const image = merged({ chipId: 0 });
    image[0x1000 + 40] ^= 0x55;
    const error = refusal(() => prepareEsp32Image(image, 'ESP32'));
    expect(error.message).toContain('checksum');
  });

  it('refuses an image with no partition table magic at 0x8000', () => {
    const image = merged({ chipId: 0 });
    image.fill(0xff, PARTITION_TABLE_OFFSET, PARTITION_TABLE_OFFSET + 0xc00);
    expect(refusal(() => prepareEsp32Image(image, 'ESP32')).message).toContain('No partition table at 0x8000');
  });

  it('refuses a partition table with no factory or ota_0 app partition', () => {
    const image = merged({ chipId: 0, table: [{ type: 1, subtype: 2, offset: 0x9000, size: 0x5000 }] });
    expect(refusal(() => prepareEsp32Image(image, 'ESP32')).message).toContain('no factory or ota_0');
  });

  it('writes the app where a custom table puts an ota_0 partition', () => {
    const image = merged({ chipId: 0, appAt: 0x20000, appSubtype: 0x10 });
    const prepared = prepareEsp32Image(image, 'ESP32');
    expect(prepared.parts[2].address).toBe(0x20000);
  });

  it('prefers the factory partition over ota_0', () => {
    const image = merged({
      chipId: 0,
      table: [
        { type: 0, subtype: 0x10, offset: 0x20000, size: 0x100000 },
        { type: 0, subtype: 0x00, offset: 0x10000, size: 0x100000 },
      ],
    });
    expect(prepareEsp32Image(image, 'ESP32').parts[2].address).toBe(0x10000);
  });

  it('refuses an app that does not fit its partition', () => {
    const image = merged({ chipId: 0, appPartSize: 0x100 });
    expect(refusal(() => prepareEsp32Image(image, 'ESP32')).message).toContain('larger than its partition');
  });

  it('refuses an app partition that points outside the image', () => {
    const image = merged({ chipId: 0, table: [{ type: 0, subtype: 0, offset: 0x200000, size: 0x100000 }] });
    expect(refusal(() => prepareEsp32Image(image, 'ESP32')).message).toContain('outside the image');
  });

  it('reads an image length that includes checksum padding and the hash', () => {
    const image = buildImage(0, [{ addr: 0x40080000, data: pattern(100, 9) }]);
    const { chipId, length } = readImageAt(image, 0, 'test');
    expect(chipId).toBe(0);
    expect(length).toBe(image.length);
  });
});

// ---- upload flow with a fake session ----------------------------------------

interface FakeOptions {
  chipName?: string;
  failWrite?: boolean;
  failReset?: boolean;
}

function fakeSession(options: FakeOptions = {}) {
  const log: string[] = [];
  const written: Array<{ address: number; bytes: number }> = [];
  const session: Esp32Session = {
    chipName: options.chipName ?? 'ESP32',
    async writeFlash(parts) {
      log.push('write');
      if (options.failWrite) {
        // Written partway, then lost: the first region went to the board.
        written.push({ address: parts[0].address, bytes: parts[0].data.length });
        throw new Error('link lost');
      }
      for (const part of parts) written.push({ address: part.address, bytes: part.data.length });
    },
    async hardReset() {
      log.push('reset');
      if (options.failReset) throw new Error('no restart');
    },
    async close() {
      log.push('close');
    },
  };
  return { session, log, written };
}

type ConfirmFn = (info: Esp32UploadInfo) => Promise<boolean>;

function deps(session: Esp32Session, overrides: Partial<{ confirm: ConfirmFn; connect: () => Promise<Esp32Session> }> = {}) {
  return {
    connect: vi.fn(overrides.connect ?? (async () => session)),
    confirm: vi.fn<ConfirmFn>(overrides.confirm ?? (async () => true)),
  };
}

/** The third `connect` argument: the user's chip-erase choice. */
function erasedChoice(mock: { mock: { calls: unknown[][] } }, call = 0): unknown {
  return mock.mock.calls[call]?.[2];
}

describe('uploadEsp32', () => {
  it('writes bootloader, partition table, then app, resets the board and closes the port', async () => {
    const { session, log, written } = fakeSession();
    const d = deps(session);
    const result = await uploadEsp32('esp32', merged({ chipId: 0 }), d);
    expect(written.map((w) => w.address)).toEqual([0x1000, 0x8000, 0x10000]);
    expect(log).toEqual(['write', 'reset', 'close']);
    expect(result.resetError).toBeNull();
    expect(result.parts).toBe(3);
    expect(d.connect).toHaveBeenCalledWith('auto', expect.any(Function), false);
    // Nothing asked for a chip erase, so the flasher must not erase the chip.
    expect(erasedChoice(d.connect)).toBe(false);
  });

  it('carries the user chip-erase choice through to the flasher', async () => {
    const { session } = fakeSession();
    const d = { ...deps(session), eraseAll: true };
    await uploadEsp32('esp32', merged({ chipId: 0 }), d);
    expect(erasedChoice(d.connect)).toBe(true);
  });

  it('uses the board default reset mode, and the user override when given', async () => {
    const { session } = fakeSession({ chipName: 'ESP32-S3' });
    const d = deps(session);
    await uploadEsp32('xiao-esp32-s3', merged({ chipId: 9, bootAt: 0, flashSizeCode: 3 }), d);
    expect(d.connect).toHaveBeenLastCalledWith('native-usb', expect.any(Function), false);

    const second = fakeSession();
    const d2 = deps(second.session);
    await uploadEsp32('esp32', merged({ chipId: 0 }), d2, 'manual');
    expect(d2.connect).toHaveBeenLastCalledWith('manual', expect.any(Function), false);
  });

  it('refuses a bad image before asking for confirmation or touching the board', async () => {
    const { session } = fakeSession();
    const d = deps(session);
    const error = await uploadEsp32('esp32', merged({ chipId: 9, bootAt: 0, flashSizeCode: 3 }), d).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Esp32UploadError);
    expect((error as Esp32UploadError).kind).toBe('input');
    expect(d.confirm).not.toHaveBeenCalled();
    expect(d.connect).not.toHaveBeenCalled();
  });

  it('does nothing when the user cancels the confirmation', async () => {
    const { session, log } = fakeSession();
    const d = deps(session, { confirm: async () => false });
    const error = await uploadEsp32('esp32', merged({ chipId: 0 }), d).catch((e: unknown) => e) as Esp32UploadError;
    expect(error.kind).toBe('cancelled');
    expect(d.connect).not.toHaveBeenCalled();
    expect(log).toEqual([]);
  });

  it('describes the regions to the confirmation', async () => {
    const { session } = fakeSession();
    const d = deps(session);
    await uploadEsp32('esp32', merged({ chipId: 0 }), d);
    const info = d.confirm.mock.calls[0][0];
    expect(info.parts.map((p: { name: string; address: number }) => [p.name, p.address])).toEqual([
      ['bootloader', 0x1000],
      ['partition table', 0x8000],
      ['application', 0x10000],
    ]);
    expect(info.chip).toBe('ESP32');
  });

  it('reports a sync failure with the hint for the reset mode, and writes nothing', async () => {
    const d = deps(fakeSession().session, {
      connect: async () => { throw new Esp32UploadError('sync', `The board did not answer. ${syncHint('auto')}`); },
    });
    const error = await uploadEsp32('esp32', merged({ chipId: 0 }), d).catch((e: unknown) => e) as Esp32UploadError;
    expect(error.kind).toBe('sync');
    expect(error.written).toBe(false);
    expect(error.message).toContain('Hold BOOT');
  });

  it('turns an unexpected connect error into a sync error', async () => {
    const d = deps(fakeSession().session, { connect: async () => { throw new Error('port busy'); } });
    const error = await uploadEsp32('esp32', merged({ chipId: 0 }), d).catch((e: unknown) => e) as Esp32UploadError;
    expect(error.kind).toBe('sync');
    expect(error.message).toContain('port busy');
  });

  it('refuses a board that answers as a different chip, before any write', async () => {
    const { session, log } = fakeSession({ chipName: 'ESP32-S3' });
    const d = deps(session);
    const error = await uploadEsp32('esp32', merged({ chipId: 0 }), d).catch((e: unknown) => e) as Esp32UploadError;
    expect(error.kind).toBe('chip');
    expect(error.written).toBe(false);
    expect(error.message).toContain('ESP32-S3');
    expect(log).toEqual(['close']);
  });

  it('marks a failed write as written, so the dialog warns the board may hold a partial image', async () => {
    const { session, log } = fakeSession({ failWrite: true });
    const d = deps(session);
    const error = await uploadEsp32('esp32', merged({ chipId: 0 }), d).catch((e: unknown) => e) as Esp32UploadError;
    expect(error.kind).toBe('protocol');
    expect(error.written).toBe(true);
    expect(log).toEqual(['write', 'close']);
  });

  it('reports a failed restart without failing the upload', async () => {
    const { session } = fakeSession({ failReset: true });
    const result = await uploadEsp32('esp32', merged({ chipId: 0 }), deps(session));
    expect(result.resetError).toBe('no restart');
    expect(result.bytes).toBeGreaterThan(0);
  });

  it('reports where the bootloader was relocated for an S3 image', async () => {
    const { session, written } = fakeSession({ chipName: 'ESP32-S3' });
    const result = await uploadEsp32('esp32-s3', merged({ chipId: 9, bootAt: 0x1000, flashSizeCode: 3 }), deps(session));
    expect(result.bootloaderRelocatedFrom).toBe(0x1000);
    expect(written[0].address).toBe(0);
  });
});

describe('ESP32 board table', () => {
  it('lists all ten board kinds with a chip and a default reset mode', () => {
    expect(ESP32_BOARD_KINDS).toHaveLength(10);
    for (const kind of ESP32_BOARD_KINDS) {
      expect(['ESP32', 'ESP32-S3', 'ESP32-C3']).toContain(ESP32_BOARDS[kind].chip);
      expect(['auto', 'native-usb', 'manual']).toContain(ESP32_BOARDS[kind].defaultReset);
    }
  });

  it('defaults the ESP32-CAM to manual reset', () => {
    expect(ESP32_BOARDS['esp32-cam'].defaultReset).toBe('manual');
  });
});
