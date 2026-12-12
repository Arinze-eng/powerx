/** @vitest-environment jsdom */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  claim: vi.fn(), result: vi.fn(), runBrowser: vi.fn(), runReadOnly: vi.fn(), canRun: vi.fn(), account: { token: 'owner-token' },
  latest: vi.fn(), get: vi.fn(), byRequest: vi.fn(), checkpoint: vi.fn(), start: vi.fn(), cancel: vi.fn(),
  readDraft: vi.fn(), writeDraft: vi.fn(), clearDraft: vi.fn(), applyFiles: vi.fn(),
  hash: vi.fn(), project: { currentProject: null as { id: string } | null, currentExampleId: null as string | null, workspaceVersion: 1 },
  capabilities: vi.fn(), complete: vi.fn(), load: vi.fn(), clearProject: vi.fn(),
  setHistory: vi.fn(), clearHistory: vi.fn(), confirm: vi.fn(), tool: vi.fn(), electrical: vi.fn(),
  sim: { components: [] as Array<Record<string, unknown>>,
    wires: [] as Array<{ id: string; start: { componentId: string; pinName: string; x: number; y: number };
      end: { componentId: string; pinName: string; x: number; y: number };
      waypoints: Array<{ x: number; y: number }>; color: string; autoRouted: boolean }>,
    boards: [] as Array<{ running?: boolean }>, running: false, activeBoardId: 'board-1' },
  text: { value: '' },
}));
vi.mock('../lib/aiApi', () => ({
  ApiError: class ApiError extends Error { status = 0; retryAfter = null; },
  assistantCapabilities: mocks.capabilities, assistantBrowserComplete: mocks.complete,
  BrowserCompletionUncertainError: class BrowserCompletionUncertainError extends Error {},
}));
vi.mock('../lib/assistantJobsApi', async (importOriginal) => ({
  validBrowserStep: (await importOriginal<typeof import('../lib/assistantJobsApi')>()).validBrowserStep,
  assistantBrowserStepKind: (await importOriginal<typeof import('../lib/assistantJobsApi')>()).assistantBrowserStepKind,
  assistantJobsApi: { latest: mocks.latest, get: mocks.get, byRequest: mocks.byRequest, checkpoint: mocks.checkpoint, start: mocks.start, cancel: mocks.cancel, claimBrowserStep: mocks.claim, submitBrowserResult: mocks.result },
  isTerminalAssistantJob: (s: string) => ['completed', 'failed', 'cancelled', 'canceled'].includes(s),
  validAssistantJobWorkspace: (v: unknown) => !!v,
}));
vi.mock('../lib/assistantLiveDraft', () => ({ readLiveDraft: mocks.readDraft, writeLiveDraft: mocks.writeDraft, clearLiveDraft: mocks.clearDraft }));
vi.mock('../lib/assistantLiveFiles', () => ({ applyFileOnlyCheckpoint: mocks.applyFiles }));
vi.mock('../lib/authApi', () => ({ getToken: () => mocks.account.token }));
vi.mock('../lib/assistantBrowserSimulation', () => ({ browserSimulationBlock: mocks.canRun, runAssistantBrowserSimulation: mocks.runBrowser }));
vi.mock('../lib/assistantBrowserReadOnly', async (original) => ({ ...(await original<typeof import('../lib/assistantBrowserReadOnly')>()), runAssistantBrowserReadOnly: mocks.runReadOnly }));
vi.mock('../utils/projectPayload', () => ({ buildSavePayload: () => ({ name: 'snapshot', file_groups: [], wires_json: JSON.stringify(mocks.sim.wires), code: mocks.text.value }), computeProjectStateHash: mocks.hash }));
vi.mock('../store/useProjectStore', () => ({ useProjectStore: { getState: () => ({ ...mocks.project, clearCurrentProject: mocks.clearProject }) } }));
vi.mock('../store/useSimulatorStore', () => ({ useSimulatorStore: { getState: () => ({ ...mocks.sim, loadProjectState: mocks.load }) } }));
vi.mock('../store/useAssistantHistoryStore', () => {
  const state = { history: [], setHistory: mocks.setHistory, clearHistory: mocks.clearHistory };
  return { useAssistantHistoryStore: Object.assign((selector: (v: typeof state) => unknown) => selector(state), { getState: () => state }) };
});
vi.mock('../components/assistant/assistantContext', () => ({ buildProjectContext: () => ({ code: mocks.text.value }) }));
vi.mock('../components/assistant/assistantTools', () => ({ applyProjectFile: vi.fn(), executeAssistantTool: mocks.tool }));
vi.mock('../components/assistant/electricalCheck', () => ({ runElectricalCheck: mocks.electrical }));
vi.mock('../services/ComponentRegistry', () => ({ ComponentRegistry: { getInstance: () => ({}) } }));

