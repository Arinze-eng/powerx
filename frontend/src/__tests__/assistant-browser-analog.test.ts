import { describe, expect, it, vi } from 'vitest';
import { runAnalogMeasurement } from '../components/assistant/analogMeasurementCore';
import { validReadOnlyStep } from '../lib/assistantBrowserReadOnly';

vi.mock('../simulation/spice/storeAdapter', () => ({ buildInputFromStore: () => ({ components: [], wires: [], boards: [] }) }));
vi.mock('../simulation/spice/NetlistBuilder', () => ({ buildNetlist: () => ({
  netlist: 'V1 n1 0 1', voltageSources: ['V1'], pinNetMap: new Map([['a:1', 'n1']]),
  sourcedNets: new Set(['0', 'n1']), floatingGroupByNet: new Map([['0', 0], ['n1', 0]]),
}) }));
const probe = { positive: { component_id: 'a', pin: '1' }, negative: { ground: true }, measurement: 'dc' };
const step = (name: string, args: unknown) => ({ id: 's', revision: 'r', seconds: 3, kind: 'readonly_v1', name, arguments: args });
const makeContext = (solver: any, canvas: any = { components: [], boards: [], wires: [] }) => () => ({ canvas, makeSolver: () => solver });
const solver = () => ({ loadCircuit: vi.fn().mockResolvedValue(undefined), solve: vi.fn(), dispose: vi.fn() });

describe('browser analog handoff', () => {
  it('validates strict paired endpoints, transient ranges and point counts', () => {
    expect(validReadOnlyStep(step('probe_voltage', probe))).toBe(true);
    expect(validReadOnlyStep(step('probe_voltage', { ...probe, negative: { ground: 1 } }))).toBe(false);
    expect(validReadOnlyStep(step('probe_voltage', { ...probe, positive: { ground: true, pin: 'x' } }))).toBe(false);
    expect(validReadOnlyStep(step('probe_voltage', { ...probe, window: { start_s: 0, end_s: 1 } }))).toBe(false);
    const scope = { signals: [{ kind: 'branch_current', branch_id: 'v1' }], window: { start_s: 0, end_s: 2 }, max_points_per_signal: 256 };
    expect(validReadOnlyStep(step('inspect_waveform', scope))).toBe(true);
    expect(validReadOnlyStep(step('inspect_waveform', { ...scope, signals: [] }))).toBe(false);
    expect(validReadOnlyStep(step('inspect_waveform', { ...scope, signals: Array(5).fill(scope.signals[0]) }))).toBe(false);
    expect(validReadOnlyStep(step('inspect_waveform', { ...scope, max_points_per_signal: 257 }))).toBe(false);
    expect(validReadOnlyStep(step('inspect_waveform', { ...scope, window: { start_s: 2, end_s: 2 } }))).toBe(false);
  });
  it('uses and disposes only its dedicated solver and never models firmware GPIO', async () => {
    const owned = solver();
    owned.solve.mockResolvedValue({ timeAxis: new Float64Array(0), warnings: [], vectors: new Map([['v(n1)', { real: new Float64Array([3]), imag: null }]]) });
    const result = await runAnalogMeasurement('probe_voltage', probe, makeContext(owned), new AbortController().signal);
    expect(result).toMatchObject({ ok: true, data: { reading_v: 3, mode: 'analog_snapshot_no_firmware_gpio' } });
    expect(owned.dispose).toHaveBeenCalledOnce();
  });
  it.each(['load', 'solve'])('cancels promptly during %s and disposes its own worker once', async stage => {
    const owned = solver();
    if (stage === 'load') owned.loadCircuit.mockReturnValue(new Promise(() => {}));
    else owned.solve.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const pending = runAnalogMeasurement('probe_voltage', probe, makeContext(owned), controller.signal);
    await vi.waitFor(() => expect(stage === 'load' ? owned.loadCircuit : owned.solve).toHaveBeenCalled());
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, data: { status: 'cancelled', error: expect.stringContaining('unknown') } });
    expect(owned.dispose).toHaveBeenCalledOnce();
  });
  it('does not start a late solve after cancellation during load', async () => {
    const owned = solver(); let finish!: () => void;
    owned.loadCircuit.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    const controller = new AbortController();
    const pending = runAnalogMeasurement('probe_voltage', probe, makeContext(owned), controller.signal);
    controller.abort();
    await pending;
    finish(); await Promise.resolve(); await Promise.resolve();
    expect(owned.solve).not.toHaveBeenCalled();
    expect(owned.dispose).toHaveBeenCalledOnce();
  });
  it('rejects oversized inputs and excessive solver points', async () => {
    const owned = solver();
    const oversized = { components: [{ id: 'a', properties: { value: 'x'.repeat(513000) } }], boards: [], wires: [] };
    expect(await runAnalogMeasurement('probe_voltage', probe, makeContext(owned, oversized), new AbortController().signal)).toMatchObject({ ok: false, data: { status: 'budget_exceeded' } });
    expect(owned.loadCircuit).not.toHaveBeenCalled();
    owned.solve.mockResolvedValue({ timeAxis: new Float64Array(100001), warnings: [], vectors: new Map() });
    expect(await runAnalogMeasurement('probe_voltage', probe, makeContext(owned), new AbortController().signal)).toMatchObject({ ok: false, data: { status: 'budget_exceeded' } });
    expect(owned.dispose).toHaveBeenCalledOnce();
  });
});
