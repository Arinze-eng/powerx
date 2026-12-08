/**
 * Engine capability contract — transient continuation.
 *
 * Measured facts about the vendored WASM (`public/wasm/ngspice-interactive`,
 * ngspice-46 shared library) that any stepped, live-updating run mode has to
 * respect. Pinned here so nobody re-derives them, and so a future re-vendor
 * that changes one fails loudly instead of silently degrading the UI.
 *
 *   1. A repeated `.tran` restarts at t = 0. Successive runs do NOT continue
 *      from the previous run's state, so a chunked stream has to carry state
 *      itself. (The `bg` callback is likewise registered by never invoked —
 *      there is no mid-run hook to pause the solver from inside a run.)
 *   2. Carrying that state by hand — `.ic` on the energy-storage nodes plus
 *      `uic` on the `.tran` card — reproduces the analytic answer, so a
 *      chunked, resumable, live engine IS achievable on this build.
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { bootNgSpice, type NgHarness } from './helpers/ngspiceHarness';

const TAU = 1e-3; // R = 1k, C = 1u

describe('ngspice transient continuation', () => {
  let h: NgHarness;
  beforeAll(async () => {
    h = await bootNgSpice();
  }, 300_000);

  it('restarts a repeated .tran at t=0 rather than continuing', () => {
    // A step at t=1ms; the 2ms window therefore ends about one tau in.
    // ngspice's own truncation lands on 3.151 against the exact 3.1606, so
    // this is a loose check — the state-carry test does the precision work.
    h.load(`* rc, stepped at 1ms
v1 in 0 dc 0 pulse(0 5 1m 0 0 1s)
r1 in nout 1k
c1 nout 0 1u
.tran 0.01m 2m
.end
`);
    h.command('run');
    expect(h.ends('time')).toBeCloseTo(2e-3, 6);
    expect(h.ends('v(nout)')).toBeCloseTo(3.1606, 1);

    // Ask for one more millisecond with no circuit reload. There is no
    // continuation: the new plot still starts at t = 0, not at the 2 ms
    // already reached. This is why a live view must re-issue the whole window
    // or carry state, and cannot simply "keep going".
    h.command('tran 0.01m 3m');
    expect(h.starts('time')).toBe(0);
    expect(h.ends('time')).toBeCloseTo(3e-3, 6);
  });

  it('carries state across chunks via .ic + uic and matches the analytic curve', () => {
    const chunk = (windowS: number, ic: number) => `* rc, carried state
v1 in 0 dc 5
r1 in nout 1k
c1 nout 0 1u
.ic v(nout)=${ic}
.tran 0.01m ${windowS} 0 uic
.end
`;
    const WINDOW = 1e-3;
    let v = 0;
    const measured: number[] = [];

    for (let k = 1; k <= 4; k += 1) {
      h.load(chunk(WINDOW, v));
      h.command('run');
      const got = h.ends('v(nout)');
      expect(got, `chunk ${k} produced no v(nout)`).toBeTypeOf('number');
      v = got as number;
      measured.push(v);
    }

    // Stitched chunks must sit on 5*(1 - e^(-t/tau)). An engine that silently
    // restarted from zero would read ~3.161 on every chunk instead.
    measured.forEach((got, i) => {
      const t = (i + 1) * WINDOW;
      const exact = 5 * (1 - Math.exp(-t / TAU));
      expect(Math.abs(got - exact), `t=${t}s: got ${got}, exact ${exact}`).toBeLessThan(
        5e-3,
      );
    });

    // The sequence has to keep climbing toward 5 V, not repeat one tau.
    expect(measured[3]).toBeGreaterThan(measured[0] + 1);
    expect(measured[3]).toBeLessThan(5);
  });
});
