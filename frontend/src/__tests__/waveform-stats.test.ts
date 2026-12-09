/**
 * Unit tests for `waveformStats.ts` — the time-domain helpers that instrument
 * components (Voltmeter, Ammeter, Overlay) use to display AC values.
 */
import { describe, it, expect } from 'vitest';
import {
  rms,
  mean,
  peak,
  peakToPeak,
  isAC,
  spanStats,
  subtract,
  interpolateAt,
} from '../simulation/spice/waveformStats';

/** Generate `n` samples of a sine wave with amplitude `amp` and DC offset `dc`. */
function sine(n: number, amp: number, dc = 0): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    out.push(dc + amp * Math.sin((2 * Math.PI * i) / n));
  }
  return out;
}

describe('rms', () => {
  it('returns 0 for an empty array', () => {
    expect(rms([])).toBe(0);
  });

  it('returns |x| for a single DC sample', () => {
    expect(rms([5])).toBe(5);
    expect(rms([-3])).toBe(3);
  });

  it('returns |x| for a constant waveform', () => {
    expect(rms([2, 2, 2, 2])).toBe(2);
  });

  it('returns amp/√2 for a pure sine (classic AC RMS)', () => {
    const samples = sine(1024, 5);
    expect(rms(samples)).toBeCloseTo(5 / Math.sqrt(2), 2);
  });

  it('returns sqrt(amp²/2 + dc²) for sine + DC offset', () => {
    const samples = sine(1024, 5, 3);
    const expected = Math.sqrt(25 / 2 + 9);
    expect(rms(samples)).toBeCloseTo(expected, 2);
  });
});

describe('spanStats (piecewise-linear time integration)', () => {
  it('rejects incomplete, non-finite or reversed captures', () => {
    const span = { from: 0, to: 2 };
    expect(spanStats([0, 1, 2], [1, 2], span)).toBeNull();
    expect(spanStats([0, 2, 1], [1, 2, 3], span)).toBeNull();
    expect(spanStats([0, NaN, 2], [1, 2, 3], span)).toBeNull();
    expect(spanStats([0, 1, 2], [1, Infinity, 3], span)).toBeNull();
  });
  it('integrates a single 0 to 1 ramp exactly, rather than trapezoids of squared samples', () => {
    const stats = spanStats([0, 1], [0, 1], { from: 0, to: 1 })!;
    expect(stats.mean).toBeCloseTo(1 / 2, 12);
    expect(stats.rms).toBeCloseTo(Math.sqrt(1 / 3), 12);
    expect(stats.meanAbs).toBeCloseTo(1 / 2, 12);
    expect(stats.min).toBe(0);
    expect(stats.max).toBe(1);
  });

  it('is invariant under uniform or irregular sampling of a linear ramp through zero', () => {
    for (const time of [
      [0, 2],
      [0, 0.5, 1, 1.5, 2],
      [0, 0.01, 0.2, 1.7, 2],
    ]) {
      const stats = spanStats(
        time,
        time.map((t) => t - 1),
        { from: 0, to: 2 },
      )!;
      expect(stats.mean).toBeCloseTo(0, 12);
      expect(stats.rms).toBeCloseTo(Math.sqrt(1 / 3), 12);
      expect(stats.meanAbs).toBeCloseTo(1 / 2, 12);
      expect(stats.min).toBe(-1);
      expect(stats.max).toBe(1);
    }
  });

  it('weights distinct slopes by their irregular durations', () => {
    const stats = spanStats([0, 1, 4], [-2, 1, 3], { from: 0, to: 4 })!;
    expect(stats.mean).toBeCloseTo(11 / 8, 12);
    expect(stats.rms).toBeCloseTo(Math.sqrt(7 / 2), 12);
    expect(stats.meanAbs).toBeCloseTo(41 / 24, 12);
    expect(stats.peak).toBe(3);
  });

  it('integrates interpolated span boundaries across different segments', () => {
    const stats = spanStats([0, 1, 4], [-2, 1, 3], { from: 0.5, to: 2.5 })!;
    expect(stats.mean).toBeCloseTo(19 / 16, 12);
    expect(stats.rms).toBeCloseTo(Math.sqrt(29 / 16), 12);
    expect(stats.meanAbs).toBeCloseTo(59 / 48, 12);
    expect(stats.min).toBeCloseTo(-0.5, 12);
    expect(stats.max).toBeCloseTo(2, 12);
  });

  it('handles both span boundaries inside one segment and intersects the sampled domain', () => {
    const clipped = spanStats([0, 1], [0, 1], { from: 0.2, to: 0.8 })!;
    expect(clipped.rms).toBeCloseTo(Math.sqrt(0.28), 12);
    expect(clipped.mean).toBeCloseTo(0.5, 12);
    expect(clipped.min).toBeCloseTo(0.2, 12);
    expect(clipped.max).toBeCloseTo(0.8, 12);
    expect(spanStats([0, 1], [0, 1], { from: -1, to: 2 })!.rms).toBeCloseTo(Math.sqrt(1 / 3), 12);
    expect(spanStats([0, 1], [0, 1], { from: 2, to: 3 })).toBeNull();
  });

  it('preserves DC and approximates a densely sampled sine', () => {
    const dc = spanStats([0, 0.01, 1, 4], [-3, -3, -3, -3], { from: 0.005, to: 3 })!;
    expect(dc.mean).toBeCloseTo(-3, 12);
    expect(dc.rms).toBeCloseTo(3, 12);
    expect(dc.meanAbs).toBeCloseTo(3, 12);

    const time = Array.from({ length: 201 }, (_, i) => i / 200);
    const stats = spanStats(
      time,
      time.map((t) => Math.sin(2 * Math.PI * t)),
      { from: 0, to: 1 },
    )!;
    expect(stats.mean).toBeCloseTo(0, 12);
    // Exact RMS of the piecewise-linear interpolation, not of the sine itself.
    expect(stats.rms).toBeCloseTo(Math.sqrt((2 + Math.cos((2 * Math.PI) / 200)) / 6), 12);
    expect(stats.rms).toBeCloseTo(1 / Math.sqrt(2), 3);
  });
});