import { AssistantPanel } from '../components/assistant/AssistantPanel';
import { BrowserCompletionUncertainError } from '../lib/aiApi';
import { resetDesignLoop } from '../components/assistant/designLoop';

let root: Root;
let container: HTMLDivElement;

function button(label: string): HTMLButtonElement {
  const element = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label);
  if (!element) throw new Error(`Missing button ${label}`);
  return element;
}
async function click(label: string) { await act(async () => { button(label).click(); await Promise.resolve(); }); }

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  resetDesignLoop();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.capabilities.mockResolvedValue({ vision: false, execution_location: 'server' });
  mocks.latest.mockResolvedValue({ job: null });
  mocks.readDraft.mockResolvedValue(null);
  mocks.writeDraft.mockResolvedValue(undefined);
  mocks.clearDraft.mockResolvedValue(undefined);
  mocks.applyFiles.mockReturnValue(false);
  mocks.hash.mockReturnValue('baseline');
  Object.assign(mocks.sim, { components: [], wires: [], boards: [], running: false, activeBoardId: 'board-1' });
  mocks.text.value = '';
  mocks.load.mockReset();
  mocks.project.currentProject = null; mocks.project.currentExampleId = null; mocks.project.workspaceVersion = 1;
  mocks.confirm.mockReturnValue(false);
  mocks.account.token = 'owner-token';
  mocks.tool.mockReset().mockResolvedValue({ ok: true, data: { blockers: [] } });
  mocks.electrical.mockReset();
  mocks.claim.mockReset().mockResolvedValue({ lease_token: 'lease', lease_seconds: 60 });
  mocks.result.mockReset().mockResolvedValue(undefined);
  mocks.runBrowser.mockReset().mockResolvedValue({ ok: true, serial: 'boot\n' });
  mocks.runReadOnly.mockReset().mockResolvedValue({ ok: true, data_json: '{\"boards\":[]}' });
  mocks.canRun.mockReset().mockReturnValue(null);
  vi.stubGlobal('confirm', mocks.confirm);
  container = document.createElement('div'); document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(createElement(AssistantPanel)); });
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });


