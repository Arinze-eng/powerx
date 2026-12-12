/** @vitest-environment jsdom */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  claim: vi.fn(), presence: vi.fn(), result: vi.fn(), runBrowser: vi.fn(), runReadOnly: vi.fn(), canRun: vi.fn(), account: { token: 'owner-token' },
  latest: vi.fn(), get: vi.fn(), byRequest: vi.fn(), checkpoint: vi.fn(), start: vi.fn(), cancel: vi.fn(),
  readDraft: vi.fn(), writeDraft: vi.fn(), clearDraft: vi.fn(), applyFiles: vi.fn(),
  hash: vi.fn(), project: { currentProject: null as { id: string } | null, currentExampleId: null as string | null, workspaceVersion: 1 },
  capabilities: vi.fn(), complete: vi.fn(), load: vi.fn(), clearProject: vi.fn(),
  setHistory: vi.fn(), clearHistory: vi.fn(), confirm: vi.fn(),
  sim: { components: [] as Array<Record<string, unknown>>,
    wires: [] as Array<{ id: string; start: { componentId: string; pinName: string; x: number; y: number };
      end: { componentId: string; pinName: string; x: number; y: number };
      waypoints: Array<{ x: number; y: number }>; color: string; autoRouted: boolean }>,
    boards: [] as Array<{ running?: boolean }>, running: false, activeBoardId: 'board-1' },
  text: { value: '' },
}));
vi.mock('../lib/aiApi', () => ({
  ApiError: class ApiError extends Error { status = 0; retryAfter = null; },
  assistantCapabilities: mocks.capabilities, assistantComplete: mocks.complete,
}));
vi.mock('../lib/assistantJobsApi', async (importOriginal) => ({
  validBrowserStep: (await importOriginal<typeof import('../lib/assistantJobsApi')>()).validBrowserStep,
  assistantBrowserStepKind: (await importOriginal<typeof import('../lib/assistantJobsApi')>()).assistantBrowserStepKind,
  assistantJobsApi: { latest: mocks.latest, get: mocks.get, byRequest: mocks.byRequest, checkpoint: mocks.checkpoint, start: mocks.start, cancel: mocks.cancel, claimBrowserStep: mocks.claim, presenceBrowserStep: mocks.presence, submitBrowserResult: mocks.result },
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
vi.mock('../components/assistant/assistantTools', () => ({ applyProjectFile: vi.fn(), executeAssistantTool: vi.fn() }));
vi.mock('../components/assistant/electricalCheck', () => ({ runElectricalCheck: vi.fn() }));
vi.mock('../services/ComponentRegistry', () => ({ ComponentRegistry: { getInstance: () => ({}) } }));

import { AssistantPanel } from '../components/assistant/AssistantPanel';
import { ApiError } from '../lib/aiApi';
import { beginWireGeometryNormalization } from '../lib/wireGeometryNormalization';
import { detachAssistantWorkspace } from '../lib/assistantWorkspaceEpoch';
import { isDesignLocked, resetDesignLoop, setDesignLocked } from '../components/assistant/designLoop';

const workspace = { boards_json: '[]', components_json: '[]', wires_json: '[]', file_groups: [] };
const view = (status: string) => ({ job_id: 'job-1', status, workspace, messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'done' }], events: [{ type: 'tool_result', name: 'wire' }], error: null });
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
  mocks.claim.mockReset().mockResolvedValue({ lease_token: 'lease', lease_seconds: 60 });
  mocks.presence.mockReset().mockResolvedValue({ ok: true, expires_in: 60 });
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

describe('server assistant panel', () => {
  it('reconnects without submitting and requires confirmation before replacing workspace', async () => {
    mocks.latest.mockResolvedValue({ job: view('completed') });
    await click('Open assistant');
    expect(mocks.start).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Server job: completed');
    await click('Load result');
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.load).not.toHaveBeenCalled();
    mocks.confirm.mockReturnValue(true);
    await click('Load result');
    expect(mocks.load).toHaveBeenCalledWith({ boards: [], fileGroups: {}, components: [], wires: [], activeBoardId: null, aiHistory: [] });
    expect(mocks.setHistory).toHaveBeenCalledWith(view('completed').messages);
    expect(mocks.clearDraft).toHaveBeenCalledWith('owner-token', { jobId: 'job-1' });
  });

  it('dismisses only the displayed job\'s draft', async () => {
    mocks.latest.mockResolvedValue({ job: view('completed') });
    await click('Open assistant');
    await click('Dismiss result');
    expect(mocks.clearDraft).toHaveBeenCalledWith('owner-token', { jobId: 'job-1' });
  });

  it('clears a missing lookup only if its original request and job still match', async () => {
    await act(async () => root.unmount());
    mocks.readDraft.mockResolvedValue({ requestId: 'old-request', jobId: null, projectId: null, expectedHash: 'baseline' });
    const missing = new ApiError(404, 'not found', null);
    missing.status = 404;
    mocks.byRequest.mockRejectedValue(missing);
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); await Promise.resolve(); });
    expect(mocks.clearDraft).toHaveBeenCalledWith('owner-token', { requestId: 'old-request', jobId: null });
  });

  it('loads validated simulator components and preserves their properties', async () => {
    const component = { id: 'led-1', metadataId: 'led', x: 10, y: 20, properties: { color: 'red' } };
    mocks.latest.mockResolvedValue({ job: { ...view('completed'), workspace: { ...workspace, components_json: JSON.stringify([component]) } } });
    mocks.confirm.mockReturnValue(true);
    await click('Open assistant');
    await click('Load result');
    expect(mocks.load).toHaveBeenCalledWith(expect.objectContaining({ components: [component] }));
  });

  it('refuses invalid simulator components before clearing the current project', async () => {
    mocks.latest.mockResolvedValue({ job: { ...view('completed'), workspace: { ...workspace, components_json: '[{"id":"broken"}]' } } });
    mocks.confirm.mockReturnValue(true);
    await click('Open assistant');
    await click('Load result');
    expect(container.textContent).toContain('invalid components');
    expect(mocks.clearProject).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it('polls a reconnected job and displays failure rather than claiming success', async () => {
    mocks.latest.mockResolvedValue({ job: view('running') });
    mocks.get.mockResolvedValue({ ...view('failed'), error: 'Provider unavailable' });
    await click('Open assistant');
    await act(async () => { await Promise.resolve(); });
    expect(mocks.start).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Provider unavailable');
    expect(container.textContent).toContain('Server job: failed');
    expect(container.textContent).not.toContain('Load result');
  });

  it('recovers the last committed partial result and closes interrupted tool calls', async () => {
    const partial = { ...view('failed'), error: 'Interrupted', messages: [
      { role: 'user', content: 'Build it' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'add_wire', arguments: '{}' } }] },
    ] };
    mocks.latest.mockResolvedValue({ job: partial });
    mocks.confirm.mockReturnValue(true);
    await click('Open assistant');
    await click('Load partial result');
    expect(mocks.confirm.mock.calls[0][0]).toContain('uncertain outcome');
    expect(mocks.load).toHaveBeenCalledOnce();
    expect(mocks.setHistory).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', tool_call_id: 'call-1' }),
    ]));
  });

  it('fails closed and disables send when the recovery check fails', async () => {
    mocks.latest.mockRejectedValue(new Error('database unavailable'));
    await click('Open assistant');
    expect(container.textContent).toContain('database unavailable');
    expect(button('Send').disabled).toBe(true);
    expect(button('Reconnect')).toBeTruthy();
  });

  it('does not replace a newer active job with a stale recovered job', async () => {
    await act(async () => root.unmount());
    let release!: (draft: { requestId: string; jobId: string; projectId: null; expectedHash: string }) => void;
    const stale = { requestId: 'request-old', jobId: 'old', projectId: null, expectedHash: 'baseline' };
    mocks.readDraft.mockReturnValueOnce(new Promise((resolve) => { release = resolve; })).mockResolvedValue(stale);
    const newer = { ...view('running'), job_id: 'new' };
    mocks.latest.mockResolvedValue({ job: newer });
    mocks.get.mockImplementation(async (id: string) => id === 'old' ? { ...view('completed'), job_id: 'old' } : newer);
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); });
    await click('Open assistant');
    await act(async () => { release(stale); await Promise.resolve(); });
    expect(container.textContent).toContain('Server job: running');
    expect(container.textContent).not.toContain('Server job: completed');
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it('cancel requests the server and reflects its actual resulting status', async () => {
    mocks.latest.mockResolvedValue({ job: view('running') });
    mocks.get.mockResolvedValue(view('running'));
    mocks.cancel.mockResolvedValue({ job_id: 'job-1', status: 'running' });
    await click('Open assistant');
    await click('Cancel job');
    expect(mocks.cancel).toHaveBeenCalledWith('job-1');
    expect(container.textContent).toContain('Server job: running');
  });
});

