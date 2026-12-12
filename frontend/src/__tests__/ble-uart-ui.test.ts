// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import '../components/velxio-components/BleUartElement';
import metadata from '../../public/components-metadata.json';
import mainSource from '../main.tsx?raw';

describe('BLE UART catalog and wireable element', () => {
  it('registers the element from the production entry', () => {
    expect(mainSource).toContain("import './components/velxio-components/BleUartElement';");
  });
  it('exposes the four labeled pins on an actual registered custom element', () => {
    const entry = metadata.components.find((c) => c.id === 'ble-uart-virtual')!;
    expect(entry.tagName).toBe('velxio-ble-uart-virtual');
    expect(entry.pinCount).toBe(4);
    const el = document.createElement(entry.tagName) as HTMLElement & {
      pinInfo: Array<{ name: string; x: number; y: number }>;
    };
    document.body.appendChild(el);
    expect(el.pinInfo.map((p) => p.name)).toEqual(['VCC', 'GND', 'TX', 'RX']);
    expect(el.pinInfo.map(({ x, y }) => [x, y])).toEqual([
      [10, 22],
      [10, 42],
      [10, 62],
      [10, 82],
    ]);
    for (const p of el.pinInfo) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeGreaterThanOrEqual(0);
    }
    expect(el.shadowRoot?.querySelector('svg')?.textContent).toContain('BLE UART');
    el.remove();
  });
});
