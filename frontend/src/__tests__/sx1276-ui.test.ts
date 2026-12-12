// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import '../components/velxio-components/Sx1276Element';
import metadata from '../../public/components-metadata.json';
import main from '../main.tsx?raw';
describe('SX1276 catalog and wireable pads', () => {
  it('registers the production element and eight exact pads', () => {
    expect(main).toContain("import './components/velxio-components/Sx1276Element';");
    const e = metadata.components.find((c) => c.id === 'sx1276')!;
    expect(e.pinCount).toBe(8);
    const el = document.createElement(e.tagName) as HTMLElement & {
      pinInfo: { name: string; x: number; y: number }[];
    };
    document.body.append(el);
    expect(el.pinInfo.map((p) => p.name)).toEqual([
      'VCC',
      'GND',
      'SCK',
      'MOSI',
      'MISO',
      'NSS',
      'RESET',
      'DIO0',
    ]);
    expect(el.pinInfo.map((p) => [p.x, p.y])).toEqual(
      Array.from({ length: 8 }, (_, i) => [10, 14 + i * 18]),
    );
    expect(el.shadowRoot?.textContent).toContain('SX1276');
    el.remove();
  });
});
