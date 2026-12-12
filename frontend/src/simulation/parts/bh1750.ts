import type { I2CDevice } from '../I2CBusManager';

/** BH1750FVI command-oriented (not register-addressed) light sensor.
 * Conversion is instantaneous: continuous mode samples at each read START;
 * one-shot mode samples at the command. No optical noise or conversion delay.
 */
export class VirtualBH1750 implements I2CDevice {
  illumination = 100;
  private powered = false;
  private mode = 0;
  private mtreg = 69;
  private sample = 0;
  private readIndex = 0;
  address: number;
  constructor(address = 0x23) {
    this.address = address;
  }
  private measure(): void {
    const lux = Number.isFinite(this.illumination) ? Math.max(0, this.illumination) : 0;
    const factor = this.mode === 0x11 || this.mode === 0x21 ? 2 : 1;
    this.sample = Math.min(65535, Math.floor(((lux * 1.2 * this.mtreg) / 69) * factor));
  }
  start(read: boolean): void {
    if (read) {
      if (this.powered && this.mode >= 0x10 && this.mode <= 0x13) this.measure();
      this.readIndex = 0;
    }
  }
  writeByte(value: number): boolean {
    const cmd = value & 0xff;
    if (cmd === 0x00) {
      this.powered = false;
      this.mode = 0;
    } else if (cmd === 0x01) this.powered = true;
    else if (cmd === 0x07) {
      if (this.powered) this.sample = 0;
    } else if ((cmd & 0xf8) === 0x40) this.mtreg = (this.mtreg & 0x1f) | ((cmd & 7) << 5);
    else if ((cmd & 0xe0) === 0x60) this.mtreg = (this.mtreg & 0xe0) | (cmd & 0x1f);
    else if ([0x10, 0x11, 0x13, 0x20, 0x21, 0x23].includes(cmd)) {
      this.powered = true;
      this.mode = cmd;
      this.measure();
      if (cmd >= 0x20) this.powered = false;
    }
    return true;
  }
  readByte(): number {
    const byte = this.readIndex++ % 2 === 0 ? this.sample >> 8 : this.sample;
    return byte & 0xff;
  }
}
