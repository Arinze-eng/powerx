/**
 * metrics — the numbers a power-electronics run is judged on.
 *
 * Pure functions over sample arrays, no store, no DOM, no ngspice: this is the
 * layer the Run Cockpit, the diagnostics rules and the AI assistant all read, so
 * it has to be trivially testable and free of I/O.
 *
 * All functions tolerate ragged input (differently-sized t and v arrays, NaN
 * holes from a truncated transient) by clipping to the common finite prefix
 * rather than throwing — a partial trace still deserves a partial answer, and
 * `truncated-transient` is the diagnostic that says so.
 */

/** Drop trailing non-finite samples; returns the usable prefix of `v`. */
export function finitePrefix(v: ArrayLike<number>): Float64Array {
  let n = v.length;
  while (n > 0 && !Number.isFinite(v[n - 1] as number)) n -= 1;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) out[i] = v[i] as number;
  return out;
}

export interface TimeSeries {
  /** Monotonic seconds. */
  t: ArrayLike<number>;
  /** Samples, same units as whatever is being measured. */
  v: ArrayLike<number>;
}

/** Common finite prefix, both series trimmed to match. */
function trim(ts: TimeSeries): { t: Float64Array; v: Float64Array } {
  const n = Math.min(ts.t.length, ts.v.length);
  let k = 0;
  while (k < n) {
    const tk = ts.t[k] as number;
    const vk = ts.v[k] as number;
    if (!Number.isFinite(tk) || !Number.isFinite(vk)) break;
    k += 1;
  }
  const t = new Float64Array(k);
  const v = new Float64Array(k);
  for (let i = 0; i < k; i += 1) {
    t[i] = ts.t[i] as number;
    v[i] = ts.v[i] as number;
  }
  return { t, v };
}

export function mean(v: ArrayLike<number>): number {
  const a = finitePrefix(v);
  if (!a.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i]!;
  return s / a.length;
}

/** True RMS, i.e. sqrt(mean(v^2)) — what an AC meter reads. */
export function rms(v: ArrayLike<number>): number {
  const a = finitePrefix(v);
  if (!a.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i]! * a[i]!;
  return Math.sqrt(s / a.length);
}

export interface RippleResult {
  /** Peak-to-peak, same units as the input. */
  peakToPeak: number;
  /** peak-to-peak / |mean|; meaningless when mean is ~0. */
  relative: number;
  min: number;
  max: number;
}

/**
 * Ripple of a converter output. For a DC rail this is read on the settled tail
 * (see `lastCycles`), otherwise the charge ramp dominates and every buck looks
 * like it has 100 % ripple.
 */
export function ripple(v: ArrayLike<number>): RippleResult {
  const a = finitePrefix(v);
  if (a.length < 2) return { peakToPeak: 0, relative: 0, min: 0, max: 0 };
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    if (x < min) min = x;
    if (x > max) max = x;
  }
  const p2p = max - min;
  const m = Math.abs(mean(a));
  return { peakToPeak: p2p, relative: m > 1e-9 ? p2p / m : Infinity, min, max };
}

/**
 * Keep the last `count` periods of a periodic waveform, detected by its own
 * fundamental period. Used to measure a converter after start-up, so the
 * inrush ramp does not pollute ripple / THD / regulation figures.
 */
export function lastCycles(ts: TimeSeries, count = 2): TimeSeries {
  const { t, v } = trim(ts);
  if (t.length < 4) return { t, v };
  const f = dominantFrequency({ t, v });
  // A ramp crossing its mean once gives cycles 0; one lone period is too thin
  // to trim by. Fall back to the second half rather than trusting it.
  if (!f || f.periodS <= 0 || f.cycles < 1) {
    const half = Math.floor(t.length / 2);
    return { t: t.subarray(half), v: v.subarray(half) };
  }
  const window = f.periodS * count;
  const tEnd = t[t.length - 1] as number;
  const tStart = tEnd - window;
  let i = 0;
  while (i < t.length && (t[i] as number) < tStart) i += 1;
  return { t: t.subarray(i), v: v.subarray(i) };
}

export interface FreqResult {
  /** Hz */
  hz: number;
  /** s */
  periodS: number;
  /**
   * Complete periods the estimate rests on. One period is enough to *guess* a
   * frequency but not enough to trust it: a 3-cycle square wave measured over a
   * window yields two rising edges, i.e. cycles = 1. Callers that compute
   * harmonics need cycles >= 2, and say so explicitly instead of inferring it
   * from a window fraction.
   */
  cycles: number;
}