describe('server job submission', () => {
  it('submits without a live or recoverable draft if the epoch cannot be read', async () => {
    mocks.start.mockResolvedValue({ job_id: 'job-1', status: 'queued' });
    mocks.get.mockResolvedValue({ ...view('running'), workspace_revision: '1' });
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Build');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const original = Storage.prototype.getItem;
    const blocked = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (key === 'powerx.assistant.workspaceEpoch') throw new DOMException('Blocked', 'SecurityError');
      return original.call(this, key);
    });
    await click('Send');
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(mocks.writeDraft).not.toHaveBeenCalled();
    expect(mocks.checkpoint).not.toHaveBeenCalled();
    expect(mocks.applyFiles).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
    expect(container.textContent).toContain('automatic recovery are disabled');
    blocked.mockRestore();
    mocks.latest.mockResolvedValue({ job: view('running') });
    await act(async () => { window.dispatchEvent(new Event('powerx-open-assistant-task')); await Promise.resolve(); });
    expect(mocks.writeDraft).not.toHaveBeenCalled();
    expect(mocks.applyFiles).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it('freezes the workspace, context and messages before waiting for draft storage', async () => {
    let release!: () => void;
    mocks.writeDraft.mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));
    mocks.start.mockResolvedValue({ job_id: 'job-1', status: 'queued' });
    mocks.get.mockResolvedValue(view('running'));
    mocks.text.value = 'old project code';
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Build old project');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    expect(mocks.start).not.toHaveBeenCalled();
    mocks.text.value = 'new project code';
    mocks.sim.activeBoardId = 'new-board';
    mocks.project.workspaceVersion++;
    detachAssistantWorkspace();
    await act(async () => { release(); await Promise.resolve(); });
    expect(mocks.start.mock.calls[0][0]).toMatchObject({
      workspace: { code: 'old project code', active_board_id: 'board-1' },
      context: { code: 'old project code' },
      messages: [{ role: 'user', content: 'Build old project' }],
    });
  });

  it('notifies when another tab fences off a live job without cancelling it', async () => {
    mocks.start.mockResolvedValue({ job_id: 'job-1', status: 'queued' });
    mocks.get.mockResolvedValue(view('running'));
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Build');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    await act(async () => {
      detachAssistantWorkspace();
      window.dispatchEvent(new StorageEvent('storage', { key: 'powerx.assistant.workspaceEpoch' }));
    });
    expect(container.textContent).toContain('Live updates and automatic restore are paused');
    expect(container.textContent).toContain('Server assistant jobs continue');
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it('notifies when a stale persisted draft is found on recovery', async () => {
    await act(async () => root.unmount());
    detachAssistantWorkspace();
    mocks.readDraft.mockResolvedValue({ requestId: 'old', jobId: 'job-1', projectId: null, expectedHash: 'baseline', workspaceEpoch: null });
    mocks.latest.mockResolvedValue({ job: view('running') });
    mocks.get.mockResolvedValue(view('running'));
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); });
    await click('Open assistant');
    expect(container.textContent).toContain('Live updates and automatic restore are paused');
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it('requires reconnect before another send if submission cannot be confirmed', async () => {
    mocks.start.mockRejectedValue(new Error('network lost'));
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Build this');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Reconnect before sending again');
    expect(button('Send').disabled).toBe(true);
    mocks.byRequest.mockResolvedValue(view('running'));
    mocks.get.mockResolvedValue(view('running'));
    await click('Reconnect');
    expect(mocks.latest).toHaveBeenCalledTimes(3);
    expect(mocks.byRequest).toHaveBeenCalledWith(mocks.start.mock.calls[0][0].request_id);
    expect(mocks.start).toHaveBeenCalledOnce();
  });

  it.each([
    ['keep the design as is', false, true],
    ['unlock the design', true, false],
    ['keep the design as is, do not unlock anything', false, true],
  ])('applies act-mode lock intent before sending %s', async (text, before, expected) => {
    setDesignLocked(before);
    mocks.start.mockResolvedValue({ job_id: 'job-1', status: 'queued' });
    await click('Open assistant');
    await click('Act');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    expect(mocks.start.mock.calls[0][0].design_locked).toBe(expected);
    expect(isDesignLocked()).toBe(expected);
    expect(container.textContent).toContain(expected ? 'Design locked.' : 'Design unlocked.');
  });

  it('applies committed server edits while a job is still running', async () => {
    mocks.start.mockResolvedValue({ job_id: 'job-1', status: 'queued' });
    mocks.get.mockResolvedValue({ ...view('running'), workspace: null, messages: [], workspace_revision: 'changed-1' });
    mocks.checkpoint.mockResolvedValue(view('running'));
    mocks.applyFiles.mockReturnValue(true);
    await click('Open assistant');
    await click('Act');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Edit the sketch');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(mocks.checkpoint).toHaveBeenCalledWith('job-1');
    expect(mocks.applyFiles).toHaveBeenCalledWith(workspace);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Server job: running');
  });

  it('ignores a checkpoint that arrives after creating a blank workspace', async () => {
    let release!: (value: ReturnType<typeof view> & { workspace_revision: string }) => void;
    mocks.start.mockResolvedValue({ job_id: 'job-1', status: 'queued' });
    mocks.get.mockResolvedValue({ ...view('running'), workspace: null, workspace_revision: '1' });
    mocks.checkpoint.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Edit');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    expect(mocks.checkpoint).toHaveBeenCalled();
    detachAssistantWorkspace();
    await act(async () => { release({ ...view('running'), workspace_revision: '1' }); await Promise.resolve(); });
    expect(mocks.applyFiles).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it('does not reconnect an obsolete draft after reload, but still discovers the task', async () => {
    await act(async () => root.unmount());
    detachAssistantWorkspace();
    mocks.readDraft.mockResolvedValue({ requestId: 'old', jobId: 'job-1', projectId: null, expectedHash: 'baseline' });
    mocks.latest.mockResolvedValue({ job: view('completed') });
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); });
    await click('Open assistant');
    expect(mocks.load).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Server job: completed');
    expect(button('Load result')).toBeTruthy();
  });

  it('includes an existing browser lock in the submitted snapshot', async () => {
    setDesignLocked(true);
    mocks.start.mockResolvedValue({ job_id: 'job-1', status: 'queued' });
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Explain this');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    expect(mocks.start.mock.calls[0][0].design_locked).toBe(true);
    expect(isDesignLocked()).toBe(true);
  });

  it('sends the snapshot once and never cancels the server job on unmount', async () => {
    let resolveStart!: (value: { job_id: string; status: string }) => void;
    mocks.start.mockReturnValue(new Promise((resolve) => { resolveStart = resolve; }));
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, 'Build this');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(mocks.start.mock.calls[0][0]).toMatchObject({
      request_id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
      mode: 'suggest', design_locked: false, messages: [{ role: 'user', content: 'Build this' }],
      workspace: { name: 'snapshot', active_board_id: 'board-1' },
    });
    expect(mocks.start.mock.calls[0][1]).toBe('owner-token');
    await act(async () => { root.unmount(); });
    expect(mocks.cancel).not.toHaveBeenCalled();
    // Recreate the root so common cleanup stays safe after this explicit unmount.
    root = createRoot(container);
    await act(async () => { resolveStart({ job_id: 'job-1', status: 'queued' }); await Promise.resolve(); });
    expect(mocks.start).toHaveBeenCalledOnce();
  });
});


