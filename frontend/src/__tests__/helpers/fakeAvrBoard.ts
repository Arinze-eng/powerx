/**
 * An in-process AVR bootloader for the upload tests. It answers the two
 * protocols the browser uploader speaks: STK500 v1 as Optiboot runs on the
 * Uno and Nano, and STK500 v2 as stk500boot runs on the Mega 2560. The host
 * talks to it through a SerialPortLike whose streams carry real bytes, so the
 * WebSerialLink read loop, its buffering and its timeouts all run.
 *
 * Written from the STK500 v1 and AVR068 (STK500 v2) command layouts, not from
 * the uploader's code, so a wrong byte layout in the host shows up as a
 * failing test. The board starts a bootloader session on the falling edge of
 * DTR, as the Uno's auto-reset circuit does. Nothing here has touched a real
 * board: the reply layouts a real bootloader sends are unverified.
 */
import type { SerialOptions, SerialPortLike } from '../../lib/avrUpload/webSerialLink';

export interface FakeAvrSpec {
  bootloader: 'optiboot' | 'stk500boot';
  signature: readonly [number, number, number];
  flashSize: number;
  pageSize: number;
  /** The baud rate the bootloader listens at. Other rates only get noise. */
  baud: number;
  /** False means DTR pulses do not start a bootloader session. */
  autoReset?: boolean;
  /** Stop answering after this many flash pages, as a cable drop would. */
  dropAfterPages?: number;
  /** The USB ids the port reports. Omitted means the port reports none. */
  usb?: { vendorId: number; productId: number };
}

export interface FakeAvrPage {
  address: number;
  size: number;
}

const INSYNC = 0x14;
const OK = 0x10;
const NOSYNC = 0x15;
const FAILED = 0x11;
const EOP = 0x20;
const FLASH_MEMTYPE = 0x46;

const START = 0x1b;
const TOKEN = 0x0e;
const STATUS_OK = 0x00;
const STATUS_FAILED = 0xc0;
const STATUS_UNKNOWN = 0xc9;

/** An old sketch already in flash. Even bytes only, so an erased 0xFF is visible. */
export function sketchFlash(size: number): Uint8Array {
  return Uint8Array.from({ length: size }, (_, i) => (i * 73 + 11) & 0xfe);
}

/** Intel HEX for `data` starting at address 0: 16-byte data records and an end record. */
export function toIntelHex(data: Uint8Array): string {
  const lines: string[] = [];
  for (let i = 0; i < data.length; i += 16) {
    const chunk = [...data.subarray(i, i + 16)];
    const bytes = [chunk.length, (i >> 8) & 0xff, i & 0xff, 0x00, ...chunk];
    const sum = bytes.reduce((a, b) => (a + b) & 0xff, 0);
    const line = [...bytes, (0x100 - sum) & 0xff];
    lines.push(':' + line.map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase());
  }
  lines.push(':00000001FF');
  return lines.join('\n');
}

export class FakeAvrBoard {
  readonly spec: FakeAvrSpec;
  readonly flash: Uint8Array;
  /** 'application' runs the sketch and ignores the serial line. */
  mode: 'application' | 'bootloader' = 'application';
  resets = 0;
  pages: FakeAvrPage[] = [];
  /** The 11 parameter bytes of each enter-programming-mode command (STK500 v2). */
  enterParams: number[][] = [];
  private dtr = false;
  private port: FakePort | null = null;
  private portBaud = 0;
  private inbox: number[] = [];
  private loadWord = 0;
  private silent = false;

  constructor(spec: FakeAvrSpec) {
    this.spec = spec;
    this.flash = sketchFlash(spec.flashSize);
  }

  createPort(): SerialPortLike {
    return new FakePort(this);
  }

  attach(port: FakePort, baud: number): void {
    this.port = port;
    this.portBaud = baud;
    this.inbox = [];
  }

  detach(port: FakePort): void {
    if (this.port === port) this.port = null;
  }

  setDtr(value: boolean): void {
    const fell = this.dtr && !value;
    this.dtr = value;
    if (fell && this.spec.autoReset !== false) this.startBootloader();
  }

  receive(bytes: Uint8Array): void {
    if (!this.port || this.mode !== 'bootloader' || this.silent) return;
    // Bytes at the wrong rate arrive as noise; a real bootloader ignores them.
    if (this.portBaud !== this.spec.baud) return;
    for (const b of bytes) this.inbox.push(b);
    if (this.spec.bootloader === 'optiboot') this.parseV1();
    else this.parseV2();
  }