/**
 * Fundamental frequency by zero-crossing counting about the mean.
 *
 * Deliberately not an FFT: a full transform is the wrong cost for a UI that
 * re-runs on every edit, and switching waveforms need only their period. The
 * fractional-cross interpolation is what makes a 20-sample-per-period trace
 * still land within a few percent.
 */
export function dominantFrequency(ts: TimeSeries): FreqResult | null {
  const { t, v } = trim(ts);
  if (t.length < 3) return null;
  const m = mean(v);
  let crossings = 0;
  let firstT = NaN;
  let lastT = NaN;
  for (let i = 1; i < v.length; i += 1) {
    const a = v[i - 1]! - m;
    const b = v[i]! - m;
    if (a <= 0 && b > 0) {
      const ta = t[i - 1]!;
      const tb = t[i]!;
      const frac = a / (a - b);
      const tc = ta + (tb - ta) * frac;
      if (Number.isNaN(firstT)) firstT = tc;
      lastT = tc;
      crossings += 1;
    }
  }
  // n rising edges bound n-1 complete periods, so one edge proves nothing.
  if (crossings < 2) {
    if (crossings === 1) {
      const dur = (t[t.length - 1] as number) - (t[0] as number);
      if (dur > 0) return { hz: 0.5 / dur, periodS: dur * 2, cycles: 0 };
    }
    return null;
  }
  // n rising edges bound n-1 complete periods.
  const cycles = crossings - 1;
  const periodS = (lastT - firstT) / cycles;
  if (!(periodS > 0)) return null;
  return { hz: 1 / periodS, periodS, cycles };
}

/**
 * Total harmonic distortion, from the fundamental by correlation.
 *
 * THD = sqrt(sum of harmonic powers) / fundamental. Computed against the
 * measured period rather than an assumed line frequency, so it works for a
 * 400 Hz inverter and a 50 Hz grid alike.
 */
export function thd(ts: TimeSeries, harmonics = 9): number | null {
  const { t, v } = trim(ts);
  const f = dominantFrequency({ t, v });
  // Needs several complete periods: correlating against a frequency estimated
  // from one cycle puts the harmonics on the wrong basis.
  if (!f || f.cycles < 2 || t.length < 16) return null;
  const t0 = t[0]!;
  const tEnd = t[t.length - 1]!;
  const dur = tEnd - t0;
  if (!(dur > 0)) return null;
  const m = mean(v);
  // Integrate x·cos and x·sin over the window with the trapezoid rule. The
  // angular frequency of harmonic k is 2*pi*k*f0 — halving it, as an earlier
  // draft did, projects every harmonic onto the wrong basis and reports a
  // pure sine as 359 % distorted.
  const proj = (k: number): { re: number; im: number } => {
    let re = 0;
    let im = 0;
    const w = 2 * Math.PI * k * f.hz;
    for (let i = 1; i < t.length; i += 1) {
      const dt = t[i]! - t[i - 1]!;
      const s0 = Math.sin(w * (t[i - 1]! - t0));
      const s1 = Math.sin(w * (t[i]! - t0));
      const c0 = Math.cos(w * (t[i - 1]! - t0));
      const c1 = Math.cos(w * (t[i]! - t0));
      re += ((v[i - 1]! - m) * c0 + (v[i]! - m) * c1) * 0.5 * dt;
      im += ((v[i - 1]! - m) * s0 + (v[i]! - m) * s1) * 0.5 * dt;
    }
    return { re: (2 * re) / dur, im: (2 * im) / dur };
  };
  const p1 = proj(1);
  const a1 = Math.hypot(p1.re, p1.im);
  if (a1 < 1e-12) return null;
  let rest = 0;
  for (let k = 2; k <= harmonics; k += 1) {
    const pk = proj(k);
    rest += pk.re * pk.re + pk.im * pk.im;
  }
  return Math.sqrt(rest) / a1;
}

/**
 * Settling time: the last instant the trace leaves a ±band of its final value.
 *
 * `target` should be passed whenever the expected answer is known (a spec
 * setpoint). Without it the reference is the trace's own last sample, which is
 * degenerate for a signal that is still climbing: it will always report
 * "settled" at its own end. Measuring against the real target is what turns
 * "never reached 12 V" into an honest `settled: false`.
 */