describe('checkpoint geometry normalization', () => {
  const wire = () => ({ id: 'w', start: { componentId: 'a', pinName: 'p', x: 0, y: 0 },
    end: { componentId: 'b', pinName: 'p', x: 10, y: 10 }, waypoints: [], color: 'red', autoRouted: true });

  async function startWithLoadedCheckpoint() {
    vi.useFakeTimers();
    mocks.project.currentProject = { id: 'project-1' };
    const loaded = { ...workspace, wires_json: JSON.stringify([wire()]) };
    mocks.load.mockImplementation((payload) => {
      mocks.sim.wires = structuredClone(payload.wires);
      mocks.project.workspaceVersion++;
    });
    mocks.start.mockResolvedValue({ job_id: 'job-1', status: 'queued' });
    mocks.get.mockResolvedValueOnce({ ...view('running'), workspace: null, workspace_revision: '1' })
      .mockResolvedValue({ ...view('running'), workspace: null, workspace_revision: '2' });
    mocks.checkpoint.mockResolvedValueOnce({ ...view('running'), workspace: loaded, workspace_revision: '1' })
      .mockResolvedValue({ ...view('running'), workspace: loaded, workspace_revision: '2' });
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Build');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(mocks.load).toHaveBeenCalledTimes(1);
  }

  function normalize() {
    const finish = beginWireGeometryNormalization();
    mocks.sim.wires = mocks.sim.wires.map((w) => ({ ...w, start: { ...w.start, x: 7 }, waypoints: [{ x: 7, y: 10 }] }));
    finish?.(JSON.stringify(mocks.sim.wires));
  }
  async function pollAgain() { await act(async () => { await vi.advanceTimersByTimeAsync(1500); }); }
  afterEach(() => vi.useRealTimers());

  it('continues across consecutive verified render-settle geometry writes', async () => {
    await startWithLoadedCheckpoint();
    normalize();
    const finish = beginWireGeometryNormalization();
    mocks.sim.wires = mocks.sim.wires.map((w) => ({ ...w, end: { ...w.end, x: 20 } }));
    finish?.(JSON.stringify(mocks.sim.wires));
    await pollAgain();
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('Live updates paused');
  });

  it.each(['file edit', 'manual route', 'manual move', 'workspace swap', 'running', 'board running', 'unmarked write'])(
    'blocks after %s', async (change) => {
      await startWithLoadedCheckpoint();
      if (change === 'file edit') mocks.text.value = 'user code';
      if (change === 'manual route') mocks.sim.wires = mocks.sim.wires.map((w) => ({ ...w, autoRouted: false, waypoints: [{ x: 50, y: 50 }] }));
      if (change === 'manual move') mocks.sim.wires = mocks.sim.wires.map((w) => ({ ...w, waypoints: [{ x: 50, y: 50 }] }));
      if (change === 'workspace swap') mocks.project.workspaceVersion++;
      if (change === 'running') mocks.sim.running = true;
      if (change === 'board running') mocks.sim.boards = [{ running: true }];
      if (change === 'unmarked write') mocks.sim.wires = mocks.sim.wires.map((w) => ({ ...w, start: { ...w.start, x: 7 } }));
      else normalize();
      await pollAgain();
      expect(mocks.load).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('Live updates paused');
    },
  );

  it('rejects edits made by a synchronous subscriber during a tagged wire write', async () => {
    await startWithLoadedCheckpoint();
    const finish = beginWireGeometryNormalization();
    const computed = mocks.sim.wires.map((w) => ({ ...w, start: { ...w.start, x: 7 } }));
    mocks.sim.wires = computed.map((w) => ({ ...w, waypoints: [{ x: 90, y: 90 }] }));
    finish?.(JSON.stringify(computed));
    await pollAgain();
    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Live updates paused');
  });
});


