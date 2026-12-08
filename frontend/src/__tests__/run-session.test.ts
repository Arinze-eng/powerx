import { describe, expect, it } from 'vitest';
import { RunSession, type RunSolverPort, type RunWindow } from '../simulation/run/RunSession';
import type { Diagnostic } from '../simulation/run/diagnostics';

/** Immediate scheduler: no rAF, no timers, so the tests are deterministic. */
const sync = (fn: () => void) => {
  const p = Promise.resolve().then(fn);
  return () => {
    void p;
  };
};

function harness(
  impl: Partial<RunSolverPort> & { runWindow: RunSolverPort['runWindow'] },
) {
  const windows: RunWindow[] = [];
  const frames: number[] = [];
  const phases: string[] = [];
  const session = new RunSession({
    study: 'dynamic',
    windowS: 1e-3,
    stopS: 5e-3,
    probes: ['v(out)'],
    schedule: sync,
    solver: {
      ...impl,
      runWindow: async (w) => {
        windows.push(w);
        const r = await impl.runWindow(w);
        for (const f of r.frames) frames.push(f.tS);
        return r;
      },
    },
    onPhase: (p) => phases.push(p),
    onFrame: (f) => void f,
  });
  return { session, windows, frames, phases };
}

const okWindow = (w: RunWindow) => ({
  frames: [
    { tS: w.tEndS, values: { 'v(out)': 5 * (1 - Math.exp(-w.tEndS / 1e-3)) } },
  ],
  carry: { 'v(nout)': 5 * (1 - Math.exp(-w.tEndS / 1e-3)) },
});

