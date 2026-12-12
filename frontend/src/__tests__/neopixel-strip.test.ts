// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import metadata from '../../public/components-metadata.json';
import overrides from '../../../scripts/component-overrides.json';
import '../components/velxio-components/NeoPixelStripElement';
import '../simulation/parts/SensorParts';

const strip = () => document.createElement('velxio-neopixel-strip') as HTMLElement & {
  pinInfo: Array<{name: string; x: number; y: number}>;
  setPixel: (i: number, c: {r: number; g: number; b: number}) => void;
};
const fill = (el: HTMLElement, i: number) => el.shadowRoot!.querySelector(`[data-pixel="${i}"]`)!.getAttribute('fill');
const black = 'rgb(0, 0, 0)';

// Hand-assembled AVR program: write DDRD/PORTD, then issue a WS2812 bit stream
// on D6 at 16 MHz. Each OUT/NOP takes one cycle; timing is 6/14 for a 0,
// 12/8 for a 1. A long low interval separates the two frames.
function firmware(frames: number[][][]): { hex: string; boundary: number } {
  const ldi = (r: number, k: number) => 0xe000 | ((k & 0xf0) << 4) | ((r - 16) << 4) | (k & 15);
  const out = (a: number, r: number) => 0xb800 | ((a & 0x30) << 5) | (r << 4) | (a & 15);
  const words = [ldi(16, 0x40), out(0x0a, 16), ldi(17, 0)];
  let boundary = 0;
  frames.forEach((pixels, frame) => {
    words.push(...Array(1000).fill(0));
    for (const [r, g, b] of pixels) for (const byte of [g, r, b]) {
      for (let bit = 7; bit >= 0; bit--) {
        const one = (byte >> bit) & 1;
        words.push(out(0x0b, 16), ...Array((one ? 12 : 6) - 1).fill(0));
        words.push(out(0x0b, 17), ...Array((one ? 8 : 14) - 1).fill(0));
      }
    }
    if (frame === 0) boundary = words.length;
  });
  words.push(0xcfff); // RJMP to self
  const bytes = words.flatMap((word) => [word & 255, word >> 8]);
  const hex = [] as string[];
  for (let addr = 0; addr < bytes.length; addr += 16) {
    const chunk = bytes.slice(addr, addr + 16);
    const fields = [chunk.length, addr >> 8, addr & 255, 0, ...chunk];
    fields.push((-fields.reduce((a, b) => a + b, 0)) & 255);
    hex.push(':' + fields.map(n => n.toString(16).padStart(2, '0')).join('').toUpperCase());
  }
  return { hex: hex.join('\n') + '\n:00000001FF\n', boundary };
}

describe('WS2812B strip', () => {
  it('is a distinct discoverable output with real, aligned pins and eight pixels', () => {
    const m = metadata.components.find(c => c.id === 'neopixel-strip')!;
    expect(m).toMatchObject({ tagName: 'velxio-neopixel-strip', category: 'output', pinCount: 3 });
    expect(overrides._customComponents.some(c => c.id === m.id)).toBe(true);
    const el = strip();
    expect(el.pinInfo.map(p => p.name)).toEqual(['VCC', 'DIN', 'GND']);
    for (const p of el.pinInfo) {
      expect(el.shadowRoot!.querySelector(`circle[cx="${p.x}"][cy="${p.y}"]`)).not.toBeNull();
    }
    expect(el.shadowRoot!.querySelectorAll('[data-pixel]')).toHaveLength(8);
    el.setPixel(1, { r: 20, g: 50, b: 90 });
    el.setPixel(8, { r: 255, g: 0, b: 0 });
    expect(fill(el, 0)).toBe(black);
    expect(fill(el, 1)).toBe('rgb(20, 50, 90)');
    expect(fill(el, 7)).toBe(black);
  });

  it('executes real AVR instructions and displays independent GRB pixels across reset gaps', () => {
    const a = [[255, 0, 0], [0, 255, 0], [0, 0, 255]];
    const b = [[0, 0, 0], [10, 20, 30], [255, 255, 255]];
    const program = firmware([a, b]);
    const sim = new AVRSimulator(new PinManager());
    sim.loadHex(program.hex);
    const el = strip();
    const detach = PartSimulationRegistry.get('neopixel-strip')!.attachEvents!(el, sim, p => p === 'DIN' ? 6 : null, 'strip-test');
    for (let i = 0; i < program.boundary; i++) sim.step();
    expect([fill(el, 0), fill(el, 1), fill(el, 2)]).toEqual(['rgb(255, 0, 0)', 'rgb(0, 255, 0)', 'rgb(0, 0, 255)']);
    for (let i = program.boundary; i < 11000; i++) sim.step();
    expect([fill(el, 0), fill(el, 1), fill(el, 2)]).toEqual([black, 'rgb(10, 20, 30)', 'rgb(255, 255, 255)']);
    expect(fill(el, 3)).toBe(black);
    detach();
  });
});
