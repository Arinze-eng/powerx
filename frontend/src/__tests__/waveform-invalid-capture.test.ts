import { describe, expect, it } from 'vitest';
import { spanStats } from '../simulation/spice/waveformStats';

describe('waveform capture validation', () => {
  it('rejects incomplete, non-finite or reversed captures', () => {
    const span = { from: 0, to: 2 };
    expect(spanStats([0, 1, 2], [1, 2], span)).toBeNull();
    expect(spanStats([0, 2, 1], [1, 2, 3], span)).toBeNull();
    expect(spanStats([0, NaN, 2], [1, 2, 3], span)).toBeNull();
    expect(spanStats([0, 1, 2], [1, Infinity, 3], span)).toBeNull();
  });
});
