// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import '../components/velxio-components/Bh1750Element';

describe('BH1750 element', () => {
  it('exposes four distinct wireable pins with power signals', () => {
    const el = document.createElement('velxio-bh1750') as HTMLElement & {
      pinInfo: Array<{ name: string; x: number; y: number; signals: unknown[] }>;
    };
    expect(el.pinInfo.map((p) => p.name)).toEqual(['VCC', 'GND', 'SCL', 'SDA']);
    expect(new Set(el.pinInfo.map((p) => `${p.x},${p.y}`)).size).toBe(4);
    expect(el.pinInfo[0].signals).toEqual([{ type: 'power', signal: 'VCC' }]);
    expect(el.pinInfo[1].signals).toEqual([{ type: 'power', signal: 'GND' }]);
    expect(el.shadowRoot?.querySelector('svg')).not.toBeNull();
  });
});