describe('mean', () => {
  it('returns 0 for an empty array', () => {
    expect(mean([])).toBe(0);
  });

  it('returns the arithmetic mean', () => {
    expect(mean([1, 2, 3, 4])).toBe(2.5);
  });

  it('returns ≈ 0 for a pure centered sine', () => {
    expect(mean(sine(1024, 5))).toBeCloseTo(0, 2);
  });

  it('recovers the DC offset of a biased sine', () => {
    expect(mean(sine(1024, 5, 3))).toBeCloseTo(3, 2);
  });
});

describe('peak', () => {
  it('returns max absolute value', () => {
    expect(peak([1, -3, 2, -0.5])).toBe(3);
  });

  it('returns 0 for an empty array', () => {
    expect(peak([])).toBe(0);
  });

  it('returns amplitude for a pure sine', () => {
    expect(peak(sine(1024, 4.2))).toBeCloseTo(4.2, 2);
  });
});

describe('peakToPeak', () => {
  it('returns max − min', () => {
    expect(peakToPeak([1, -3, 2, -0.5])).toBe(5);
  });

  it('returns 0 for constant waveform', () => {
    expect(peakToPeak([7, 7, 7])).toBe(0);
  });
});

describe('isAC', () => {
  it('is false for constant DC', () => {
    expect(isAC([3.3, 3.3, 3.3])).toBe(false);
  });

  it('is false for very small ripple below epsilon', () => {
    expect(isAC([3.3, 3.30001, 3.3], 1e-4)).toBe(false);
  });

  it('is true for audible AC', () => {
    expect(isAC(sine(256, 1))).toBe(true);
  });
});

describe('subtract', () => {
  it('element-wise subtracts same-length arrays', () => {
    expect(subtract([5, 6, 7], [1, 2, 3])).toEqual([4, 4, 4]);
  });

  it('clips to the shorter length', () => {
    expect(subtract([5, 6, 7, 8], [1, 2])).toEqual([4, 4]);
  });
});

describe('interpolateAt', () => {
  const ts = [0, 1, 2, 3, 4];
  const vs = [0, 2, 4, 6, 8]; // linear y=2t

  it('returns exact value at a knot', () => {
    expect(interpolateAt(ts, vs, 2)).toBe(4);
  });

  it('linearly interpolates between knots', () => {
    expect(interpolateAt(ts, vs, 1.5)).toBe(3);
  });

  it('clamps below the first knot', () => {
    expect(interpolateAt(ts, vs, -99)).toBe(0);
  });

  it('clamps above the last knot', () => {
    expect(interpolateAt(ts, vs, 999)).toBe(8);
  });

  it('handles empty arrays', () => {
    expect(interpolateAt([], [], 5)).toBe(0);
  });
});