describe('RunSession', () => {
  it('rejects a window larger than the run', () => {
    expect(
      () =>
        new RunSession({
          study: 'dynamic',
          windowS: 2e-3,
          stopS: 1e-3,
          probes: [],
          solver: { runWindow: async () => ({ frames: [], carry: {} }) },
        }),
    ).toThrow(/windowS/);
  });

  it('advances t by whole windows and stops at stopS', async () => {
    const { session, windows } = harness({ runWindow: async (w) => okWindow(w) });
    await session.start();
    for (let i = 0; i < 40 && session.phase === 'live'; i += 1) {
      await Promise.resolve();
    }
    expect(session.phase).toBe('done');
    expect(windows.length).toBe(5);
    expect(session.tS).toBeCloseTo(5e-3, 9);
    // Each window is handed the carry the PREVIOUS window returned, which is
    // the whole point of the state-carry design.
    expect(windows[0]!.carry).toEqual({});
    for (let i = 1; i < windows.length; i += 1) {
      expect(windows[i]!.tStartS).toBeCloseTo(windows[i - 1]!.tEndS, 12);
      expect(windows[i]!.carry).toEqual({
        'v(nout)': 5 * (1 - Math.exp(-windows[i - 1]!.tEndS / 1e-3)),
      });
    }
    expect(session.summary().valid).toBe(true);
  });

  it('trusting the solver time keeps a truncated run honest', async () => {
    // The solver reports it only reached half of each requested window.
    const { session } = harness({
      runWindow: async (w) => ({
        frames: [{ tS: w.tStartS + (w.tEndS - w.tStartS) / 2, values: {}, truncated: true }],
        carry: {},
      }),
    });
    await session.start();
    for (let i = 0; i < 60 && session.phase === 'live'; i += 1) await Promise.resolve();
    expect(session.tS).toBeLessThan(5e-3);
    expect(session.windows).toBeGreaterThan(5);
  });

  it('stops immediately on a blocking static fault, without solving', async () => {
    const short: Diagnostic = {
      code: 'short-circuit',
      severity: 'error',
      phase: 'static',
      anchor: { componentId: 'battery_1' },
      message: '5 V source shorted: 12.4 A',
      cause: 'A wire ties the supply rail straight to ground.',
      fix: 'Remove the wire between the 5 V rail and GND.',
    };
    let solved = 0;
    const { session } = harness({
      inspect: () => [short],
      runWindow: async (w) => {
        solved += 1;
        return okWindow(w);
      },
    });
    await session.start();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(solved).toBe(0);
    expect(session.phase).toBe('faulted');
    expect(session.summary().valid).toBe(false);
    expect(session.summary().blocking).toHaveLength(1);
    expect(session.headline()?.code).toBe('short-circuit');
  });

  it('faults the run when a window reports a blocking diagnostic', async () => {
    const singular: Diagnostic = {
      code: 'singular-matrix',
      severity: 'error',
      phase: 'solver',
      anchor: { netName: 'n013' },
      message: 'Two ideal voltage sources on net n013.',
      cause: 'ngspice cannot solve a node driven by two zero-impedance sources.',
      fix: 'Add series resistance, or remove one of the two supplies.',
    };
    const { session, windows } = harness({
      runWindow: async (w) => ({
        ...okWindow(w),
        diagnostics: [singular],
      }),
    });
    await session.start();
    for (let i = 0; i < 20 && session.phase !== 'faulted'; i += 1) await Promise.resolve();
    expect(session.phase).toBe('faulted');
    expect(windows.length).toBe(1);
    expect(session.summary().blocking.map((d) => d.code)).toContain('singular-matrix');
  });

  it('a solver exception becomes a readable fault, not a hang', async () => {
    const { session, phases } = harness({
      runWindow: async () => {
        throw new Error('worker terminated');
      },
    });
    await session.start();
    for (let i = 0; i < 20 && session.phase === 'live'; i += 1) await Promise.resolve();
    expect(session.phase).toBe('faulted');
    expect(phases).toContain('live');
    const h = session.headline();
    expect(h?.code).toBe('solver-failed');
    expect(h?.message).toContain('worker terminated');
    expect(h?.fix).toBeTruthy();
  });

  it('keeps one finding per code+anchor and upgrades severity', async () => {
    let calls = 0;
    const { session } = harness({
      runWindow: async (w) => {
        calls += 1;
        return {
          frames: [{ tS: w.tEndS, values: {} }],
          carry: {},
          diagnostics: [
            calls === 1
              ? warn()
              : {
                  code: 'excess-ripple' as const,
                  severity: 'error' as const,
                  phase: 'dynamic' as const,
                  anchor: { componentId: 'c_out' },
                  message: 'x',
                  cause: 'y',
                  fix: 'z',
                },
          ],
        };
      },
    });
    await session.step();
    await session.step();
    const r = session.diagnostics.filter((d) => d.code === 'excess-ripple');
    expect(r).toHaveLength(1);
    expect(r[0]!.severity).toBe('error');
  });

  it('cancel() stops the loop and reports the cancelled phase', async () => {
    let cancelled = 0;
    const { session } = harness({
      runWindow: async (w) => okWindow(w),
      cancel: () => {
        cancelled += 1;
      },
    });
    await session.start();
    session.cancel();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(session.phase).toBe('cancelled');
    expect(cancelled).toBe(1);
  });

  it('exposes the live cost budget in ms per simulated second', async () => {
    const { session } = harness({ runWindow: async (w) => okWindow(w) });
    await session.step();
    await session.step();
    expect(session.costPerSimSecond).toBeGreaterThanOrEqual(0);
    expect(session.summary().solveMs).toBeGreaterThanOrEqual(0);
  });
});

function warn(): Diagnostic {
  return {
    code: 'excess-ripple',
    severity: 'warning',
    phase: 'dynamic',
    anchor: { componentId: 'c_out' },
    message: 'Ripple 180 mV exceeds 100 mV',
    observed: 0.18,
    limit: 0.1,
    unit: 'V',
    cause: 'Output capacitance is too small for the switching period.',
    fix: 'Increase the output capacitor.',
  };
}
