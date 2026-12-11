/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardInstance } from '../types/board';
import type { WorkspacePayload } from '../utils/simulationSnapshot';

const f = vi.hoisted(() => ({
  board: { id: 'b', boardKind: 'esp32', activeFileGroupId: 'g', languageMode: 'arduino', running: false } as BoardInstance,
  files: [{ name: 'main.ino', content: 'void setup() {}' }], token: 'owner', running: false,
  compile: vi.fn(), start: vi.fn(), stop: vi.fn(),
}));
vi.mock('../store/useSimulatorStore', () => ({
  getBoardSimulator: () => undefined,
  useSimulatorStore: { getState: () => ({ activeBoardId: 'b', boards: [f.board], components: [], running: f.running,
    compileBoardProgram: f.compile, startBoard: f.start, stopBoard: f.stop }) },
}));
vi.mock('../store/useCompileProgressStore', () => ({ useCompileProgressStore: { getState: () => ({ entries: {} }) } }));
vi.mock('../store/useProjectStore', () => ({ useProjectStore: { getState: () => ({ currentProject: { id: 'p' }, currentExampleId: 'e' }) } }));
vi.mock('../store/useEditorStore', () => ({ useEditorStore: { getState: () => ({ getGroupFiles: () => f.files }) } }));
vi.mock('../lib/authApi', () => ({ getToken: () => f.token }));
import { runAssistantBrowserSimulation } from '../lib/assistantBrowserSimulation';

const saved = () => ({ activeBoardId: 'b', boards: [JSON.parse(JSON.stringify(f.board))],
  fileGroups: { g: f.files.map(x => ({ ...x })) }, components: [], wires: [] }) as unknown as WorkspacePayload;
const run = (signal = new AbortController().signal, current = () => true, deadline?: number) =>
  runAssistantBrowserSimulation(1, 'owner', saved(), current, signal, deadline);
let fetcher: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks();
  Object.assign(f.board, { boardKind: 'esp32', languageMode: 'arduino', running: false, boardOptions: undefined, libraries: undefined, spiffsFiles: undefined });
  f.files = [{ name: 'main.ino', content: 'void setup() {}' }]; f.token = 'owner'; f.running = false;
  fetcher = vi.fn().mockResolvedValueOnce(new Response('{"job_id":"job_1"}'))
    .mockResolvedValueOnce(new Response('{"tier":"github_actions","state":"done","result":{"success":true}}'));
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { delete window.__VELXIO_API_BASE__; vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('ESP32 Actions compile-only handoff', () => {
  it.each(['esp32', 'esp32-s3', 'esp32-c3', 'esp32-cam'] as const)('compiles %s on Actions without running or inventing serial', async kind => {
    f.board.boardKind = kind;
    const op = run(); await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toEqual({ ok: false, error: expect.stringMatching(/Compile-only:.*compilation succeeded.*Simulation is unavailable.*did not run.*no serial/i) });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/compile/intermediary/esp/start', '/api/compile/status/job_1']);
    expect(fetcher.mock.calls[0][1]).toMatchObject({ credentials: 'omit', headers: { Authorization: 'Bearer owner' } });
    expect(fetcher.mock.calls[1][1]).toMatchObject({ credentials: 'omit', headers: { Authorization: 'Bearer owner' } });
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({ files: f.files, board_kind: kind,
      compile_backend: 'github_actions', initiated_by: 'agent', language: 'arduino', for_hardware: false, project_id: 'p' });
    expect(f.compile).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
  });
  it('fails closed on an invalid admin Actions selection without retry, polling, or simulation', async () => {
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"detail":"Invalid admin Actions selection"}', { status: 409 }));
    expect(await run()).toMatchObject({ ok: false, error: expect.stringMatching(/could not be confirmed.*Simulation is unavailable.*did not run/i) });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/compile/intermediary/esp/start']);
    expect(f.compile).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
  });
  it('does not send source or credentials to an untrusted compile origin', async () => {
    window.__VELXIO_API_BASE__ = 'https://untrusted.example/api';
    expect(await run()).toMatchObject({ ok: false });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('rejects an unexpected lane instead of falling back to the server', async () => {
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"job_id":"x"}'))
      .mockResolvedValueOnce(new Response('{"tier":"local","state":"done","result":{"success":true}}'));
    const op = run(); await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toMatchObject({ ok: false, error: expect.stringContaining('could not be confirmed') });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('reports a failed compile, not success', async () => {
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"job_id":"x"}'))
      .mockResolvedValueOnce(new Response('{"tier":"github_actions","state":"error"}'));
    const op = run(); await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toMatchObject({ ok: false, error: expect.stringContaining('compilation failed') });
  });
  it.each(['libraries', 'spiffs', 'language'] as const)('refuses unsupported %s before dispatch', async which => {
    if (which === 'libraries') f.board.libraries = ['Pinned@1.2'];
    if (which === 'spiffs') f.board.spiffsFiles = [{ name: 'x', contentB64: 'YQ==', size: 1 }];
    if (which === 'language') f.board.languageMode = 'espidf';
    expect(await run()).toMatchObject({ ok: false }); expect(fetcher).not.toHaveBeenCalled();
  });
  it('stops polling on a workspace change and warns remote work may continue', async () => {
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"job_id":"x"}'))
      .mockImplementation(() => new Promise(() => {}));
    let current = true;
    const op = run(undefined, () => current); await vi.advanceTimersByTimeAsync(800);
    current = false; await vi.advanceTimersByTimeAsync(300);
    expect(await op).toMatchObject({ ok: false, error: expect.stringContaining('remote build may have started or may continue') });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('bounds a start request that ignores abort and does not retry', async () => {
    fetcher.mockReset().mockImplementation(() => new Promise(() => {}));
    const op = run(undefined, () => true, performance.now() + 4000);
    await vi.advanceTimersByTimeAsync(2100);
    expect(await op).toMatchObject({ ok: false, error: expect.stringContaining('remote build may have started or may continue') });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('aborts without retry and warns when the start response is lost', async () => {
    fetcher.mockReset().mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const op = run(controller.signal); controller.abort();
    expect(await op).toMatchObject({ ok: false, error: expect.stringContaining('remote build may have started or may continue') });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('rejects a stale snapshot and invalid operation deadline before dispatch', async () => {
    expect(await run(undefined, () => false)).toMatchObject({ ok: false });
    expect(await run(undefined, () => true, NaN)).toMatchObject({ ok: false });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('never continues polling after an account switch', async () => {
    const op = run(); f.token = 'other';
    await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toMatchObject({ ok: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('does not issue a request after the owner changes', async () => {
    f.token = 'other'; expect(await run()).toMatchObject({ ok: false }); expect(fetcher).not.toHaveBeenCalled();
  });
});
