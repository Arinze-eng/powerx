import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Esp32UploadError } from '../lib/esp32Upload/errors';
import { syncHint } from '../lib/esp32Upload/boards';
import { connectEsp32 } from '../lib/esp32Upload/esptoolSession';
import type { SerialPortLike } from '../lib/avrUpload/webSerialLink';

// esptool-js is replaced by a recorder. The real library talks to hardware,
// which these tests cannot reach; they check what the session asks of it.
const fake = vi.hoisted(() => {
  const state = {
    calls: [] as string[],
    loaderOptions: null as null | { baudrate: number; terminal?: { writeLine: (s: string) => void; write: (s: string) => void; clean: () => void } },
    mainError: null as null | Error,
    chipName: 'ESP32',
    writeOptions: null as null | Record<string, unknown>,
    afterArgs: null as null | [string, boolean | undefined],
    transportDisconnects: 0,
    writeError: null as null | Error,
    afterError: null as null | Error,
    mainModes: [] as string[],
    signals: [] as string[],
  };
  class Transport {
    device: unknown;
    constructor(device: unknown) {
      this.device = device;
      state.calls.push('transport');
    }
    async setDTR(value: boolean) {
      state.signals.push(`DTR ${String(value)}`);
    }
    async setRTS(value: boolean) {
      state.signals.push(`RTS ${String(value)}`);
    }
    async disconnect() {
      state.transportDisconnects += 1;
      state.calls.push('disconnect');
    }
  }
  class ESPLoader {
    chip: { CHIP_NAME: string };
    constructor(options: NonNullable<typeof state.loaderOptions>) {
      state.loaderOptions = options;
      this.chip = { CHIP_NAME: state.chipName };
    }
    async main(mode: string) {
      state.mainModes.push(mode);
      state.calls.push(`main:${mode}`);
      if (state.mainError) throw state.mainError;
      return state.chipName;
    }
    async writeFlash(options: Record<string, unknown>) {
      state.calls.push('writeFlash');
      state.writeOptions = options;
      if (state.writeError) throw state.writeError;
    }
    async after(mode: string, usingUsbOtg?: boolean) {
      state.calls.push(`after:${mode}:${String(usingUsbOtg)}`);
      state.afterArgs = [mode, usingUsbOtg];
      if (state.afterError) throw state.afterError;
    }
  }
  return { state, Transport, ESPLoader };
});

vi.mock('esptool-js', () => ({ Transport: fake.Transport, ESPLoader: fake.ESPLoader }));

const port = { readable: null, writable: null } as unknown as SerialPortLike;

function reset() {
  const s = fake.state;
  s.calls = [];
  s.loaderOptions = null;
  s.mainError = null;
  s.chipName = 'ESP32';
  s.writeOptions = null;
  s.afterArgs = null;
  s.transportDisconnects = 0;
  s.writeError = null;
  s.afterError = null;
  s.mainModes = [];
  s.signals = [];
}

describe('connectEsp32', () => {
  beforeEach(reset);

  it.each([
    ['auto', 'default_reset'],
    ['native-usb', 'usb_reset'],
    ['manual', 'no_reset'],
  ] as const)('enters the download mode for %s reset as %s', async (mode, esptoolMode) => {
    await connectEsp32(port, mode, () => undefined);
    expect(fake.state.mainModes).toEqual([esptoolMode]);
  });

  it('opens the flasher at the flash baud rate and reports the chip it found', async () => {
    fake.state.chipName = 'ESP32-S3';
    const session = await connectEsp32(port, 'native-usb', () => undefined);
    expect(fake.state.loaderOptions?.baudrate).toBe(460800);
    expect(session.chipName).toBe('ESP32-S3');
  });

  it('writes only the given regions, keeping the image flash settings and skipping erase-all', async () => {
    const session = await connectEsp32(port, 'auto', () => undefined);
    const bootloader = new Uint8Array([1, 2, 3]);
    const app = new Uint8Array([4, 5]);
    await session.writeFlash([
      { name: 'bootloader', address: 0x1000, data: bootloader },
      { name: 'application', address: 0x10000, data: app },
    ]);
    const options = fake.state.writeOptions!;
    expect(options.flashMode).toBe('keep');
    expect(options.flashFreq).toBe('keep');
    expect(options.flashSize).toBe('keep');
    expect(options.eraseAll).toBe(false);
    expect(options.compress).toBe(true);
    expect(options.fileArray).toEqual([
      { data: bootloader, address: 0x1000 },
      { data: app, address: 0x10000 },
    ]);
  });

  it('passes write progress through as part index, written and total', async () => {
    const session = await connectEsp32(port, 'auto', () => undefined);
    const progress = vi.fn();
    await session.writeFlash([{ name: 'application', address: 0x10000, data: new Uint8Array(4) }], progress);
    const reportProgress = fake.state.writeOptions!.reportProgress as (i: number, w: number, t: number) => void;
    reportProgress(0, 2, 4);
    expect(progress).toHaveBeenCalledWith(0, 2, 4);
  });

  it('restarts auto and manual boards with an RTS pulse, after releasing GPIO0', async () => {
    // esptool-js's hard reset only drives RTS low, which makes no EN edge after a
    // connect; the session pulses RTS itself and never calls its hard reset.
    for (const mode of ['auto', 'manual'] as const) {
      reset();
      const session = await connectEsp32(port, mode, () => undefined);
      await session.hardReset();
      expect(fake.state.signals).toEqual(['DTR false', 'RTS true', 'RTS false']);
      expect(fake.state.afterArgs).toBeNull();
    }
  });

  it('restarts native USB boards through the library hard reset with USB-OTG timing', async () => {
    const usb = await connectEsp32(port, 'native-usb', () => undefined);
    await usb.hardReset();
    expect(fake.state.afterArgs).toEqual(['hard_reset', true]);
    expect(fake.state.signals).toEqual([]);
  });

  it('releases the port on close, and a second close does nothing', async () => {
    const session = await connectEsp32(port, 'auto', () => undefined);
    await session.close();
    await session.close();
    expect(fake.state.transportDisconnects).toBe(1);
  });

  it('turns a failed handshake into a sync error that gives the hint, and releases the port', async () => {
    fake.state.mainError = new Error('Timed out waiting for packet header');
    const error = await connectEsp32(port, 'manual', () => undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Esp32UploadError);
    expect((error as Esp32UploadError).kind).toBe('sync');
    expect((error as Esp32UploadError).message).toContain('Timed out waiting for packet header');
    expect((error as Esp32UploadError).message).toContain(syncHint('manual'));
    expect(fake.state.transportDisconnects).toBe(1);
  });

  it('shows only meaningful terminal text, dropping progress dots and blank lines', async () => {
    const lines: string[] = [];
    await connectEsp32(port, 'auto', (line) => lines.push(line));
    const terminal = fake.state.loaderOptions!.terminal!;
    terminal.writeLine('......');
    terminal.write('   ');
    terminal.writeLine('Connected to ESP32');
    expect(lines).toEqual(['Connected to ESP32']);
  });
});
