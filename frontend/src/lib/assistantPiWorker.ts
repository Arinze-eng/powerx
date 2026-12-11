/** Dedicated, single-use RP2040 serial observer. No application stores or DOM. */
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { PinManager } from '../simulation/PinManager';

const MAX_FLASH = 2 * 1024 * 1024;
const MAX_SERIAL = 8000;
const MAX_SECONDS = 10;

type Start = { type: 'start'; binary: string; seconds: number };
type WorkerPort = {
  onmessage: ((event: MessageEvent<Start>) => void) | null;
  postMessage: (message: unknown) => void;
};
const port = globalThis as unknown as WorkerPort;
let used = false;

port.onmessage = (event) => {
  if (used) return; // A lease never replays or reloads a second image.
  used = true;
  const { binary, seconds } = event.data ?? {};
  try {
    if (
      event.data?.type !== 'start' ||
      typeof binary !== 'string' ||
      binary.length > Math.ceil(MAX_FLASH / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(binary) ||
      !Number.isFinite(seconds) ||
      seconds <= 0 ||
      seconds > MAX_SECONDS
    )
      throw new Error('invalid request');
    const raw = atob(binary);
    // Arduino .bin is a raw XIP image starting with boot2, not UF2 blocks or ELF.
    if (
      raw.length < 264 ||
      raw.length > MAX_FLASH ||
      raw.slice(0, 8) === 'UF2\nWQ]\x9e' ||
      raw.slice(0, 4) === '\x7fELF'
    )
      throw new Error('invalid firmware');
    // RP2040 ROM validates boot2's CRC-32/MPEG-2 before executing it. Reject
    // corrupted and arbitrary non-XIP images rather than report a false run.
    let crc = 0xffffffff;
    for (let i = 0; i < 252; i++) {
      crc = (crc ^ (raw.charCodeAt(i) << 24)) >>> 0;
      for (let bit = 0; bit < 8; bit++)
        crc = ((crc << 1) ^ (crc & 0x80000000 ? 0x04c11db7 : 0)) >>> 0;
    }
    const word = (offset: number) =>
      (raw.charCodeAt(offset) |
        (raw.charCodeAt(offset + 1) << 8) |
        (raw.charCodeAt(offset + 2) << 16) |
        (raw.charCodeAt(offset + 3) << 24)) >>>
      0;
    const sp = word(256),
      reset = word(260);
    if (
      crc !== word(252) ||
      sp < 0x20000000 ||
      sp > 0x20042000 ||
      !(reset & 1) ||
      (reset & ~1) < 0x10000000 ||
      (reset & ~1) >= 0x10000000 + raw.length
    )
      throw new Error('invalid firmware');
    const simulator = new RP2040Simulator(new PinManager());
    const output: number[] = [];
    let truncated = false;
    let unsupportedOutput = false;
    simulator.onSerialData = (character, uart) => {
      // The worker observes UART0/Serial1, never aliases USB Serial to it.
      // An actual USB output callback is not a UART byte: fail closed.
      if (uart === undefined) {
        unsupportedOutput = true;
        return;
      }
      if (uart !== 0) return;
      for (let i = 0; i < character.length; i++) {
        const byte = character.charCodeAt(i);
        if (byte > 255) {
          unsupportedOutput = true;
          return;
        }
        if (output.length < MAX_SERIAL) output.push(byte);
        else truncated = true;
      }
    };
    simulator.loadBinary(binary);
    const target = Math.ceil(seconds * simulator.getClockHz());
    let stalled = 0;
    const next = () => {
      try {
        // Bound each synchronous batch so cancellation/termination can win.
        for (let i = 0; i < 10 && simulator.getCurrentCycles() < target; i++) {
          const remaining = target - simulator.getCurrentCycles();
          const frame = simulator.runFrameForTime(
            Math.min(1, remaining / (simulator.getClockHz() / 1000)),
          );
          if (unsupportedOutput) throw new Error('unsupported serial output');
          if (frame.cyclesAdvanced <= 0) {
            if (++stalled >= 2) throw new Error('clock stalled');
          } else stalled = 0;
        }
        if (simulator.getCurrentCycles() >= target) {
          port.postMessage({ type: 'done', serialBytes: Uint8Array.from(output), truncated });
        } else setTimeout(next, 0);
      } catch {
        port.postMessage({ type: 'error' });
      }
    };
    next();
  } catch {
    port.postMessage({ type: 'error' });
  }
};
