/**
 * An in-process ESP32 for the upload tests. It speaks the SLIP flasher
 * protocol that esptool-js uses: a ROM that answers SYNC, READ_REG and the
 * MEM_* commands, a flasher stub that the ROM starts with MEM_END, and the
 * stub's compressed flash writes. The stub's code is not emulated; its
 * commands are served directly. The DTR/RTS auto-reset circuit decides when
 * the chip boots into download mode, and a board that is not in download
 * mode does not answer at all.
 *
 * The chip facts here (magic, image chip id, bootloader offset) are written
 * from esptool's chip definitions, not copied from the app, so a wrong
 * constant in boards.ts shows up as a failing test.
 */
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import type { SerialPortLike } from '../../lib/avrUpload/webSerialLink';
import type { Esp32Chip } from '../../lib/esp32Upload/boards';

export const FLASH_BYTES = 16 * 1024 * 1024;
export const NVS_START = 0x9000;
export const NVS_END = 0xe000;
export const NVS_SENTINEL = 0x5a;
export const PARTITION_TABLE_AT = 0x8000;
export const APP_AT = 0x10000;

const SLIP_END = 0xc0;
const SLIP_ESC = 0xdb;
const SLIP_ESC_END = 0xdc;
const SLIP_ESC_ESC = 0xdd;
const CHIP_DETECT_REG = 0x40001000;
const CHECKSUM_SEED = 0xef;

/**
 * spiCmd is the SPI peripheral's command register, spiW0 its data word. The
 * flasher starts a flash-ID read by writing the USR bit to spiCmd and polls
 * until the bit clears, then reads spiW0.
 */
const CHIP_FACTS: Record<
  Esp32Chip,
  { magic: number; imageChipId: number; bootloaderAt: number; spiCmd: number; spiW0: number }
> = {
  ESP32: { magic: 0x00f01d83, imageChipId: 0, bootloaderAt: 0x1000, spiCmd: 0x3ff42000, spiW0: 0x3ff42080 },
  'ESP32-S3': { magic: 0x00000009, imageChipId: 9, bootloaderAt: 0x0, spiCmd: 0x60002000, spiW0: 0x60002058 },
  'ESP32-C3': { magic: 0x6921506f, imageChipId: 5, bootloaderAt: 0x0, spiCmd: 0x60002000, spiW0: 0x60002058 },
};

const SPI_CMD_USR = 1 << 18;
/** Winbond W25Q128 JEDEC id, as the fake's flash answers it. */
const FLASH_ID = 0x001840ef;

const OP = {
  SYNC: 0x08,
  MEM_BEGIN: 0x05,
  MEM_END: 0x06,
  MEM_DATA: 0x07,
  WRITE_REG: 0x09,
  READ_REG: 0x0a,
  SPI_ATTACH: 0x0d,
  CHANGE_BAUDRATE: 0x0f,
  FLASH_DEFL_BEGIN: 0x10,
  FLASH_DEFL_DATA: 0x11,
  FLASH_DEFL_END: 0x12,
} as const;

export type BoardState = 'app' | 'rom' | 'stub';

// ---- byte helpers -------------------------------------------------------

function u16(d: Uint8Array, at: number): number {
  return d[at] | (d[at + 1] << 8);
}

function u32(d: Uint8Array, at: number): number {
  return (d[at] | (d[at + 1] << 8) | (d[at + 2] << 16) | (d[at + 3] << 24)) >>> 0;
}

function putU16(d: Uint8Array, at: number, v: number): void {
  d[at] = v & 0xff;
  d[at + 1] = (v >>> 8) & 0xff;
}

