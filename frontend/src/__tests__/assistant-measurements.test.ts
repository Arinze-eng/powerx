import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import {
  resolveMeasurement,
  runAssistantMeasurement,
  summarizeMeasurement,
} from '../components/assistant/assistantMeasurements';

const canvas = vi.hoisted(() => ({ components: [], wires: [], boards: [] }));
vi.mock('../store/useSimulatorStore', () => ({
  useSimulatorStore: { getState: () => canvas, subscribe: () => () => {} },
}));

afterEach(() => vi.unstubAllGlobals());

const point = (component_id: string, pin: string) => ({ component_id, pin });
function wire(id: string, a: string, ap: string, b: string, bp: string) {
  return {
    id,
    start: { componentId: a, pinName: ap },
    end: { componentId: b, pinName: bp },
    color: '#000',
    waypoints: [],
  };
}

describe('browser assistant measurements', () => {
  it('accepts two points in one floating island, but not a synthetic reference across islands', () => {
    const components = ['bat1', 'bat2'].flatMap((id) => [
      { id, metadataId: 'battery-9v', properties: {} },
      { id: `r-${id}`, metadataId: 'resistor', properties: { value: '1k' } },
    ]);
    const wires = ['bat1', 'bat2'].flatMap((id) => [
      wire(`${id}+`, id, '+', `r-${id}`, '1'),
      wire(`${id}-`, id, '−', `r-${id}`, '2'),
    ]);
    const deck = buildNetlist({ components, wires, boards: [], analysis: { kind: 'op' } });
    expect(
      resolveMeasurement(deck, {
        kind: 'voltage',
        positive: point('bat1', '+'),
        negative: point('r-bat1', '2'),
      }),
    ).not.toBeNull();
    expect(
      resolveMeasurement(deck, {
        kind: 'voltage',
        positive: point('bat1', '+'),
        negative: point('bat2', '−'),
      }),
    ).toBeNull();
    expect(
      resolveMeasurement(deck, {
        kind: 'voltage',
        positive: point('bat1', '+'),
        negative: { ground: true },
      }),
    ).toBeNull();
    expect(
      resolveMeasurement(deck, { kind: 'branch_current', branch_id: 'not-a-branch' }),
    ).toBeNull();
  });

  it('measures the differential trace of two opposed 10 V RMS signals', () => {
    const t = Array.from({ length: 5001 }, (_, i) => 0.1 * (i / 5000) ** 1.25);
    const a = t.map((x) => 10 * Math.SQRT2 * Math.sin(2 * Math.PI * 50 * x));
    const diff = a.map((v) => v - -v);
    const r = summarizeMeasurement(t, diff, { start_s: 0, end_s: 0.1 }, 32)!;
    expect(r.rms).toBeCloseTo(20, 3);
    expect(r.frequency_hz).toBeCloseTo(50, 2);
    expect(r.samples!.length).toBeLessThanOrEqual(32);
  });

  it('keeps a captured spike in the stats and bounded preview, and rejects truncated data', () => {
    const t = Array.from({ length: 101 }, (_, i) => i / 1000);
    const x = t.map((_, i) => (i === 51 ? 325 : 0));
    const window = { start_s: 0.02, end_s: 0.09 };
    const r = summarizeMeasurement(t, x, window, 8)!;
    expect(r.peak_abs).toBe(325);
    expect(r.samples).toContainEqual([0.051, 325]);
    expect(r.frequency_hz).toBeNull();
    expect(summarizeMeasurement(t.slice(0, 80), x.slice(0, 80), window)).toBeNull();
    expect(summarizeMeasurement(t, x.slice(1), window)).toBeNull();
  });

  it('validates input and has no Node/server fallback', async () => {
    const leads = { positive: point('a', '+'), negative: { ground: true } };
    vi.stubGlobal('Worker', undefined);
    expect(
      await runAssistantMeasurement('probe_voltage', { ...leads, measurement: 'rms' }),
    ).toMatchObject({ ok: false, data: { status: 'invalid_input' } });
    expect(
      await runAssistantMeasurement('probe_voltage', { ...leads, measurement: 'dc' }),
    ).toMatchObject({ ok: false, data: { status: 'browser_required' } });
  });
});
