/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ execute: vi.fn(), measure: vi.fn(), listeners: [] as Array<() => void> }));
vi.mock('../components/assistant/assistantMeasurements', () => ({ runAssistantMeasurement: mocks.measure }));
vi.mock('../components/assistant/assistantTools', () => ({ executeAssistantTool: mocks.execute }));
vi.mock('../store/useSimulatorStore', () => ({ useSimulatorStore: { subscribe: (fn: () => void) => { mocks.listeners.push(fn); return () => {}; } } }));
vi.mock('../store/useElectricalStore', () => ({ useElectricalStore: { subscribe: (fn: () => void) => { mocks.listeners.push(fn); return () => {}; } } }));
vi.mock('../store/useEditorStore', () => ({ useEditorStore: { subscribe: (fn: () => void) => { mocks.listeners.push(fn); return () => {}; } } }));
vi.mock('../store/useProjectStore', () => ({ useProjectStore: { subscribe: (fn: () => void) => { mocks.listeners.push(fn); return () => {}; } } }));
import { runAssistantBrowserReadOnly } from '../lib/assistantBrowserReadOnly';
import { assistantJobsApi, validBrowserStep } from '../lib/assistantJobsApi';
const step = (name: string, args: unknown = {}) => ({ id: 's', revision: 'r', seconds: 3, kind: 'readonly_v1', name, arguments: args });
beforeEach(() => { mocks.execute.mockReset(); mocks.measure.mockReset(); mocks.listeners.length = 0; localStorage.clear(); });
describe('read-only browser protocol', () => {
  it.each([
    step('list_parts', { query: '', category: 'sensors', limit: 60 }), step('list_boards', { query: 'uno' }),
    step('describe_part', { type: 'led' }), step('audit_wiring'),
    step('read_live_measurements', { component_id: 'part-1' }),
  ])('validates and dispatches the exact allowed step $name', async (value) => {
    mocks.execute.mockResolvedValue({ ok: true, data: { value: 42 } });
    expect(validBrowserStep(value)).toBe(true);
    expect(await runAssistantBrowserReadOnly(value, () => true, new AbortController().signal)).toEqual({ ok: true, data_json: '{"value":42}' });
    expect(mocks.execute).toHaveBeenCalledOnce();
    expect(mocks.execute).toHaveBeenCalledWith(value.name, JSON.stringify(value.arguments));
  });
  it.each([
    step('write_file', {}), step('compile'), step('list_parts', { limit: 61 }), step('list_parts', { category: 'bad' }),
    step('list_boards', { run: true }), step('describe_part', {}), step('describe_part', { type: ' ' }),
    step('read_live_measurements', { component_id: '' }), step('audit_wiring', { offset: 0 }),
    step('list_boards', { query: 'code();' }), { ...step('list_parts'), seconds: 4 }, { ...step('list_parts'), extra: true },
    { id: 's', revision: 'r', seconds: 3, kind: 'future' }, { id: 's', revision: 'r', seconds: 3, name: 'compile' },
  ])('rejects and never dispatches invalid request %#', async (value) => {
    expect(validBrowserStep(value)).toBe(false);
    expect((await runAssistantBrowserReadOnly(value, () => true, new AbortController().signal)).ok).toBe(false);
    expect(mocks.execute).not.toHaveBeenCalled();
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    await expect(assistantJobsApi.claimBrowserStep('job', value as never, 'owner')).rejects.toThrow('Invalid browser step');
    expect(fetchMock).not.toHaveBeenCalled(); vi.unstubAllGlobals();
  });
  it.each([
    step('probe_voltage', { positive: { component_id: 'r', pin: '1' }, negative: { ground: true }, measurement: 'dc' }),
    step('inspect_waveform', { signals: [{ kind: 'branch_current', branch_id: 'v1' }], window: { start_s: 0, end_s: 1 } }),
  ])('dispatches analog only to dedicated measurement $name', async (value) => {
    const controller = new AbortController();
    mocks.measure.mockResolvedValue({ ok: true, data: { mode: 'analog_snapshot_no_firmware_gpio' } });
    expect(await runAssistantBrowserReadOnly(value, () => true, controller.signal)).toEqual({ ok: true, data_json: '{"mode":"analog_snapshot_no_firmware_gpio"}' });
    expect(mocks.measure).toHaveBeenCalledWith(value.name, value.arguments, controller.signal);
    expect(mocks.execute).not.toHaveBeenCalled();
  });
  it('keeps the legacy AVR protocol and rejects AVR extras', () => {
    expect(validBrowserStep({ id: 's', revision: 'r', seconds: 3 })).toBe(true);
    expect(validBrowserStep({ id: 's', revision: 'r', seconds: 3, name: 'compile' })).toBe(false);
  });
  it('returns safe failures for oversized UTF-8, bad results and tool failures', async () => {
    for (const outcome of [{ ok: true, data: { s: 'é'.repeat(6000) } }, { ok: true, data: [] }, { ok: false, data: { error: 'secret' } }]) {
      mocks.execute.mockResolvedValueOnce(outcome);
      const result = await runAssistantBrowserReadOnly(step('list_boards'), () => true, new AbortController().signal);
      expect(result.ok).toBe(false); expect(result.data_json).toBeUndefined(); expect(result.error).not.toContain('secret');
    }
  });
  it('reports stale if the source changes in flight even if restored', async () => {
    let finish!: (value: unknown) => void;
    mocks.execute.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const result = runAssistantBrowserReadOnly(step('audit_wiring'), () => true, new AbortController().signal);
    await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce());
    mocks.listeners[0](); finish({ ok: true, data: { safe: true } });
    expect(await result).toEqual({ ok: false, error: expect.stringContaining('changed') });
  });
  it('aborts hung dispatch and never reports success', async () => {
    mocks.execute.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const result = runAssistantBrowserReadOnly(step('list_boards'), () => true, controller.signal);
    await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce());
    controller.abort(); expect((await result).ok).toBe(false);
  });
  it('refuses invalid JSON and byte-oversize submission', async () => {
    localStorage.setItem('powerx.auth.token', 'owner');
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    for (const data_json of ['[]', '1', 'bad', JSON.stringify({ text: '💡'.repeat(3000) })])
      await expect(assistantJobsApi.submitBrowserResult('j', 's', 'l', { ok: true, data_json }, 'owner')).rejects.toThrow('Invalid browser read-only result');
    expect(fetchMock).not.toHaveBeenCalled(); vi.unstubAllGlobals();
  });
});