function putU32(d: Uint8Array, at: number, v: number): void {
  d[at] = v & 0xff;
  d[at + 1] = (v >>> 8) & 0xff;
  d[at + 2] = (v >>> 16) & 0xff;
  d[at + 3] = (v >>> 24) & 0xff;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function xorChecksum(data: Uint8Array): number {
  let sum = CHECKSUM_SEED;
  for (const byte of data) sum ^= byte;
  return sum;
}

function slipFrame(bytes: Uint8Array): Uint8Array {
  const out: number[] = [SLIP_END];
  for (const byte of bytes) {
    if (byte === SLIP_END) out.push(SLIP_ESC, SLIP_ESC_END);
    else if (byte === SLIP_ESC) out.push(SLIP_ESC, SLIP_ESC_ESC);
    else out.push(byte);
  }
  out.push(SLIP_END);
  return Uint8Array.from(out);
}

function response(op: number, value: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  out[0] = 0x01;
  out[1] = op;
  putU16(out, 2, body.length);
  putU32(out, 4, value);
  out.set(body, 8);
  return out;
}

const STATUS_OK = Uint8Array.from([0, 0]);
const statusFail = (code: number) => Uint8Array.from([1, code]);
const OHAI = slipFrame(new TextEncoder().encode('OHAI'));

// ---- images -------------------------------------------------------------

function xorshift(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s & 0xff;
  };
}

/**
 * One flash-format image: 24-byte header, segments, XOR checksum at the end
 * of its 16-byte block, and optionally the SHA-256 digest esptool appends.
 */
export function esp32Image(chipId: number, seed: number, segments: number[], hash: boolean): Uint8Array {
  const next = xorshift(seed);
  const header = new Uint8Array(24);
  header[0] = 0xe9;
  header[1] = segments.length;
  header[2] = 0x02;
  header[3] = 0x20;
  putU32(header, 4, 0x40080000);
  header[8] = 0xee;
  putU16(header, 12, chipId);
  header[23] = hash ? 1 : 0;

  const pieces: Uint8Array[] = [header];
  let sum = CHECKSUM_SEED;
  segments.forEach((size, i) => {
    const segment = new Uint8Array(8 + size);
    putU32(segment, 0, 0x40080000 + i * 0x10000);
    putU32(segment, 4, size);
    for (let j = 0; j < size; j++) {
      const byte = next();
      segment[8 + j] = byte;
      sum ^= byte;
    }
    pieces.push(segment);
  });

  const length = pieces.reduce((n, p) => n + p.length, 0);
  const pad = 15 - (length % 16);
  const body = new Uint8Array(length + pad + 1);
  let at = 0;
  for (const piece of pieces) {
    body.set(piece, at);
    at += piece.length;
  }
  body[length + pad] = sum & 0xff;
  return hash ? concat(body, new Uint8Array(createHash('sha256').update(body).digest())) : body;
}

interface TableEntry {
  type: number;
  subtype: number;
  offset: number;
  size: number;
  name: string;
}

function partitionTable(entries: TableEntry[]): Uint8Array {
  const table = new Uint8Array(0xc00).fill(0xff);
  entries.forEach((entry, i) => {
    const at = i * 32;
    putU16(table, at, 0x50aa);
    table[at + 2] = entry.type;
    table[at + 3] = entry.subtype;
    putU32(table, at + 4, entry.offset);
    putU32(table, at + 8, entry.size);
    new TextEncoder().encode(entry.name).forEach((b, j) => (table[at + 12 + j] = b));
  });
  const end = entries.length * 32;
  table[end] = 0xeb;
  table[end + 1] = 0xeb;
  return table;
}

export interface MergedImage {
  /** The whole image the compile service returns. */
  image: Uint8Array;
  bootloader: Uint8Array;
  table: Uint8Array;
  app: Uint8Array;
  bootloaderAt: number;
}

/**
 * A merged build for `chip`: bootloader at the chip's offset (or `bootloaderAt`),
 * partition table at 0x8000 with NVS, PHY and a factory app at 0x10000.
 */
