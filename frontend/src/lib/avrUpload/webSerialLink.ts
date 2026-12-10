/**
 * AvrLink over the Web Serial API. The Web Serial types are not in the TS DOM
 * lib yet, so the subset used here is declared locally.
 */
import { AvrUploadError, type AvrLink } from './avrLink';

export interface SerialOptions {
  baudRate: number;
  dataBits?: 7 | 8;
  stopBits?: 1 | 2;
  parity?: 'none' | 'even' | 'odd';
  flowControl?: 'none' | 'hardware';
}

export interface SerialPortLike {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  open(options: SerialOptions): Promise<void>;
  close(): Promise<void>;
  setSignals(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void>;
  /** The USB ids of the port, when it is a USB device. */
  getInfo?(): { usbVendorId?: number; usbProductId?: number };
}

export interface SerialLike {
  requestPort(options?: { filters?: Array<{ usbVendorId?: number }> }): Promise<SerialPortLike>;
}

/** The Web Serial object, or null where the browser lacks it. */
export function getSerial(): SerialLike | null {
  const nav = globalThis.navigator as (Navigator & { serial?: SerialLike }) | undefined;
  return nav?.serial ?? null;
}

export class WebSerialLink implements AvrLink {
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly buffer: number[] = [];
  private waiters: Array<() => void> = [];
  private ended = false;
  private closed = false;

  private readonly port: SerialPortLike;

  private constructor(port: SerialPortLike) {
    if (!port.readable || !port.writable) throw new AvrUploadError('input', 'The serial port has no readable or writable stream.');
    this.port = port;
    this.reader = port.readable.getReader();
    this.writer = port.writable.getWriter();
    void this.pump();
  }

  /** Open the port at `baud` and start reading. */
  static async open(port: SerialPortLike, baud: number): Promise<WebSerialLink> {
    await port.open({ baudRate: baud, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' });
    try {
      return new WebSerialLink(port);
    } catch (error) {
      // Do not leave the port open when the link cannot be built on it.
      await port.close().catch(() => undefined);
      throw error;
    }
  }

  private async pump(): Promise<void> {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value) for (const b of value) this.buffer.push(b);
        this.wake();
      }
    } catch {
      // Treated as the end of the stream below; reads then fail.
    } finally {
      this.ended = true;
      this.wake();
    }
  }

  private wake(): void {
    const waiting = this.waiters;
    this.waiters = [];
    for (const resolve of waiting) resolve();
  }

  private waitForData(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve();
      }, ms);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.waiters.push(done);
    });
  }

  async write(bytes: Uint8Array): Promise<void> {
    await this.writer.write(bytes);
  }

  async read(n: number, timeoutMs: number): Promise<Uint8Array | null> {
    const deadline = Date.now() + timeoutMs;
    while (this.buffer.length < n) {
      if (this.ended) throw new AvrUploadError('protocol', 'The serial connection was lost.');
      const left = deadline - Date.now();
      if (left <= 0) return null;
      await this.waitForData(left);
    }
    return Uint8Array.from(this.buffer.splice(0, n));
  }

  drain(): void {
    this.buffer.length = 0;
  }

  /**
   * Auto-reset pulse: DTR released, asserted for 2 ms, released, then wait
   * for the bootloader to start. Same timing as avrdude's wiring programmer.
   */
  async resetBoard(): Promise<void> {
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
    await this.sleep(50);
    await this.port.setSignals({ dataTerminalReady: true });
    await this.sleep(2);
    await this.port.setSignals({ dataTerminalReady: false });
    await this.sleep(150);
    this.drain();
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.reader.cancel().catch(() => undefined);
    this.reader.releaseLock();
    this.writer.releaseLock();
    await this.port.close();
    this.wake();
  }
}
