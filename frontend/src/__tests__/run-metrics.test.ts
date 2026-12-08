import { describe, expect, it } from 'vitest';
import {
  averagePower,
  dominantFrequency,
  dutyCycle,
  efficiency,
  lastCycles,
  mean,
  phaseDeg,
  ripple,
  rms,
  settlingTime,
  socDeltaAh,
  thd,
} from '../simulation/run/metrics';

/** Sample a function on [0, dur] at dt. */
function sample(dur: number, dt: number, f: (t: number) => number) {
  const t: number[] = [];
  const v: number[] = [];
  for (let x = 0; x <= dur + 1e-15; x += dt) {
    t.push(x);
    v.push(f(x));
  }
  return { t, v };
}

describe('metrics — basic estimators', () => {
  it('means and true-RMS a waveform', () => {
    const s = sample(1, 1 / 2000, (t) => 3 + 2 * Math.sin(2 * Math.PI * t));
    expect(mean(s.v)).toBeCloseTo(3, 2);
    // RMS of DC+sinusoid = sqrt(dc^2 + amp^2/2)
    expect(rms(s.v)).toBeCloseTo(Math.sqrt(9 + 2), 2);
  });

  it('tolerates the trailing NaN hole of a truncated transient', () => {
    const v = [1, 2, 3, NaN, NaN];
    expect(mean(v)).toBe(2);
    expect(rms(v)).toBeCloseTo(Math.sqrt((1 + 4 + 9) / 3), 6);
  });

  it('measures peak-to-peak and relative ripple', () => {
    const s = sample(0.002, 1e-6, (t) => 12 + 0.06 * Math.sin(2 * Math.PI * 500 * t));
    const r = ripple(s.v);
    expect(r.peakToPeak).toBeCloseTo(0.12, 3);
    expect(r.relative).toBeCloseTo(0.01, 3); // 1 % of a 12 V rail
  });
});

describe('metrics — periodicity', () => {
  it('finds a 50 Hz fundamental', () => {
    const s = sample(0.12, 2e-5, (t) => Math.sin(2 * Math.PI * 50 * t));
    const f = dominantFrequency(s);
    expect(f).not.toBeNull();
    expect(f!.hz).toBeGreaterThan(48);
    expect(f!.hz).toBeLessThan(52);
  });

  it('finds a 100 kHz switching period', () => {
    const T = 1e-5;
    const s = sample(200 * T, T / 40, (t) => (t % T < T / 2 ? 1 : 0));
    const f = dominantFrequency(s);
    expect(f).not.toBeNull();
    expect(Math.abs(f!.periodS - T) / T).toBeLessThan(0.01);
  });

  it('does not invent a frequency for a monotonic ramp', () => {
    const s = sample(1e-3, 1e-6, (t) => t * 1000);
    // A ramp crosses its mean once, so it rests on zero complete periods.
    const f = dominantFrequency(s);
    expect(f === null || f.cycles === 0).toBe(true);
  });

  it('drops the start-up ramp before measuring ripple', () => {
    // Charge to 5 V over ~3 ms, then ripple at 10 mV p-p.
    const s = sample(0.01, 2e-6, (t) =>
      t < 4e-3 ? 5 * (1 - Math.exp(-t / 1e-3)) : 5 + 0.005 * Math.sin(2 * Math.PI * 2e4 * t),
    );
    const whole = ripple(s.v);
    const tail = ripple(lastCycles(s, 20).v);
    // The naive answer is dominated by the 0->5 V ramp; the tail is not.
    expect(whole.peakToPeak).toBeGreaterThan(4);
    expect(tail.peakToPeak).toBeLessThan(0.05);
  });
});

describe('metrics — power', () => {
  it('average power of matched V and I', () => {
    const v = sample(0.04, 1e-6, (t) => 325 * Math.sin(2 * Math.PI * 50 * t));
    const i = sample(0.04, 1e-6, (t) => 10 * Math.sin(2 * Math.PI * 50 * t));
    const p = averagePower(v.v, i.v);
    // 325*10/2 = 1625 W for unity power factor. The sample grid does not end
    // exactly on a period, so allow a small relative error rather than pinning
    // an absolute one.
    expect(Math.abs(p - 1625) / 1625).toBeLessThan(0.01);
  });

  it('THD is ~0 for a sine and large for a square', () => {
    const pure = sample(0.12, 1e-5, (t) => Math.sin(2 * Math.PI * 50 * t));
    const sq = sample(0.12, 1e-5, (t) => (Math.sin(2 * Math.PI * 50 * t) >= 0 ? 1 : -1));
    expect(thd(pure) ?? 0).toBeLessThan(0.05);
    expect(thd(sq)!).toBeGreaterThan(0.4);
    expect(thd(sq)!).toBeLessThan(0.56);
  });

  it('rejects an efficiency above 150 % as a sign-convention bug', () => {
    expect(efficiency(90, 100)).toBeCloseTo(0.9, 6);
    expect(efficiency(300, 100)).toBeNull();
    expect(efficiency(10, 0)).toBeNull();
  });

  it('phaseDeg separates an inductive load from a resistive one', () => {
    const v = sample(0.06, 1e-5, (t) => Math.sin(2 * Math.PI * 50 * t));
    const resI = sample(0.06, 1e-5, (t) => Math.sin(2 * Math.PI * 50 * t));
    const indI = sample(0.06, 1e-5, (t) => Math.sin(2 * Math.PI * 50 * t - Math.PI / 3));
    expect(Math.abs(phaseDeg(v, resI) ?? 99)).toBeLessThan(3);
    // Current lags voltage by 60 deg on an inductive load.
    expect(phaseDeg(v, indI)).toBeCloseTo(60, 0);
  });

  it('dutyCycle reads a PWM high fraction', () => {
    const T = 1e-5;
    const s = sample(100 * T, T / 100, (t) => (t % T < 0.3 * T ? 5 : 0));
    expect(dutyCycle(s)).toBeCloseTo(0.3, 2);
  });
});

describe('metrics — transient response', () => {
  it('settlingTime finds the RC entry into the 2 % band', () => {
    const tau = 1e-3;
    const s = sample(10e-3, 1e-5, (t) => 5 * (1 - Math.exp(-t / tau)));
    const st = settlingTime(s, 0.02);
    // 2 % band reached at t = -ln(0.02)*tau = 3.91 tau, measured against the
    // trace's own final value so a truncated ramp still reports sensibly.
    expect(st.seconds).toBeGreaterThan(2e-3);
    expect(st.seconds).toBeLessThan(8e-3);
    expect(st.settled).toBe(true);
  });

  it('reports not-settled when the trace never reaches its target', () => {
    // Only one tau of a 5 V step is captured: it ends at 3.16 V, so measured
    // against the real target it has NOT settled. Against its own last sample
    // it trivially would have, which is why `target` exists.
    const s = sample(1e-3, 1e-5, (t) => 5 * (1 - Math.exp(-t / 1e-3)));
    expect(settlingTime(s, 0.02, 5).settled).toBe(false);
    expect(settlingTime(s, 0.02).settled).toBe(true);
  });

  it('integrates ampere-hours for a battery', () => {
    // 2 A for 1 s = 0.556 mAh
    const s = sample(1, 1e-3, () => 2);
    const r = socDeltaAh(s, 0.5);
    expect(r.deltaAh).toBeCloseTo(2 / 3600, 6);
    expect(r.finalSoc).toBeCloseTo(0.5 + 2 / 3600, 6);
  });
});