export function buildMergedImage(
  chip: Esp32Chip,
  options: { bootloaderAt?: number; hash?: boolean; seed?: number; appSegments?: number[] } = {},
): MergedImage {
  const facts = CHIP_FACTS[chip];
  const bootloaderAt = options.bootloaderAt ?? facts.bootloaderAt;
  const hash = options.hash ?? true;
  const seed = options.seed ?? 7;
  const bootloader = esp32Image(facts.imageChipId, seed, [0x3000, 0x1000], hash);
  const app = esp32Image(facts.imageChipId, seed + 1, options.appSegments ?? [40000, 30000], hash);
  const table = partitionTable([
    { type: 1, subtype: 2, offset: NVS_START, size: NVS_END - NVS_START, name: 'nvs' },
    { type: 1, subtype: 1, offset: NVS_END, size: 0x1000, name: 'phy_init' },
    { type: 0, subtype: 0, offset: APP_AT, size: 0x140000, name: 'factory' },
  ]);
  const image = new Uint8Array(APP_AT + app.length).fill(0xff);
  image.set(bootloader, bootloaderAt);
  image.set(table, PARTITION_TABLE_AT);
  image.set(app, APP_AT);
  return { image, bootloader, table, app, bootloaderAt };
}

// ---- the board ----------------------------------------------------------

interface DeflWrite {
  offset: number;
  size: number;
  nextSeq: number;
  chunks: Uint8Array[];
}

class FakeSerialPort implements SerialPortLike {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private opened = false;
  private readonly board: FakeEsp32;
  private readonly info: { usbVendorId?: number; usbProductId?: number };

  constructor(board: FakeEsp32, info: { usbVendorId?: number; usbProductId?: number }) {
    this.board = board;
    this.info = info;
  }

  getInfo() {
    return this.info;
  }

  async open(_options: unknown): Promise<void> {
    if (this.opened) throw new DOMException('The port is already open.', 'InvalidStateError');
    this.opened = true;
    this.readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
    });
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        this.board.receive(chunk);
      },
    });
    this.board.attach(this);
  }

  async close(): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    try {
      this.controller?.close();
    } catch {
      // A reader already cancelled the stream; nothing left to close.
    }
    this.controller = null;
    this.readable = null;
    this.writable = null;
    this.board.detach(this);
  }

  async setSignals(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void> {
    if (!this.opened) throw new DOMException('The port is not open.', 'InvalidStateError');
    this.board.setSignals(signals);
  }

  /** Bytes from the chip, delivered to the host's readable stream. */
  emit(bytes: Uint8Array): void {
    this.controller?.enqueue(bytes);
  }
}

/**
 * A chip on a USB serial port. `usbJtag` selects the native USB-Serial-JTAG
 * port (PID 0x1001) instead of a USB-UART bridge.
 *
 * Download-mode entry (modelled, not measured on hardware):
 *  - classic bridge: the chip boots into download mode when EN (RTS low) is
 *    released while GPIO0 (DTR high) is low.
 *  - USB-JTAG: the same, but RTS going high while DTR is high latches the
 *    download request, which the next RTS release honours.
 *  - manual: only pressBootAndReset() puts the chip in download mode.
 */
export class FakeEsp32 {
  readonly flash = new Uint8Array(FLASH_BYTES).fill(0xff);
  /** One entry per boot: 'download' when the ROM took over, 'app' otherwise. */
  readonly bootLog: Array<'download' | 'app'> = [];
  private stateNow: BoardState = 'app';
  private dtr = false;
  private rts = false;
  private usbDownloadLatch = false;
  private port: FakeSerialPort | null = null;
  private rx: number[] = [];
  private inFrame = false;
  private escaping = false;
  private readonly regs = new Map<number, number>();
  private deflWrite: DeflWrite | null = null;
  private opens = 0;
  readonly chip: Esp32Chip;
  readonly usbJtag: boolean;

  constructor(chip: Esp32Chip, usbJtag = false) {
    this.chip = chip;
    this.usbJtag = usbJtag;
    this.regs.set(CHIP_DETECT_REG, CHIP_FACTS[chip].magic);
    this.flash.fill(NVS_SENTINEL, NVS_START, NVS_END);
  }

  createPort(): SerialPortLike {
    return new FakeSerialPort(this, this.usbJtag
      ? { usbVendorId: 0x303a, usbProductId: 0x1001 }
      : { usbVendorId: 0x10c4, usbProductId: 0xea60 });
  }

  get state(): BoardState {
    return this.stateNow;
  }

  get portOpen(): boolean {
    return this.port !== null;
  }

  get portOpenCount(): number {
    return this.opens;
  }

