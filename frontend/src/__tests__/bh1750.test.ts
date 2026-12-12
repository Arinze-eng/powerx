import { describe, it, expect } from 'vitest';
import metadata from '../../public/components-metadata.json';
import { VirtualBH1750 } from '../simulation/parts/bh1750';
import { i2cTargetOf } from '../simulation/parts/i2cPart';
import { getSensorControl } from '../simulation/sensorControlConfig';
import { i2cSensorAddress } from '../store/useSimulatorStore';

function wire(d: VirtualBH1750) {
  const target = i2cTargetOf(d);
  const command = (...bytes: number[]) => {
    target.start(d.address, false);
    bytes.forEach((b) => expect(target.write(b)).toBe(true));
    target.stop();
  };
  const read = () => {
    target.start(d.address, true);
    const n = (target.read() << 8) | target.read();
    target.stop();
    return n;
  };
  return { command, read };
}
describe('BH1750 protocol', () => {
  it('supports common library modes, MTreg, power, reset, one-shot and saturation', () => {
    const d = new VirtualBH1750();
    const { command, read } = wire(d);
    d.illumination = 100;
    for (const mode of [0x10, 0x13, 0x20, 0x23]) {
      command(mode);
      expect(read()).toBe(120);
    }
    for (const mode of [0x11, 0x21]) {
      command(mode);
      expect(read()).toBe(240);
    }
    command(0x42, 0x6a); // MTreg 74; the normal library compensation is 69 / 74
    command(0x10);
    expect(read()).toBe(Math.floor((120 * 74) / 69));
    d.illumination = 10000;
    expect(read()).toBe(Math.floor((12000 * 74) / 69));
    command(0x20);
    const saved = read();
    d.illumination = 1;
    expect(read()).toBe(saved);
    command(1, 7);
    expect(read()).toBe(0);
    d.illumination = 100000;
    command(0x11);
    expect(read()).toBe(65535);
    command(0);
    d.illumination = 0;
    expect(read()).toBe(65535);
  });
  it('ships catalog metadata and address selection and editable input', () => {
    const entry = metadata.components.find((c) => c.id === 'bh1750');
    expect(entry?.tagName).toBe('velxio-bh1750');
    expect(entry?.pinCount).toBe(4);
    expect(entry?.properties.find((p) => p.name === 'i2cAddress')?.label).toContain('restart');
    expect(i2cSensorAddress('bh1750', {})).toBe(0x23);
    expect(i2cSensorAddress('bh1750', { i2cAddress: '0x5c' })).toBe(0x5c);
    expect(i2cSensorAddress('bh1750', { i2cAddress: '0x30' })).toBe(0x23);
    expect(getSensorControl('bh1750')?.defaultValues.illumination).toBe(100);
  });
});