describe('intermediary browser handoff', () => {
  const pending = { ...view('waiting_browser'), workspace: null, workspace_revision: 'rev-1',
    browser_step: { id: 'step-1', revision: 'rev-1', seconds: 3 } };
  const checkpoint = { ...pending, workspace: { ...workspace, active_board_id: 'board-1', boards_json: JSON.stringify([{ id: 'board-1', boardKind: 'arduino-uno' }]) } };
  const baseline = () => JSON.stringify({ name: 'snapshot', file_groups: [], wires_json: '[]', code: '', active_board_id: 'board-1' });
  async function returnToEditor({ linked = true } = {}) {
    await act(async () => root.unmount());
    mocks.capabilities.mockResolvedValue({ execution_location: 'intermediary', vision: false });
    mocks.latest.mockResolvedValue({ job: pending });
    mocks.get.mockResolvedValue(pending);
    if (linked) mocks.readDraft.mockResolvedValue({ jobId: 'job-1', requestId: 'request-1', projectId: null, expectedHash: baseline() });
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); });
  }
  afterEach(() => vi.useRealTimers());

  it('reconnects, claims, and resumes with the drawer closed', async () => {
    mocks.checkpoint.mockResolvedValue(checkpoint);
    await returnToEditor();
    expect(button('Open assistant')).toBeTruthy();
    expect(mocks.claim).toHaveBeenCalledWith('job-1', pending.browser_step, 'owner-token', expect.any(AbortSignal));
    expect(mocks.claim.mock.invocationCallOrder[0]).toBeLessThan(mocks.load.mock.invocationCallOrder[0]);
    expect(mocks.runBrowser).toHaveBeenCalledWith(3, 'owner-token', expect.any(Object), expect.any(Function), expect.any(AbortSignal), expect.any(Number));
    expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', { ok: true, serial: 'boot\n' }, 'owner-token', expect.any(AbortSignal));
  });

  it.each([['esp32', true], ['arduino-uno', false]])('handles ESP compile-only steps safely for %s', async (boardKind, allowed) => {
    const step = { ...pending.browser_step, kind: 'esp_compile_v1' };
    const esp = { ...pending, browser_step: step };
    const espCheckpoint = { ...checkpoint, browser_step: step,
      workspace: { ...checkpoint.workspace, boards_json: JSON.stringify([{ id: 'board-1', boardKind }]) } };
    mocks.checkpoint.mockResolvedValue(espCheckpoint);
    mocks.claim.mockResolvedValue({ lease_token: 'lease', lease_seconds: 1800 });
    let release!: (result: { ok: boolean; error: string }) => void;
    mocks.runBrowser.mockReturnValue(new Promise(resolve => { release = resolve; }));
    await act(async () => root.unmount());
    mocks.capabilities.mockResolvedValue({ execution_location: 'intermediary', vision: false });
    mocks.latest.mockResolvedValue({ job: esp }); mocks.get.mockResolvedValue(esp);
    mocks.readDraft.mockResolvedValue({ jobId: 'job-1', requestId: 'request-1', projectId: null, expectedHash: baseline() });
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); });
    await click('Open assistant');
    expect(container.textContent).toContain('Waiting for ESP GitHub Actions compile-only step');
    expect(mocks.claim).toHaveBeenCalledOnce();
    if (allowed) {
      expect(container.textContent).toContain('Running ESP GitHub Actions compile only');
      expect(mocks.runBrowser).toHaveBeenCalledWith(3, 'owner-token', expect.any(Object), expect.any(Function), expect.any(AbortSignal), expect.any(Number));
      await act(async () => { release({ ok: false, error: 'Compile-only succeeded; no serial observed.' }); });
      expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', { ok: false, error: 'Compile-only succeeded; no serial observed.' }, 'owner-token', expect.any(AbortSignal));
    } else {
      expect(mocks.runBrowser).not.toHaveBeenCalled();
      expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', { ok: false, error: expect.stringContaining('does not match') }, 'owner-token', expect.any(AbortSignal));
    }
  });

  it('routes a kindless ESP step to the compile-only path without the simulation time budget', async () => {
    mocks.checkpoint.mockResolvedValue({ ...checkpoint, workspace: { ...checkpoint.workspace,
      boards_json: JSON.stringify([{ id: 'other', boardKind: 'arduino-uno' }, { id: 'board-1', boardKind: 'esp32-s3' }]) } });
    mocks.claim.mockResolvedValue({ lease_token: 'lease', lease_seconds: 1800 });
    let release!: (result: { ok: boolean; error: string }) => void;
    mocks.runBrowser.mockReturnValue(new Promise(resolve => { release = resolve; }));
    await returnToEditor();
    await click('Open assistant');
    expect(container.textContent).toContain('Running ESP GitHub Actions compile only');
    expect(container.textContent).not.toContain('Building and observing serial');
    expect(mocks.runBrowser).toHaveBeenCalledWith(3, 'owner-token', expect.objectContaining({ activeBoardId: 'board-1' }), expect.any(Function), expect.any(AbortSignal), expect.any(Number));
    await act(async () => { release({ ok: false, error: 'Compile-only; no simulation was run.' }); });
    expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', { ok: false, error: 'Compile-only; no simulation was run.' }, 'owner-token', expect.any(AbortSignal));
  });

  it.each([
    { active_board_id: null, boards_json: JSON.stringify([{ id: 'board-1', boardKind: 'esp32' }]) },
    { active_board_id: 'missing', boards_json: JSON.stringify([{ id: 'board-1', boardKind: 'esp32' }]) },
    { active_board_id: 'board-1', boards_json: JSON.stringify([{ id: 'board-1', boardKind: 'esp32' }, { id: 'board-1', boardKind: 'arduino-uno' }]) },
  ])('does not claim or run for an ambiguous active board %#', async (bad) => {
    mocks.checkpoint.mockResolvedValue({ ...checkpoint, workspace: { ...checkpoint.workspace, ...bad } });
    await returnToEditor();
    await click('Open assistant');
    expect(container.textContent).toContain('no unambiguous active board');
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.runBrowser).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it('keeps an ESP compile alive under its 30-minute lease and rejects a late result after cancellation', async () => {
    vi.useFakeTimers();
    const step = { ...pending.browser_step, kind: 'esp_compile_v1' };
    const esp = { ...pending, browser_step: step };
    mocks.checkpoint.mockResolvedValue({ ...checkpoint, browser_step: step,
      workspace: { ...checkpoint.workspace, boards_json: JSON.stringify([{ id: 'board-1', boardKind: 'esp32' }]) } });
    mocks.claim.mockResolvedValue({ lease_token: 'lease', lease_seconds: 1800 });
    let release!: (result: { ok: boolean; error: string }) => void;
    mocks.runBrowser.mockReturnValue(new Promise(resolve => { release = resolve; }));
    await act(async () => root.unmount());
    mocks.latest.mockResolvedValue({ job: esp }); mocks.get.mockResolvedValue(esp);
    mocks.readDraft.mockResolvedValue({ jobId: 'job-1', requestId: 'request-1', projectId: null, expectedHash: baseline() });
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); });
    const signal = mocks.runBrowser.mock.calls[0][4] as AbortSignal;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(signal.aborted).toBe(false);
    mocks.get.mockResolvedValue({ ...esp, status: 'cancelled', browser_step: null });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(signal.aborted).toBe(true);
    await act(async () => { release({ ok: false, error: 'compile-only' }); });
    expect(mocks.result).not.toHaveBeenCalled();
  });

  it('claims and submits a read-only browser step without running a simulation', async () => {
    const readonly = { ...pending, browser_step: { ...pending.browser_step, kind: 'readonly_v1', name: 'list_boards', arguments: {} } };
    mocks.checkpoint.mockResolvedValue({ ...checkpoint, browser_step: readonly.browser_step });
    await act(async () => root.unmount());
    mocks.capabilities.mockResolvedValue({ execution_location: 'intermediary', vision: false });
    mocks.latest.mockResolvedValue({ job: readonly }); mocks.get.mockResolvedValue(readonly);
    mocks.readDraft.mockResolvedValue({ jobId: 'job-1', requestId: 'request-1', projectId: null, expectedHash: baseline() });
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); });
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.runReadOnly).toHaveBeenCalledWith(readonly.browser_step, expect.any(Function), expect.any(AbortSignal));
    expect(mocks.runBrowser).not.toHaveBeenCalled();
    expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', { ok: true, data_json: '{"boards":[]}' }, 'owner-token', expect.any(AbortSignal));
  });

  it('reports a stale read-only result if the user edits during the operation', async () => {
    const readonly = { ...pending, browser_step: { ...pending.browser_step, kind: 'readonly_v1', name: 'audit_wiring', arguments: {} } };
    let release!: (result: { ok: boolean; data_json: string }) => void;
    mocks.runReadOnly.mockReturnValue(new Promise(resolve => { release = resolve; }));
    mocks.checkpoint.mockResolvedValue({ ...checkpoint, browser_step: readonly.browser_step });
    await act(async () => root.unmount());
    mocks.capabilities.mockResolvedValue({ execution_location: 'intermediary', vision: false });
    mocks.latest.mockResolvedValue({ job: readonly }); mocks.get.mockResolvedValue(readonly);
    mocks.readDraft.mockResolvedValue({ jobId: 'job-1', requestId: 'request-1', projectId: null, expectedHash: baseline() });
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); });
    mocks.text.value = 'new user edit';
    await act(async () => release({ ok: true, data_json: '{"boards":[]}' }));
    expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', { ok: false, error: expect.stringContaining('changed') }, 'owner-token', expect.any(AbortSignal));
    expect(mocks.text.value).toBe('new user edit');
  });

  it('never claims a malicious read-only operation', async () => {
    const bad = { ...pending, browser_step: { ...pending.browser_step, kind: 'readonly_v1', name: 'write_file', arguments: {} } };
    mocks.checkpoint.mockResolvedValue({ ...checkpoint, browser_step: bad.browser_step });
    await act(async () => root.unmount());
    mocks.capabilities.mockResolvedValue({ execution_location: 'intermediary', vision: false });
    mocks.latest.mockResolvedValue({ job: bad }); mocks.get.mockResolvedValue(bad);
    mocks.readDraft.mockResolvedValue({ jobId: 'job-1', requestId: 'request-1', projectId: null, expectedHash: baseline() });
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); });
    expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.runReadOnly).not.toHaveBeenCalled(); expect(mocks.runBrowser).not.toHaveBeenCalled();
  });

  it('never downgrades intermediary submission to a browser-mode turn', async () => {
    mocks.capabilities.mockResolvedValue({ execution_location: 'intermediary', vision: false });
    mocks.start.mockResolvedValue({ job_id: 'job-1', status: 'queued' });
    mocks.get.mockResolvedValue(view('running'));
    await click('Open assistant');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Build it');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it.each(['unlinked', 'different-project', 'dirty', 'running', 'stale-checkpoint', 'claimed-elsewhere'])('does not load or run for %s', async (reason) => {
    mocks.checkpoint.mockResolvedValue(reason === 'stale-checkpoint' ? { ...checkpoint, workspace_revision: 'rev-2' } : checkpoint);
    if (reason === 'claimed-elsewhere') {
      const conflict = new ApiError(409, 'Already claimed', null);
      conflict.status = 409;
      mocks.claim.mockRejectedValue(conflict);
    }
    if (reason === 'dirty') mocks.text.value = 'unsaved changes';
    if (reason === 'different-project') mocks.project.currentProject = { id: 'another-project' };
    if (reason === 'running') { mocks.sim.running = true; mocks.canRun.mockReturnValue('Stop your running simulation'); }
    await returnToEditor({ linked: reason !== 'unlinked' });
    expect(mocks.claim).toHaveBeenCalledTimes(reason === 'claimed-elsewhere' ? 1 : 0);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.runBrowser).not.toHaveBeenCalled();
    expect(mocks.result).not.toHaveBeenCalled();
    await click('Open assistant');
    expect(container.textContent).toContain('Waiting for browser step');
  });

  it('does not repeat an uncertain claim', async () => {
    vi.useFakeTimers();
    mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.claim.mockRejectedValue(new Error('response lost'));
    await returnToEditor();
    await act(async () => { await vi.advanceTimersByTimeAsync(4500); });
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.runBrowser).not.toHaveBeenCalled();
    expect(mocks.result).not.toHaveBeenCalled();
  });

  it('never executes after the local lease deadline, even if claim returns late', async () => {
    vi.useFakeTimers();
    let release!: (value: { lease_token: string; lease_seconds: number }) => void;
    mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.claim.mockReturnValue(new Promise(resolve => { release = resolve; }));
    await returnToEditor();
    await act(async () => { await vi.advanceTimersByTimeAsync(40000); release({ lease_token: 'lease', lease_seconds: 60 }); });
    expect(mocks.runBrowser).not.toHaveBeenCalled();
    expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', expect.objectContaining({ ok: false }), 'owner-token', expect.any(AbortSignal));
  });

  it('does not execute a server job even when deployment mode is now intermediary', async () => {
    mocks.checkpoint.mockResolvedValue(checkpoint);
    await act(async () => root.unmount());
    mocks.capabilities.mockResolvedValue({ execution_location: 'intermediary', vision: false });
    const serverJob = { ...pending, execution_location: 'server' };
    mocks.latest.mockResolvedValue({ job: serverJob }); mocks.get.mockResolvedValue(serverJob);
    mocks.readDraft.mockResolvedValue({ jobId: 'job-1', requestId: 'request-1', projectId: null, expectedHash: baseline() });
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); });
    expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.runBrowser).not.toHaveBeenCalled();
  });

  it('does not apply or execute if the editor changes during claim', async () => {
    let release!: (value: { lease_token: string; lease_seconds: number }) => void;
    mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.claim.mockReturnValue(new Promise(resolve => { release = resolve; }));
    await returnToEditor();
    mocks.text.value = 'typed during claim';
    await act(async () => release({ lease_token: 'lease', lease_seconds: 60 }));
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.runBrowser).not.toHaveBeenCalled();
    expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', { ok: false, error: expect.any(String) }, 'owner-token', expect.any(AbortSignal));
  });

  it('does not apply, execute, or deliver after the signed-in account changes', async () => {
    let release!: (value: { lease_token: string; lease_seconds: number }) => void;
    mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.claim.mockReturnValue(new Promise(resolve => { release = resolve; }));
    await returnToEditor();
    mocks.account.token = 'new-token';
    await act(async () => release({ lease_token: 'lease', lease_seconds: 60 }));
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.runBrowser).not.toHaveBeenCalled();
    expect(mocks.result).not.toHaveBeenCalled();
  });

  it('reconnects an intermediary job after deployment mode changes to server', async () => {
    const oldJob = { ...pending, execution_location: 'intermediary' };
    mocks.checkpoint.mockResolvedValue({ ...checkpoint, execution_location: 'intermediary' });
    await act(async () => root.unmount());
    mocks.capabilities.mockResolvedValue({ execution_location: 'server', vision: false });
    mocks.latest.mockResolvedValue({ job: oldJob }); mocks.get.mockResolvedValue(oldJob);
    mocks.readDraft.mockResolvedValue({ jobId: 'job-1', requestId: 'request-1', projectId: null, expectedHash: baseline() });
    root = createRoot(container);
    await act(async () => { root.render(createElement(AssistantPanel)); });
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.result).toHaveBeenCalledOnce();
  });

  it.each([403, 422, 409, 503])('only clears the durable marker for definitive claim rejection %i', async status => {
    vi.useFakeTimers();
    const error = new ApiError(status, 'rejected', null); error.status = status;
    mocks.claim.mockRejectedValue(error); mocks.checkpoint.mockResolvedValue(checkpoint);
    await returnToEditor();
    const marker = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).find(k => k.startsWith('powerx.assistant.browser-attempt.'));
    expect(!!marker).toBe(status !== 403 && status !== 422);
    await act(async () => { await vi.advanceTimersByTimeAsync(4500); });
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.runBrowser).not.toHaveBeenCalled();
  });

  it.each(['claim', 'result'])('aborts a hung %s request without replay', async which => {
    vi.useFakeTimers(); mocks.checkpoint.mockResolvedValue(checkpoint);
    const hang = (...args: unknown[]) => new Promise((_resolve, reject) => {
      const signal = args[args.length - 1] as AbortSignal;
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    if (which === 'claim') mocks.claim.mockImplementation(hang);
    else mocks.result.mockImplementation(hang);
    await returnToEditor();
    await act(async () => { await vi.advanceTimersByTimeAsync(which === 'claim' ? 10000 : 58000); });
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.runBrowser).toHaveBeenCalledTimes(which === 'claim' ? 0 : 1);
    expect(mocks.result).toHaveBeenCalledTimes(which === 'claim' ? 0 : 1);
    const call = which === 'claim' ? mocks.claim.mock.calls[0] : mocks.result.mock.calls[0];
    expect((call[call.length - 1] as AbortSignal).aborted).toBe(true);
  });

  it('aborts an overlong operation at 50 seconds and submits an interruption within the lease', async () => {
    vi.useFakeTimers(); mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.runBrowser.mockImplementation((_seconds, _owner, _snapshot, _matches, signal: AbortSignal) =>
      new Promise(resolve => signal.addEventListener('abort', () => resolve({ ok: false, error: 'interrupted' }), { once: true })));
    await returnToEditor();
    await act(async () => { await vi.advanceTimersByTimeAsync(49_999); });
    expect(mocks.result).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', { ok: false, error: expect.stringContaining('interrupted') }, 'owner-token', expect.any(AbortSignal));
    expect(mocks.runBrowser).toHaveBeenCalledOnce();
  });

  it('allows the full 35 second build plus observation and result delivery', async () => {
    vi.useFakeTimers();
    const longStep = { ...pending, browser_step: { ...pending.browser_step, seconds: 10 } };
    mocks.checkpoint.mockResolvedValue({ ...checkpoint, browser_step: longStep.browser_step });
    mocks.runBrowser.mockImplementation((seconds) => new Promise(resolve =>
      setTimeout(() => resolve({ ok: true, serial: 'ok', serial_truncated: false }), 35_000 + seconds * 1000)));
    await act(async () => root.unmount());
    mocks.latest.mockResolvedValue({ job: longStep }); mocks.get.mockResolvedValue(longStep);
    mocks.readDraft.mockResolvedValue({ jobId: 'job-1', requestId: 'request-1', projectId: null, expectedHash: baseline() });
    root = createRoot(container); await act(async () => root.render(createElement(AssistantPanel)));
    await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
    expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', { ok: true, serial: 'ok', serial_truncated: false }, 'owner-token', expect.any(AbortSignal));
  });

  it('reserves the build and delivery budget after a slow claim', async () => {
    vi.useFakeTimers();
    const longStep = { ...pending, execution_location: 'intermediary', browser_step: { ...pending.browser_step, seconds: 10 } };
    let release!: (value: { lease_token: string; lease_seconds: number }) => void;
    mocks.claim.mockReturnValue(new Promise(resolve => { release = resolve; }));
    mocks.checkpoint.mockResolvedValue({ ...checkpoint, browser_step: longStep.browser_step });
    await act(async () => root.unmount());
    mocks.latest.mockResolvedValue({ job: longStep }); mocks.get.mockResolvedValue(longStep);
    mocks.readDraft.mockResolvedValue({ jobId: 'job-1', requestId: 'request-1', projectId: null, expectedHash: baseline() });
    root = createRoot(container); await act(async () => root.render(createElement(AssistantPanel)));
    await act(async () => { await vi.advanceTimersByTimeAsync(7000); release({ lease_token: 'lease', lease_seconds: 60 }); });
    expect(mocks.runBrowser.mock.calls[0][0]).toBeLessThanOrEqual(6);
    expect(mocks.result).toHaveBeenCalledOnce();
  });

  it('keeps polling independently and allows a long execution within the claim lease', async () => {
    vi.useFakeTimers();
    mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.claim.mockResolvedValue({ lease_token: 'lease', lease_seconds: 900 });
    mocks.runBrowser.mockImplementation(() => new Promise(resolve =>
      setTimeout(() => resolve({ ok: true, serial: 'late' }), 360_000)));
    await returnToEditor();
    await act(async () => { await vi.advanceTimersByTimeAsync(360_000); });
    expect(mocks.get.mock.calls.length).toBeGreaterThan(2);
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.runBrowser).toHaveBeenCalledOnce();
    expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', { ok: true, serial: 'late' }, 'owner-token', expect.any(AbortSignal));
  });

  it('aborts a running lease when polling observes a different server revision, and never delivers its result', async () => {
    vi.useFakeTimers();
    mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.claim.mockResolvedValue({ lease_token: 'lease', lease_seconds: 900 });
    let release!: (result: { ok: boolean; serial: string }) => void;
    mocks.runBrowser.mockReturnValue(new Promise(resolve => { release = resolve; }));
    await returnToEditor();
    const signal = mocks.runBrowser.mock.calls[0][4] as AbortSignal;
    mocks.get.mockResolvedValue({ ...pending, workspace_revision: 'rev-2', browser_step: { ...pending.browser_step, revision: 'rev-2' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(signal.aborted).toBe(true);
    await act(async () => { release({ ok: true, serial: 'stale' }); });
    expect(mocks.result).not.toHaveBeenCalled();
  });

  it('aborts on remote cancellation without delivering or replaying the browser step', async () => {
    vi.useFakeTimers();
    mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.claim.mockResolvedValue({ lease_token: 'lease', lease_seconds: 1500 });
    let release!: (result: { ok: boolean; serial: string }) => void;
    mocks.runBrowser.mockReturnValue(new Promise(resolve => { release = resolve; }));
    await returnToEditor();
    const signal = mocks.runBrowser.mock.calls[0][4] as AbortSignal;
    mocks.get.mockResolvedValue({ ...pending, status: 'cancelled', browser_step: null });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(signal.aborted).toBe(true);
    await act(async () => { release({ ok: true, serial: 'stale' }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(mocks.result).not.toHaveBeenCalled();
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.runBrowser).toHaveBeenCalledOnce();
  });

  it('renews presence for a parked step at most every 10 seconds and retries after a failed renewal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.canRun.mockReturnValue('Another operation is running.');
    mocks.presence.mockRejectedValueOnce(new Error('offline'));
    await returnToEditor();
    expect(mocks.presence).toHaveBeenCalledOnce();
    expect(mocks.presence).toHaveBeenCalledWith('job-1', pending.browser_step, 'owner-token');
    expect(mocks.claim).not.toHaveBeenCalled();
    // The failed renewal cleared the throttle, so the next poll (+5s) renews at once.
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(mocks.presence).toHaveBeenCalledTimes(2);
    // The +10s poll is inside the 10-second throttle window.
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(mocks.presence).toHaveBeenCalledTimes(2);
    // The +15s poll is outside it.
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(mocks.presence).toHaveBeenCalledTimes(3);
    expect(mocks.presence.mock.calls.every(([, step]) => step.id === 'step-1')).toBe(true);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it('passes a monotonic deadline unaffected by wall-clock changes', async () => {
    vi.useFakeTimers();
    mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.claim.mockResolvedValue({ lease_token: 'lease', lease_seconds: 1500 });
    mocks.runBrowser.mockReturnValue(new Promise(() => {}));
    const before = performance.now();
    await returnToEditor();
    const deadline = mocks.runBrowser.mock.calls[0][5] as number;
    expect(deadline).toBeGreaterThanOrEqual(before + 1_490_000);
    expect(deadline).toBeLessThanOrEqual(performance.now() + 1_490_000);
    const signal = mocks.runBrowser.mock.calls[0][4] as AbortSignal;
    vi.setSystemTime(Date.now() + 86_400_000);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(signal.aborted).toBe(false);
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.runBrowser).toHaveBeenCalledOnce();
  });

  it('aborts a long operation when the workspace changes and rejects its stale success', async () => {
    vi.useFakeTimers(); mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.claim.mockResolvedValue({ lease_token: 'lease', lease_seconds: 900 });
    let release!: (result: { ok: boolean; serial: string }) => void;
    mocks.runBrowser.mockReturnValue(new Promise(resolve => { release = resolve; }));
    await returnToEditor();
    const signal = mocks.runBrowser.mock.calls[0][4] as AbortSignal;
    mocks.text.value = 'user edit';
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(signal.aborted).toBe(true);
    await act(async () => { release({ ok: true, serial: 'stale' }); });
    expect(mocks.result).toHaveBeenCalledWith('job-1', 'step-1', 'lease', { ok: false, error: expect.stringContaining('interrupted') }, 'owner-token', expect.any(AbortSignal));
  });

  it('cancellation aborts the running operation and suppresses late result delivery', async () => {
    mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.claim.mockResolvedValue({ lease_token: 'lease', lease_seconds: 900 });
    let release!: (result: { ok: boolean; serial: string }) => void;
    mocks.runBrowser.mockReturnValue(new Promise(resolve => { release = resolve; }));
    mocks.cancel.mockResolvedValue({});
    await returnToEditor();
    const signal = mocks.runBrowser.mock.calls[0][4] as AbortSignal;
    await click('Open assistant');
    await click('Cancel job');
    expect(signal.aborted).toBe(true);
    await act(async () => { release({ ok: true, serial: 'stale' }); });
    expect(mocks.result).not.toHaveBeenCalled();
  });

  it('uses claim dispatch time for the long operation deadline', async () => {
    vi.useFakeTimers();
    mocks.checkpoint.mockResolvedValue(checkpoint);
    let release!: (value: { lease_token: string; lease_seconds: number }) => void;
    mocks.claim.mockReturnValue(new Promise(resolve => { release = resolve; }));
    mocks.runBrowser.mockImplementation((_seconds, _owner, _snapshot, _matches, signal: AbortSignal) =>
      new Promise(resolve => signal.addEventListener('abort', () => resolve({ ok: false, error: 'interrupted' }), { once: true })));
    await returnToEditor();
    await act(async () => { await vi.advanceTimersByTimeAsync(7000); release({ lease_token: 'lease', lease_seconds: 900 }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(882_999); });
    expect(mocks.result).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(mocks.result).toHaveBeenCalledOnce();
  });

  it('does not retry an uncertain result or rerun the step', async () => {
    vi.useFakeTimers();
    mocks.checkpoint.mockResolvedValue(checkpoint);
    mocks.result.mockRejectedValueOnce(new Error('result response lost'));
    await returnToEditor();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.runBrowser).toHaveBeenCalledOnce();
    expect(mocks.result).toHaveBeenCalledTimes(1);
  });
});