export function settlingTime(
  ts: TimeSeries,
  band = 0.02,
  target?: number,
): { seconds: number; finalValue: number; settled: boolean } {
  const { t, v } = trim(ts);
  if (v.length < 2) return { seconds: 0, finalValue: 0, settled: false };
  const lastSample = v[v.length - 1]!;
  const finalValue = Number.isFinite(target) ? (target as number) : lastSample;
  const span = (t[t.length - 1] as number) - t[0]!;
  if (Math.abs(finalValue) < 1e-12) {
    return { seconds: 0, finalValue, settled: true };
  }
  const tol = Math.abs(finalValue) * band;
  let lastOutside = -1;
  for (let i = 0; i < v.length; i += 1) {
    if (Math.abs(v[i]! - finalValue) > tol) lastOutside = i;
  }
  if (lastOutside < 0) return { seconds: 0, finalValue, settled: true };
  // Still outside the band at the final sample: it never settled in this window.
  if (lastOutside >= v.length - 1) {
    return { seconds: span, finalValue, settled: false };
  }
  return { seconds: (t[lastOutside + 1] as number) - t[0]!, finalValue, settled: true };
}

/** Mean power from matched V and I series (passive sign convention). */
export function averagePower(v: ArrayLike<number>, i: ArrayLike<number>): number {
  const a = finitePrefix(v);
  const b = finitePrefix(i);
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let s = 0;
  for (let i2 = 0; i2 < n; i2 += 1) s += a[i2]! * b[i2]!;
  return s / n;
}

/** Efficiency, guarding against a zero/absurd input. */
export function efficiency(pOut: number, pIn: number): number | null {
  if (!Number.isFinite(pIn) || Math.abs(pIn) < 1e-9) return null;
  const e = Math.abs(pOut) / Math.abs(pIn);
  // >1.5 means the reference directions disagree, not that we beat 100 %.
  return e > 1.5 ? null : e;
}

/**
 * Battery state of charge from a current trace, ampere-hours integrated on the
 * actual time axis. Charging current is taken as positive into the cell.
 */
export function socDeltaAh(ts: TimeSeries, initialSoc = 0): {
  deltaAh: number;
  finalSoc: number;
} {
  const { t, v } = trim(ts);
  let as = 0;
  for (let i = 1; i < t.length; i += 1) as += ((v[i]! + v[i - 1]!) / 2) * (t[i]! - t[i - 1]!);
  const deltaAh = as / 3600;
  return { deltaAh, finalSoc: initialSoc + deltaAh };
}

/** Duty cycle of a switching waveform, from a threshold about its midpoint. */
export function dutyCycle(ts: TimeSeries, threshold?: number): number | null {
  const { t, v } = trim(ts);
  if (t.length < 3) return null;
  const thr = threshold ?? (Math.max(...v) + Math.min(...v)) / 2;
  let onTime = 0;
  for (let i = 1; i < t.length; i += 1) {
    if (v[i]! > thr) onTime += t[i]! - t[i - 1]!;
  }
  const span = (t[t.length - 1] as number) - t[0]!;
  if (span <= 0) return null;
  return onTime / span;
}

/**
 * Phase of `b` relative to `a`, in degrees, positive when **b lags a** — the
 * power-engineering convention, so an inductive load (current behind voltage)
 * reads positive and `cos(phase)` is the power factor.
 *
 * Implementation detail that sets the sign: projecting onto (cos, sin) writes
 * x = R·cos(ωt − ψ) with ψ = atan2(im, re), so a larger ψ *is* a larger lag.
 * Hence (ψ_b − ψ_a), not the reverse.
 */
export function phaseDeg(a: TimeSeries, b: TimeSeries): number | null {
  const fa = trim(a);
  const fb = trim(b);
  const f = dominantFrequency(fa);
  if (!f) return null;
  const dur = (fa.t[fa.t.length - 1] as number) - (fa.t[0] as number);
  if (!(dur > 0)) return null;
  const w = 2 * Math.PI * f.hz;

  const lag = (t: Float64Array, v: Float64Array): number => {
    const m = mean(v);
    let re = 0;
    let im = 0;
    for (let i = 1; i < t.length; i += 1) {
      const dt = t[i]! - t[i - 1]!;
      const c0 = Math.cos(w * t[i - 1]!);
      const c1 = Math.cos(w * t[i]!);
      const s0 = Math.sin(w * t[i - 1]!);
      const s1 = Math.sin(w * t[i]!);
      re += ((v[i - 1]! - m) * c0 + (v[i]! - m) * c1) * 0.5 * dt;
      im += ((v[i - 1]! - m) * s0 + (v[i]! - m) * s1) * 0.5 * dt;
    }
    return Math.atan2((2 * im) / dur, (2 * re) / dur);
  };

  let d = ((lag(fb.t, fb.v) - lag(fa.t, fa.v)) * 180) / Math.PI;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}