describe('browser submit recovery', () => {
  it('restores the draft after capability failure and releases the lock for a subsequent send', async () => {
    mocks.capabilities.mockResolvedValue({ vision: false, execution_location: 'browser' });
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'hello');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    mocks.capabilities.mockRejectedValueOnce(new Error('offline'));
    await click('Send');
    expect(input.value).toBe('hello');
    expect(container.textContent).toContain('Could not verify assistant execution mode');
    await click('Reconnect');
    mocks.complete.mockResolvedValue({ message: { role: 'assistant', content: 'done' }, mode: 'suggest', finish_reason: 'stop' });
    await click('Send');
    expect(mocks.complete).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('done');
  });
  it('keeps the user turn and surfaces uncertainty rather than restoring it for accidental retry', async () => {
    mocks.capabilities.mockResolvedValue({ vision: false, execution_location: 'browser' });
    mocks.complete.mockRejectedValueOnce(new BrowserCompletionUncertainError('The model may still be billed'));
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'build it');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    expect(input.value).toBe('');
    expect(container.textContent).toContain('build it');
    expect(container.textContent).toContain('may still be billed');
    expect(mocks.complete).toHaveBeenCalledTimes(1);
  });

  it('times out a hung capability request, restores the draft and unlocks', async () => {
    mocks.capabilities.mockResolvedValue({ vision: false, execution_location: 'browser' });
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'hello'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    vi.useFakeTimers();
    mocks.capabilities.mockImplementationOnce(() => new Promise(() => {}));
    await click('Send');
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(input.value).toBe('hello');
    expect(container.textContent).toContain('timed out');
    vi.useRealTimers();
    await click('Reconnect');
    mocks.complete.mockResolvedValue({ message: { role: 'assistant', content: 'done' }, mode: 'suggest', finish_reason: 'stop' });
    await click('Send');
    expect(mocks.complete).toHaveBeenCalledTimes(1);
  });

  it('does not apply a completion after an account switch', async () => {
    mocks.capabilities.mockResolvedValue({ vision: false, execution_location: 'browser' });
    let resolve!: (v: unknown) => void;
    mocks.complete.mockReturnValue(new Promise((r) => { resolve = r; }));
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'hello'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await click('Send');
    const historyCalls = mocks.setHistory.mock.calls.length;
    mocks.account.token = 'new-owner';
    await act(async () => { resolve({ message: { role: 'assistant', content: 'private answer' }, mode: 'suggest', finish_reason: 'stop' }); await Promise.resolve(); });
    expect(container.textContent).not.toContain('private answer');
    expect(mocks.setHistory).toHaveBeenCalledTimes(historyCalls);
  });

  it('does not apply an audit or start another round after account change', async () => {
    mocks.capabilities.mockResolvedValue({ vision: false, execution_location: 'browser' });
    mocks.complete.mockResolvedValue({ message: { role: 'assistant', content: 'private answer' }, mode: 'act', finish_reason: 'stop' });
    let resolve!: (v: unknown) => void;
    mocks.tool.mockReturnValue(new Promise((r) => { resolve = r; }));
    await click('Open assistant'); await click('Act');
    const input = container.querySelector('textarea')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'hello'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await click('Send');
    expect(mocks.tool).toHaveBeenCalledWith('audit_wiring', '{}');
    const historyCalls = mocks.setHistory.mock.calls.length;
    mocks.account.token = 'new-owner';
    await act(async () => { resolve({ ok: true, data: { blockers: [{ kind: 'x' }] } }); await Promise.resolve(); });
    expect(mocks.complete).toHaveBeenCalledTimes(1);
    expect(mocks.setHistory).toHaveBeenCalledTimes(historyCalls);
    expect(container.textContent).not.toContain('private answer');
  });

  it('stopping an in-flight tool prevents the next tool and warns changes may remain', async () => {
    mocks.capabilities.mockResolvedValue({ vision: false, execution_location: 'browser' });
    mocks.complete.mockResolvedValue({ message: { role: 'assistant', content: null, tool_calls: [
      { id: 'one', type: 'function', function: { name: 'write_file', arguments: '{}' } },
      { id: 'two', type: 'function', function: { name: 'write_file', arguments: '{}' } },
    ] }, mode: 'act', finish_reason: 'tool_calls' });
    let resolve!: (v: unknown) => void;
    mocks.tool.mockReturnValue(new Promise((r) => { resolve = r; }));
    await click('Open assistant'); await click('Act');
    const input = container.querySelector('textarea')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'hello'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await click('Send');
    await click('Stop');
    await act(async () => { resolve({ ok: true, data: {} }); await Promise.resolve(); });
    expect(mocks.tool).toHaveBeenCalledTimes(1);
    expect(mocks.complete).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('in-flight tool may already have changed the project');
  });

});