  /** The user holding BOOT and tapping RESET: the chip boots into download mode. */
  pressBootAndReset(): void {
    this.boot(true);
  }

  read(address: number, length: number): Uint8Array {
    return this.flash.slice(address, address + length);
  }

  snapshot(): Uint8Array {
    return this.flash.slice();
  }

  attach(port: FakeSerialPort): void {
    this.port = port;
    this.opens += 1;
    this.rx = [];
    this.inFrame = false;
    this.escaping = false;
  }

  detach(port: FakeSerialPort): void {
    if (this.port === port) this.port = null;
  }

  setSignals(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): void {
    if (signals.dataTerminalReady !== undefined) this.dtr = signals.dataTerminalReady;
    if (signals.requestToSend !== undefined) {
      const wasRts = this.rts;
      this.rts = signals.requestToSend;
      if (!wasRts && this.rts && this.dtr) this.usbDownloadLatch = true;
      if (wasRts && !this.rts) {
        const download = this.dtr || this.usbDownloadLatch;
        this.usbDownloadLatch = false;
        this.boot(download);
      }
    }
  }

  private boot(download: boolean): void {
    this.stateNow = download ? 'rom' : 'app';
    this.bootLog.push(download ? 'download' : 'app');
    this.deflWrite = null;
    this.regs.clear();
    this.regs.set(CHIP_DETECT_REG, CHIP_FACTS[this.chip].magic);
  }

  /** Host bytes, SLIP-framed. A frame is handled when its closing END arrives. */
  receive(chunk: Uint8Array): void {
    for (const byte of chunk) {
      if (byte === SLIP_END) {
        if (this.inFrame && this.rx.length > 0) this.handle(Uint8Array.from(this.rx));
        this.rx = [];
        this.inFrame = true;
        this.escaping = false;
        continue;
      }
      if (!this.inFrame) continue;
      if (this.escaping) {
        this.rx.push(byte === SLIP_ESC_END ? SLIP_END : byte === SLIP_ESC_ESC ? SLIP_ESC : byte);
        this.escaping = false;
      } else if (byte === SLIP_ESC) {
        this.escaping = true;
      } else {
        this.rx.push(byte);
      }
    }
  }

  private send(bytes: Uint8Array): void {
    this.port?.emit(bytes);
  }

  private handle(packet: Uint8Array): void {
    if (this.stateNow === 'app' || packet[0] !== 0x00 || packet.length < 8) return;
    const op = packet[1];
    const size = u16(packet, 2);
    const checksum = u32(packet, 4);
    const data = packet.subarray(8, 8 + size);
    if (this.stateNow === 'rom') this.romCommand(op, data, checksum);
    else this.stubCommand(op, data, checksum);
  }

  private romCommand(op: number, data: Uint8Array, checksum: number): void {
    switch (op) {
      case OP.SYNC:
        return this.sync(1);
      case OP.READ_REG:
        return this.send(slipFrame(response(op, this.regs.get(u32(data, 0)) ?? 0, STATUS_OK)));
      case OP.MEM_BEGIN:
        return this.send(slipFrame(response(op, 0, STATUS_OK)));
      case OP.MEM_DATA:
        return this.send(slipFrame(response(op, 0, this.checkedPayload(data, checksum) ? STATUS_OK : statusFail(7))));
      case OP.MEM_END: {
        // The ROM jumps to the loaded stub when isEntry is 0; the stub then
        // announces itself with OHAI, in the same write as this reply.
        const isEntry = u32(data, 0);
        const reply = slipFrame(response(op, 0, STATUS_OK));
        if (isEntry === 0) {
          this.stateNow = 'stub';
          this.send(concat(reply, OHAI));
        } else {
          this.send(reply);
        }
        return;
      }
      default:
        return this.send(slipFrame(response(op, 0, statusFail(5))));
    }
  }

