/**
 * Engine capability contract — phasor (.ac) analysis.
 *
 * Simulink's Specialized Power Systems runs grids in phasor mode rather than
 * switching-level transient, because it is orders of magnitude cheaper. This
 * pins that the same option exists here: the vendored build emits genuinely
 * complex vectors from `.ac`, and does it fast enough to re-run on every edit.
 *
 * Its own file on purpose: the vendored engine is an emscripten singleton and
 * accumulates plots within a process, and an `.ac` run issued after several
 * transients comes back with an empty vector table (curPlot names the new
 * plot, every vector including `time` reads null). A fresh fork is both the
 * honest condition to assert and the condition the browser runs under.
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { bootNgSpice, type NgHarness } from './helpers/ngspiceHarness';

// A series R-L-C loop with the output taken across R. At f0 = 1/(2pi*sqrt(LC))
// the loop impedance collapses to R and V(n3) peaks; far off resonance either
// the capacitor or the inductor blocks it. That peak is what a phasor engine
// has to be able to show.
const L = 1e-3;
const C = 100e-9;
const F_RES = 1 / (2 * Math.PI * Math.sqrt(L * C));

describe('ngspice phasor analysis', () => {
  let h: NgHarness;
  beforeAll(async () => {
    h = await bootNgSpice();
  }, 300_000);

  it('emits complex vectors from an .ac sweep', () => {
    h.load(`* series rlc bandpass, output across R, 1 V drive
vac in 0 dc 0 ac 1
r1 in n1 1
l1 n1 n2 1m
c1 n2 n3 100n
r2 n3 0 10
.ac dec 20 10 100k
.end
`);
    const t0 = Date.now();
    h.command('run');
    const acMs = Date.now() - t0;

    const v = h.vec('v(n3)');
    expect(v, `no v(n3) after .ac (curPlot=${h.curPlot()})`).not.toBeNull();

    // 4 decades at 20 points/decade, endpoints inclusive.
    expect(v!.len).toBe(81);
    expect(v!.complex, 'a phasor vector carries interleaved re/im').toBe(true);
    expect(v!.flags & 2, 'complex flag').toBeTruthy();

    const re = h.real('v(n3)')!;
    const im = h.imag('v(n3)');
    expect(im, 'h.imag() must de-interleave the phasor').not.toBeNull();

    // 10 Hz is ~4 decades below resonance; the series capacitor blocks it.
    expect(Math.hypot(re[0]!, im![0]!)).toBeLessThan(1e-3);

    // Cheap enough to run live on every edit, which a transient is not.
    expect(acMs).toBeLessThan(2000);
  });

  it('finds the resonant peak near 1/(2pi*sqrt(LC))', () => {
    const re = h.real('v(n3)')!;
    const im = h.imag('v(n3)')!;

    let peakIdx = 0;
    let peak = -1;
    for (let i = 0; i < re.length; i += 1) {
      const m = Math.hypot(re[i]!, im[i]!);
      if (m > peak) {
        peak = m;
        peakIdx = i;
      }
    }
    // Rebuild the log axis the deck asked for: 10 Hz .. 100 kHz, 20 pt/dec.
    const decades = Math.log10(100e3 / 10);
    const f = 10 * Math.pow(10, (peakIdx * decades) / (re.length - 1));

    // The peak must not sit at either endpoint, and must land within a sweep
    // step of the analytic resonance.
    expect(peakIdx).toBeGreaterThan(0);
    expect(peakIdx).toBeLessThan(re.length - 1);
    expect(Math.abs(20 * Math.log10(f / F_RES))).toBeLessThan(1); // within 15%
    // At resonance the loop is just R1+R2, so |V| = R2/(R1+R2) = 0.909.
    expect(peak).toBeGreaterThan(0.85);
    expect(peak).toBeLessThan(0.96);
  });
});
