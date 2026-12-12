/** Narrow MFRC522 SPI / ISO14443-A single-card UID model. See docs/components/mfrc522.md. */
import type { SpiDevice } from '../buses/types';

/** ISO14443-A CRC, low byte first, preset 0x6363. */
export function crcA(data: readonly number[]): number[] {
  let crc = 0x6363;
  for (const byte of data) {
    let v = byte ^ (crc & 0xff);
    v ^= (v << 4) & 0xff;
    crc = ((crc >>> 8) ^ (v << 8) ^ (v << 3) ^ (v >>> 4)) & 0xffff;
  }
  return [crc & 0xff, crc >>> 8];
}

export function parseUid(value: string): number[] | null {
  const s = value.trim().replace(/[\s:-]/g, '');
  if (!/^[0-9a-fA-F]{8}$/.test(s) || s.slice(0, 2).toLowerCase() === '88') return null;
  return Array.from({ length: 4 }, (_, i) => parseInt(s.slice(i * 2, i * 2 + 2), 16));
}

export class Mfrc522 implements SpiDevice {
  private regs = new Uint8Array(64);
  private fifo: number[] = [];
  private address: number | null = null;
  private reading = false;
  private uid = [0xde, 0xad, 0xbe, 0xef];
  private present = true;
  private cardState: 'idle' | 'ready' | 'active' | 'halt' = 'idle';
  private resetLow = false;
  constructor() {
    this.reset();
  }
  setCard(present: boolean, uid: number[]): void {
    if (
      uid.length !== 4 ||
      uid[0] === 0x88 ||
      uid.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
    )
      throw new Error('UID must be four bytes');
    if (this.present !== present || uid.some((n, i) => n !== this.uid[i])) this.cardState = 'idle';
    this.present = present;
    this.uid = [...uid];
  }
  setReset(low: boolean): void {
    this.resetLow = low;
    if (low) this.reset();
  }
  reset(): void {
    this.regs.fill(0);
    this.fifo = [];
    this.address = null;
    this.reading = false;
    this.cardState = 'idle';
    this.regs[0x01] = 0x20; // CommandReg: RcvOff
    this.regs[0x0b] = 0x08; // WaterLevelReg
    this.regs[0x11] = 0x3f; // ModeReg
    this.regs[0x26] = 0x48; // RFCfgReg
    this.regs[0x37] = 0x92; // VersionReg: MFRC522 v2.0
  }
  boardReset(): void {
    this.reset();
  }
  select(): void {
    this.address = null;
    this.reading = false;
  }
  deselect(): void {
    this.address = null;
    this.reading = false;
  }
  peekMiso(): number | null {
    if (this.resetLow) return null;
    if (this.address === null || !this.reading) return 0;
    return this.read(this.address, false);
  }
  transfer(mosi: number, bits: number): number | null {
    if (this.resetLow) return null;
    if (bits !== 8) return 0;
    if (this.address === null) {
      this.address = (mosi >> 1) & 0x3f;
      this.reading = !!(mosi & 0x80);
      return 0;
    }
    if (this.reading) {
      const answer = this.read(this.address, true);
      if (mosi & 0x80) this.address = (mosi >> 1) & 0x3f;
      return answer;
    }
    this.write(this.address, mosi & 255);
    return 0;
  }
  private read(reg: number, consume: boolean): number {
    if (reg === 0x09) return (consume ? this.fifo.shift() : this.fifo[0]) ?? 0;
    if (reg === 0x0a) return this.fifo.length;
    return this.regs[reg];
  }
  private write(reg: number, value: number): void {
    if (reg === 0x09) {
      if (this.fifo.length < 64) this.fifo.push(value);
      else this.regs[0x06] |= 0x10;
      return;
    }
    if (reg === 0x0a) {
      if (value & 0x80) {
        this.fifo = [];
        this.regs[0x06] &= ~0x10;
      }
      return;
    }
    if (reg === 0x04 || reg === 0x05) {
      // IRQ Set1/Set2: bit7 sets rather than clears
      this.regs[reg] =
        value & 0x80 ? this.regs[reg] | (value & 0x7f) : this.regs[reg] & ~(value & 0x7f);
      return;
    }
    if (reg === 0x37 || reg === 0x06 || reg === 0x21 || reg === 0x22) return;
    const oldValue = this.regs[reg];
    this.regs[reg] = value;
    if (reg === 0x14 && (oldValue & 3) === 3 && (value & 3) !== 3) this.cardState = 'idle';
    if (reg === 0x01 && (value & 0x0f) === 0x0f) {
      this.reset();
      return;
    }
    if (reg === 0x01 && (value & 0x0f) === 0x03) {
      const [lo, hi] = crcA(this.fifo);
      this.regs[0x22] = lo;
      this.regs[0x21] = hi;
      this.regs[0x05] |= 0x04;
    }
    if (reg === 0x0d && value & 0x80 && (this.regs[0x01] & 0x0f) === 0x0c) this.transceive();
    if (reg === 0x01 && (value & 0x0f) === 0x0e) {
      this.fifo = [];
      this.regs[0x04] |= 0x01;
    }
  }
  private transceive(): void {
    const tx = this.fifo;
    this.fifo = [];
    this.regs[0x06] = 0;
    this.regs[0x0c] &= 0xf8;
    let response: number[] | null = null;
    if (this.present && (this.regs[0x14] & 3) === 3) {
      if (tx.length === 1 && (tx[0] === 0x26 || tx[0] === 0x52) && (this.regs[0x0d] & 7) === 7) {
        if (tx[0] === 0x52 || this.cardState === 'idle') {
          this.cardState = 'ready';
          response = [0x04, 0x00];
        }
      } else if (
        this.cardState === 'ready' &&
        tx.length === 2 &&
        tx[0] === 0x93 &&
        tx[1] === 0x20
      ) {
        response = [...this.uid, this.uid.reduce((a, b) => a ^ b, 0)];
      } else if (
        this.cardState === 'ready' &&
        tx.length === 9 &&
        tx[0] === 0x93 &&
        tx[1] === 0x70 &&
        this.uid.every((n, i) => tx[2 + i] === n) &&
        tx[6] === this.uid.reduce((a, b) => a ^ b, 0) &&
        crcA(tx.slice(0, 7)).every((n, i) => tx[7 + i] === n)
      ) {
        this.cardState = 'active';
        response = [0x08, ...crcA([0x08])];
      } else if (
        this.cardState === 'active' &&
        tx.length === 4 &&
        tx[0] === 0x50 &&
        tx[1] === 0 &&
        crcA(tx.slice(0, 2)).every((n, i) => tx[2 + i] === n)
      ) {
        this.cardState = 'halt';
      }
    }
    if (response) {
      this.fifo = response;
      this.regs[0x04] |= 0x30;
    } else this.regs[0x04] |= 0x01; // no reply: TimerIRq (instantaneous, no RF timing)
  }
}