  private stubCommand(op: number, data: Uint8Array, checksum: number): void {
    switch (op) {
      case OP.SYNC:
        return this.sync(0);
      case OP.READ_REG:
        return this.send(slipFrame(response(op, this.regs.get(u32(data, 0)) ?? 0, STATUS_OK)));
      case OP.WRITE_REG: {
        const address = u32(data, 0);
        const value = u32(data, 4);
        const spi = CHIP_FACTS[this.chip];
        if (address === spi.spiCmd) {
          // The SPI peripheral finishes the command at once: USR clears and
          // the flash-ID reply is in the data word.
          this.regs.set(address, value & ~SPI_CMD_USR);
          this.regs.set(spi.spiW0, FLASH_ID);
        } else {
          this.regs.set(address, value);
        }
        return this.send(slipFrame(response(op, 0, STATUS_OK)));
      }
      case OP.SPI_ATTACH:
      case OP.CHANGE_BAUDRATE:
        return this.send(slipFrame(response(op, 0, STATUS_OK)));
      case OP.FLASH_DEFL_BEGIN:
        return this.send(slipFrame(response(op, 0, this.deflBegin(data))));
      case OP.FLASH_DEFL_DATA:
        return this.send(slipFrame(response(op, 0, this.deflData(data, checksum))));
      case OP.FLASH_DEFL_END:
        return this.send(slipFrame(response(op, 0, this.deflEnd())));
      default:
        return this.send(slipFrame(response(op, 0, statusFail(5))));
    }
  }

  /** Eight replies per SYNC, as the ROM and the stub both send. */
  private sync(value: number): void {
    for (let i = 0; i < 8; i++) this.send(slipFrame(response(OP.SYNC, value, STATUS_OK)));
  }

  private checkedPayload(data: Uint8Array, checksum: number): boolean {
    const length = u32(data, 0);
    const payload = data.subarray(16, 16 + length);
    return payload.length === length && xorChecksum(payload) === checksum;
  }

  private deflBegin(data: Uint8Array): Uint8Array {
    const size = u32(data, 0);
    const offset = u32(data, 12);
    if (offset + size > FLASH_BYTES) return statusFail(6);
    const start = offset & ~0xfff;
    const end = Math.min(FLASH_BYTES, (offset + size + 0xfff) & ~0xfff);
    this.flash.fill(0xff, start, end);
    this.deflWrite = { offset, size, nextSeq: 0, chunks: [] };
    return STATUS_OK;
  }

  private deflData(data: Uint8Array, checksum: number): Uint8Array {
    const write = this.deflWrite;
    if (!write) return statusFail(5);
    const seq = u32(data, 4);
    if (seq !== write.nextSeq) return statusFail(6);
    if (!this.checkedPayload(data, checksum)) return statusFail(7);
    const length = u32(data, 0);
    write.chunks.push(data.slice(16, 16 + length));
    write.nextSeq += 1;
    return STATUS_OK;
  }

  private deflEnd(): Uint8Array {
    const write = this.deflWrite;
    if (!write) return statusFail(5);
    this.deflWrite = null;
    let plain: Uint8Array;
    try {
      plain = new Uint8Array(inflateSync(concat(...write.chunks)));
    } catch {
      return statusFail(8);
    }
    if (plain.length !== write.size) return statusFail(8);
    this.flash.set(plain, write.offset);
    return STATUS_OK;
  }
}

/** True when `flash` equals `before` everywhere outside the given [from, to) ranges. */
export function unchangedOutside(
  flash: Uint8Array,
  before: Uint8Array,
  ranges: Array<[number, number]>,
): boolean {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let at = 0;
  for (const [from, to] of [...sorted, [FLASH_BYTES, FLASH_BYTES] as [number, number]]) {
    if (!sameBytes(flash, before, at, from)) return false;
    at = Math.max(at, to);
  }
  return true;
}

function sameBytes(a: Uint8Array, b: Uint8Array, from: number, to: number): boolean {
  if (to <= from) return true;
  return Buffer.from(a.buffer, a.byteOffset + from, to - from).equals(
    Buffer.from(b.buffer, b.byteOffset + from, to - from),
  );
}

/** Sector-aligned [from, to) ranges that a write to [address, address+length) touches. */
export function touchedSectors(address: number, length: number): [number, number] {
  return [address & ~0xfff, Math.min(FLASH_BYTES, (address + length + 0xfff) & ~0xfff)];
}