  private startBootloader(): void {
    this.resets++;
    this.mode = 'bootloader';
    this.inbox = [];
    this.loadWord = 0;
    this.silent = false;
  }

  private send(bytes: number[]): void {
    if (!this.port || this.silent) return;
    try {
      this.port.emit(Uint8Array.from(bytes));
    } catch {
      // The host closed its end; nothing to answer to.
    }
  }

  private take(n: number): void {
    this.inbox.splice(0, n);
  }

  private writePage(address: number, size: number, data: number[]): boolean {
    if (size !== this.spec.pageSize || data.length !== size) return false;
    if (address % size !== 0 || address + size > this.flash.length) return false;
    // Both bootloaders erase a page as they write it.
    this.flash.fill(0xff, address, address + size);
    this.flash.set(data, address);
    this.pages.push({ address, size });
    return true;
  }

  private afterPage(): void {
    if (this.spec.dropAfterPages !== undefined && this.pages.length >= this.spec.dropAfterPages) {
      this.silent = true;
    }
  }

  // ---- STK500 v1 (Optiboot) ------------------------------------------------

  private parseV1(): void {
    for (;;) {
      const q = this.inbox;
      if (q.length === 0) return;
      const cmd = q[0];
      if (cmd === 0x30 || cmd === 0x50 || cmd === 0x51 || cmd === 0x75) {
        // GET_SYNC, ENTER_PROGMODE, LEAVE_PROGMODE, READ_SIGNATURE: one command byte and EOP.
        if (q.length < 2) return;
        const eop = q[1];
        this.take(2);
        if (eop !== EOP) {
          this.send([NOSYNC]);
          continue;
        }
        if (cmd === 0x75) {
          this.send([INSYNC, ...this.spec.signature, OK]);
        } else {
          this.send([INSYNC, OK]);
          // A real Optiboot does NOT leave its command loop on LEAVE_PROGMODE:
          // the command is acknowledged and the bootloader keeps answering
          // until its watchdog timeout restarts the chip. avrdude depends on
          // that — its verify pass runs after leave-programming-mode, on the
          // same session. So the mode stays 'bootloader' here too.
        }
        continue;
      }
      if (cmd === 0x55) {
        // LOAD_ADDRESS: word address, low byte first, then EOP.
        if (q.length < 4) return;
        const word = q[1] | (q[2] << 8);
        const eop = q[3];
        this.take(4);
        this.loadWord = word;
        this.send(eop === EOP ? [INSYNC, OK] : [NOSYNC]);
        continue;
      }
      if (cmd === 0x64) {
        // PROGRAM_PAGE: size (big endian), memory type, data, EOP.
        if (q.length < 4) return;
        const size = (q[1] << 8) | q[2];
        const need = 4 + size + 1;
        if (q.length < need) return;
        const memtype = q[3];
        const data = q.slice(4, 4 + size);
        const eop = q[4 + size];
        this.take(need);
        const ok = memtype === FLASH_MEMTYPE && eop === EOP && this.writePage(this.loadWord * 2, size, data);
        this.send([INSYNC, ok ? OK : FAILED]);
        this.afterPage();
        continue;
      }
      if (cmd === 0x74) {
        // READ_PAGE: size (big endian), memory type, EOP. Optiboot answers with
        // INSYNC, the bytes, OK — the command the verify pass uses.
        if (q.length < 5) return;
        const size = (q[1] << 8) | q[2];
        const memtype = q[3];
        const eop = q[4];
        this.take(5);
        if (memtype !== FLASH_MEMTYPE || eop !== EOP) {
          this.send([NOSYNC]);
          continue;
        }
        const at = (this.loadWord * 2) % this.flash.length;
        this.send([INSYNC, ...Array.from(this.flash.subarray(at, at + size)), OK]);
        continue;
      }
      // Anything else is not a command this bootloader knows.
      this.take(1);
      this.send([NOSYNC]);
    }
  }

  // ---- STK500 v2 (stk500boot) ----------------------------------------------

