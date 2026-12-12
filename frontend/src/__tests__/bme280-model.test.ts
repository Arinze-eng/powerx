import { describe, it, expect } from 'vitest';
import { VirtualBME280, VirtualBMP280 } from '../simulation/I2CBusManager';

function write(d: VirtualBMP280, reg: number, v: number) { d.writeByte(reg); d.writeByte(v); d.stop(); }
function read(d: VirtualBMP280, reg: number, n = 1) { d.writeByte(reg); d.stop(); d.start(true); const out = Array.from({length:n}, () => d.readByte()); d.stop(); return out; }

describe('BME280 register model', () => {
  it('has distinct chip identity and Bosch humidity NVM layout', () => {
    const d = new VirtualBME280(0x77);
    expect(d.address).toBe(0x77);
    expect(read(d, 0xd0)).toEqual([0x60]);
    expect(read(d, 0xa1)).toEqual([75]);
    expect(read(d, 0xfd, 2)).toEqual([0x80, 0]);
    expect(read(d, 0xe1, 7)).toEqual([0x6a,1,0,0x14,0x25,3,30]);
    const bmp = new VirtualBMP280();
    expect(read(bmp, 0xd0)).toEqual([0x58]);
    expect(read(bmp, 0xa1)).toEqual([0]);
  });
  it('latches humidity config on ctrl_meas, freezes forced results and resets', () => {
    const d = new VirtualBME280();
    write(d, 0xf2, 1); write(d, 0xf4, 0x25);
    expect(read(d,0xf4)[0] & 3).toBe(0);
    const first = read(d, 0xf7, 8);
    d.temperatureC = -5; d.pressureHPa = 900; d.humidityRH = 85;
    expect(read(d, 0xf7, 8)).toEqual(first);
    write(d, 0xf4, 0x25);
    expect(read(d, 0xf7, 8)).not.toEqual(first);
    write(d, 0xe0, 0xb6);
    expect(read(d, 0xd0)).toEqual([0x60]);
    expect(read(d, 0xf2)).toEqual([0]);
    expect(read(d, 0xe1, 2)).toEqual([0x6a,1]);
  });
  it('normal mode follows sliders, and ctrl_hum requires a ctrl_meas write', () => {
    const d = new VirtualBME280();
    write(d, 0xf4, 0x27);
    expect(read(d, 0xfd, 2)).toEqual([0x80,0]);
    write(d, 0xf2, 1);
    expect(read(d, 0xfd, 2)).toEqual([0x80,0]);
    write(d, 0xf4, 0x27);
    const first = read(d, 0xfd, 2);
    d.humidityRH = 80;
    expect(read(d, 0xfd, 2)).not.toEqual(first);
  });
  it.each([
    [24, 1013.25, 50, [100,42,144,126,20,128,116,179]],
    [-5, 900, 85, [110,98,64,103,144,0,143,208]],
    [31.5, 990, 75, [105,13,240,131,237,128,133,238]],
  ])('matches worker register bytes at %s C, %s hPa, %s percent', (temp, pressure, humidity, expected) => {
    const d = new VirtualBME280();
    d.temperatureC = temp as number; d.pressureHPa = pressure as number; d.humidityRH = humidity as number;
    write(d, 0xf2, 1); write(d, 0xf4, 0x27);
    expect(read(d, 0xf7, 8)).toEqual(expected);
  });

});
