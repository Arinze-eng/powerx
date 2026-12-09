import { describe, expect, it, vi, beforeEach } from 'vitest';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { runNetlist } from '../simulation/spice/runNetlist';
import type { BuildNetlistInput } from '../simulation/spice/types';

vi.mock('../simulation/spice/runNetlist', () => ({ runNetlist: vi.fn() }));

const input: BuildNetlistInput = {
  components: [
    { id: 'src', metadataId: 'signal-generator', properties: { waveform: 'sine', amplitude: 12, frequency: 50 } },
    { id: 'load', metadataId: 'resistor', properties: { value: '100', power: '5' } },
  ],
  wires: [
    { id: '1', start: { componentId: 'src', pinName: 'SIG' }, end: { componentId: 'load', pinName: '1' } },
    { id: '2', start: { componentId: 'src', pinName: 'GND' }, end: { componentId: 'load', pinName: '2' } },
  ],
  boards: [],
  analysis: { kind: 'tran', step: '0.001', stop: '0.08', period: 0.02, timeVarying: true },
};

const op = {
  variableNames: ['v(n0)'], warnings: [],
  vec: () => [0], dcValue: () => 0, vAtLast: () => 0, findVar: () => 0,
};
const transient = (warnings: string[], time: number[]) => ({
  variableNames: ['v(n0)', 'time'], warnings,
  vec: (name: string) => name === 'time' ? time : time.map(() => 1),
  dcValue: () => 0, vAtLast: () => 0, findVar: () => 0,
});

beforeEach(() => vi.resetAllMocks());

describe('verifier handles incomplete AC captures', () => {
  it('marks a partial transient incomplete even if it returned several valid samples', async () => {
    vi.mocked(runNetlist).mockResolvedValueOnce(op).mockResolvedValueOnce(
      transient(['Transient analysis stopped at 40 ms of 80 ms: the solver stopped'], [0, 0.02, 0.04]),
    );
    const result = await verifyCircuit(input, { captureWaveforms: true });
    expect(result.solve?.converged).toBe(true);
    expect(result.transientStatus).toBe('incomplete');
    expect(result.timeWaveforms).toBeUndefined();
    expect(result.warnings.some((w) => w.code === 'solver-failed' && /transient/i.test(w.message))).toBe(true);
  });

  it('rejects non-finite or reversed time axes even without a shortfall warning', async () => {
    vi.mocked(runNetlist).mockResolvedValueOnce(op).mockResolvedValueOnce(transient([], [0, 0.04, 0.02]));
    expect((await verifyCircuit(input, { captureWaveforms: true })).transientStatus).toBe('incomplete');
  });

  it('rejects a complete time axis with a missing electrical vector', async () => {
    const missingNode = transient([], [0, 0.04, 0.08]);
    missingNode.vec = (name: string) => {
      if (name === 'time') return [0, 0.04, 0.08];
      throw new Error('missing vector');
    };
    vi.mocked(runNetlist).mockResolvedValueOnce(op).mockResolvedValueOnce(missingNode);
    const result = await verifyCircuit(input, { captureWaveforms: true });
    expect(result.transientStatus).toBe('incomplete');
    expect(result.warnings.some((w) => w.code === 'solver-failed')).toBe(true);
  });

  it('rejects a shortened electrical vector', async () => {
    const shortened = transient([], [0, 0.04, 0.08]);
    shortened.vec = (name: string) => name === 'time' ? [0, 0.04, 0.08] : [0, 1];
    vi.mocked(runNetlist).mockResolvedValueOnce(op).mockResolvedValueOnce(shortened);
    expect((await verifyCircuit(input, { captureWaveforms: true })).transientStatus).toBe('incomplete');
  });

  it('keeps a valid full-period capture', async () => {
    vi.mocked(runNetlist).mockResolvedValueOnce(op).mockResolvedValueOnce(transient([], [0, 0.04, 0.08]));
    const result = await verifyCircuit(input, { captureWaveforms: true });
    expect(result.transientStatus).toBe('complete');
    expect(result.timeWaveforms?.time).toEqual([0, 0.04, 0.08]);
  });
});