  private parseV2(): void {
    for (;;) {
      const q = this.inbox;
      if (q.length === 0) return;
      if (q[0] !== START) {
        this.take(1);
        continue;
      }
      if (q.length < 5) return;
      const size = (q[2] << 8) | q[3];
      const total = size + 6;
      if (q.length < total) return;
      const frame = q.slice(0, total);
      this.take(total);
      if (frame[4] !== TOKEN) continue;
      let check = 0;
      for (let i = 0; i < total - 1; i++) check ^= frame[i];
      // A frame with a bad checksum is dropped without a reply.
      if (check !== frame[total - 1]) continue;
      this.command(frame[1], frame.slice(5, 5 + size));
    }
  }

  private reply2(seq: number, body: number[]): void {
    const size = body.length;
    const out = [START, seq, (size >> 8) & 0xff, size & 0xff, TOKEN, ...body];
    let check = 0;
    for (const b of out) check ^= b;
    this.send([...out, check]);
  }

  private command(seq: number, body: number[]): void {
    const id = body[0];
    switch (id) {
      case 0x01: {
        // SIGN_ON: status, then a length-prefixed id string.
        const name = Array.from('AVRISP_2', (c) => c.charCodeAt(0));
        this.reply2(seq, [id, STATUS_OK, name.length, ...name]);
        return;
      }
      case 0x10: {
        // ENTER_PROGMODE_ISP: 11 parameter bytes.
        if (body.length !== 12) {
          this.reply2(seq, [id, STATUS_FAILED]);
          return;
        }
        this.enterParams.push(body.slice(1));
        this.reply2(seq, [id, STATUS_OK]);
        return;
      }
      case 0x11: {
        // LEAVE_PROGMODE_ISP. Like Optiboot, stk500boot acknowledges and stays
        // in its loop until the watchdog restarts the chip; the verify pass
        // reads flash over the same session right after this.
        this.reply2(seq, [id, STATUS_OK]);
        return;
      }
      case 0x06: {
        // LOAD_ADDRESS: 32-bit word address, big endian.
        if (body.length !== 5) {
          this.reply2(seq, [id, STATUS_FAILED]);
          return;
        }
        this.loadWord = ((body[1] << 24) | (body[2] << 16) | (body[3] << 8) | body[4]) >>> 0;
        this.reply2(seq, [id, STATUS_OK]);
        return;
      }
      case 0x1b: {
        // READ_SIGNATURE_ISP: a 4-byte SPI command 0x30 0x00 index 0x00.
        const index = body[4];
        if (body.length !== 6 || body[1] !== 4 || body[2] !== 0x30 || index > 2) {
          this.reply2(seq, [id, STATUS_FAILED]);
          return;
        }
        this.reply2(seq, [id, STATUS_OK, this.spec.signature[index], 0x00]);
        return;
      }
      case 0x13: {
        // PROGRAM_FLASH_ISP: size(2), mode, delay, cmd1..3, poll1..2, then the page.
        const size = (body[1] << 8) | body[2];
        if (body.length !== 10 + size) {
          this.reply2(seq, [id, STATUS_FAILED]);
          return;
        }
        const data = body.slice(10, 10 + size);
        const accepted = this.writePage(this.loadWord * 2, size, data);
        this.reply2(seq, [id, accepted ? STATUS_OK : STATUS_FAILED]);
        this.afterPage();
        return;
      }
      case 0x14: {
        // READ_FLASH_ISP: size(2), then the memory type. Reply is
        // [id, status, size hi, size lo, bytes...] per AVR068.
        const size = (body[1] << 8) | body[2];
        const at = (this.loadWord * 2) % this.flash.length;
        const bytes = Array.from(this.flash.subarray(at, at + size));
        this.reply2(seq, [id, STATUS_OK, (size >> 8) & 0xff, size & 0xff, ...bytes]);
        return;
      }
      default:
        this.reply2(seq, [id, STATUS_UNKNOWN]);
    }
  }
}

class FakePort implements SerialPortLike {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private opened = false;
  private readonly board: FakeAvrBoard;

  constructor(board: FakeAvrBoard) {
    this.board = board;
  }

  async open(options: SerialOptions): Promise<void> {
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
    this.board.attach(this, options.baudRate);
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
    if (signals.dataTerminalReady !== undefined) this.board.setDtr(signals.dataTerminalReady);
  }

  getInfo(): { usbVendorId?: number; usbProductId?: number } {
    const usb = this.board.spec.usb;
    return usb ? { usbVendorId: usb.vendorId, usbProductId: usb.productId } : {};
  }

  emit(bytes: Uint8Array): void {
    this.controller?.enqueue(bytes);
  }
}
