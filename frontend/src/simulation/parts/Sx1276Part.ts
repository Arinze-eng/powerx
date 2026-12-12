/** SX1276 LoRa-only, in-memory radio. No network, timers or external I/O. */
import { attachSpiDevice } from '../buses';
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { RadioSession } from './RadioSession';
import type { SpiDevice } from '../buses/types';

const loraKey = Symbol('lora');
const writable = new Set([
  0x01, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x11, 0x1d, 0x1e, 0x1f, 0x20,
  0x21, 0x22, 0x23, 0x24, 0x26, 0x31, 0x37, 0x39, 0x40, 0x4d,
]);
export class Sx1276 implements SpiDevice {
  private regs = new Uint8Array(128);
  private fifo = new Uint8Array(256);
  private address: number | null = null;
  private write = false;
  private alive = true;
  private dio: (high: boolean) => void;
  private peers: Set<Sx1276>;
  private online: () => boolean;
  constructor(
    dio: (high: boolean) => void = () => {},
    peers = new Set<Sx1276>(),
    online: () => boolean = () => true,
  ) {
    this.peers = peers;
    this.online = online;
    this.dio = dio;
    this.reset();
    this.peers.add(this);
  }
  reset() {
    this.regs.fill(0);
    this.fifo.fill(0);
    this.regs.set([0x6c, 0x80, 0x00], 0x06); // 434 MHz reset frequency
    this.regs[0x01] = 0x01;
    this.regs[0x0e] = 0x80;
    this.regs[0x0f] = 0;
    this.regs[0x1d] = 0x72;
    this.regs[0x1e] = 0x74;
    this.regs[0x26] = 0x04;
    this.regs[0x20] = 0;
    this.regs[0x21] = 8;
    this.regs[0x22] = 1;
    this.regs[0x39] = 0x12;
    this.regs[0x42] = 0x12;
    this.address = null;
    this.updateDio();
  }
  boardReset() {
    this.reset();
  }
  dispose() {
    this.alive = false;
    this.peers.delete(this);
    this.dio(false);
  }
  select() {
    this.address = null;
  }
  deselect() {
    this.address = null;
  }
  peekMiso() {
    return this.address === null || this.write ? 0 : this.read(this.address, false);
  }
  transfer(byte: number, bits: number): number {
    if (!this.alive || !this.online() || bits !== 8) return 0;
    byte &= 255;
    if (this.address === null) {
      this.address = byte & 0x7f;
      this.write = !!(byte & 0x80);
      return 0;
    }
    const a = this.address;
    const value = this.write ? 0 : this.read(a, true);
    if (this.write) this.put(a, byte);
    if (a !== 0) this.address = (a + 1) & 0x7f;
    return value;
  }
  private read(a: number, advance: boolean) {
    if (a === 0) {
      const ptr = this.regs[0x0d];
      const v = this.fifo[ptr];
      if (advance) this.regs[0x0d] = (ptr + 1) & 255;
      return v;
    }
    return this.regs[a];
  }
  private put(a: number, v: number) {
    if (a === 0) {
      const ptr = this.regs[0x0d];
      this.fifo[ptr] = v;
      this.regs[0x0d] = (ptr + 1) & 255;
      return;
    }
    if (a === 0x12) {
      this.regs[a] &= ~v;
      this.updateDio();
      return;
    }
    if (!writable.has(a)) return;
    this.regs[a] = v;
    if (a === 0x11 || a === 0x40) this.updateDio();
    if (a === 0x01 && (v & 0x80) !== 0 && (v & 7) === 3) this.transmit();
  }
  private updateDio() {
    const mapping = (this.regs[0x40] >> 6) & 3;
    const flag = mapping === 0 ? 0x40 : mapping === 1 ? 0x08 : 0;
    this.dio(!!(flag & this.regs[0x12] & ~this.regs[0x11]));
  }
  private compatible(other: Sx1276) {
    return [0x06, 0x07, 0x08, 0x1d, 0x1e, 0x26, 0x39].every((a) => this.regs[a] === other.regs[a]);
  }
  private transmit() {
    const n = this.regs[0x22],
      start = this.regs[0x0e];
    const packet = Uint8Array.from({ length: n }, (_, i) => this.fifo[(start + i) & 255]);
    for (const p of this.peers)
      if (
        p !== this &&
        p.alive &&
        p.online() &&
        p.regs[1] & 0x80 &&
        [5, 6].includes(p.regs[1] & 7) &&
        this.compatible(p)
      )
        p.receive(packet);
    this.regs[0x12] |= 0x08;
    this.regs[1] = (this.regs[1] & 0xf8) | 1;
    this.updateDio();
  }
  private receive(packet: Uint8Array) {
    // One unread packet only: do not overwrite a pending RxDone.
    if (this.regs[0x12] & 0x40) return;
    const start = this.regs[0x0f];
    packet.forEach((v, i) => {
      this.fifo[(start + i) & 255] = v;
    });
    this.regs[0x10] = start;
    this.regs[0x13] = packet.length;
    this.regs[0x19] = 0;
    this.regs[0x1a] = 100; // deterministic SNR/RSSI registers
    this.regs[0x12] |= 0x40;
    if ((this.regs[1] & 7) === 6) this.regs[1] = (this.regs[1] & 0xf8) | 1;
    this.updateDio();
  }
}

PartSimulationRegistry.register('sx1276', {
  attachEvents: (_el, sim, getPin, id, getResolver, radioContext) => {
    const session = radioContext?.session ?? new RadioSession();
    const peers = session.get(loraKey, () => new Set<Sx1276>());
    const pin = getPin('DIO0');
    const radio = new Sx1276(
      (level) => {
        if (pin !== null && pin >= 0) sim.setPinState(pin, level);
      },
      peers,
      () =>
        (radioContext?.isActive?.() ?? true) &&
        (typeof sim.isRunning !== 'function' || sim.isRunning()),
    );
    let unsub: (() => void) | undefined;
    let handle: ReturnType<typeof attachSpiDevice>;
    try {
      const reset = getResolver?.('RESET');
      unsub = reset?.onChange((state) => {
        if (state === 'LOW') radio.reset();
      });
      handle = attachSpiDevice(
        {
          owner: id,
          componentId: id,
          pins: { sck: 'SCK', mosi: 'MOSI', miso: 'MISO', cs: 'NSS' },
          modes: [0],
          csWhenFloating: 'deselected',
        },
        radio,
      );
    } catch (error) {
      try {
        unsub?.();
      } finally {
        radio.dispose();
      }
      throw error;
    }
    return session.track(
      radioContext?.boardId ?? null,
      () => radio.reset(),
      () => {
        try {
          unsub?.();
        } finally {
          try {
            handle.dispose();
          } finally {
            radio.dispose();
          }
        }
      },
    );
  },
});
