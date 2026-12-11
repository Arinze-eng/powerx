/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspacePayload } from '../utils/simulationSnapshot';
import type { BoardInstance } from '../types/board';

const fixtures = vi.hoisted(() => {
  class Runtime {
    onSerialData: ((text: string) => void) | null = null;
    running = false;
    cycles = 0;
    isRunning() { return this.running; }
    getCurrentCycles() { return this.cycles; }
    stop() { this.running = false; }
  }
  const board = { id: 'b', boardKind: 'arduino-uno', activeFileGroupId: 'group-b', running: false, compiledProgram: null as string | null } as BoardInstance;
  return { Runtime, board, previous: vi.fn(), runtime: new Runtime(), files: [{ name: 'sketch.ino', content: 'void setup() {}' }],
    compile: vi.fn(), start: vi.fn(), stop: vi.fn(), watch: vi.fn(), token: 'owner', running: false };
});
vi.mock('../simulation/AVRSimulator', () => ({ AVRSimulator: fixtures.Runtime }));
vi.mock('../store/useSimulatorStore', () => ({
  getBoardSimulator: () => fixtures.runtime,
  useSimulatorStore: {
    getState: () => ({ activeBoardId: 'b', boards: [fixtures.board], components: [], running: fixtures.running,
      serialOutput: 'unrelated user serial', compileBoardProgram: fixtures.compile, startBoard: fixtures.start, stopBoard: fixtures.stop }),
    subscribe: fixtures.watch,
  },
}));
vi.mock('../store/useCompileProgressStore', () => ({ useCompileProgressStore: { getState: () => ({ entries: {} }) } }));
vi.mock('../store/useProjectStore', () => ({ useProjectStore: { getState: () => ({ currentProject: { id: 'project' }, currentExampleId: 'example' }) } }));
vi.mock('../store/useEditorStore', () => ({ useEditorStore: { getState: () => ({ getGroupFiles: () => fixtures.files }) } }));
vi.mock('../lib/authApi', () => ({ getToken: () => fixtures.token }));

import { runAssistantBrowserSimulation } from '../lib/assistantBrowserSimulation';

const checkpoint = () => ({ activeBoardId: 'b', boards: [JSON.parse(JSON.stringify(fixtures.board))],
  fileGroups: { 'group-b': [{ ...fixtures.files[0] }] }, components: [], wires: [], aiHistory: [] }) as unknown as WorkspacePayload;
let fetcher: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  fixtures.runtime = new fixtures.Runtime();
  fixtures.runtime.onSerialData = fixtures.previous;
  fixtures.running = false;
  fixtures.token = 'owner';
  Object.assign(fixtures.board, { boardKind: 'arduino-uno', activeFileGroupId: 'group-b', languageMode: 'arduino', running: false, compiledProgram: null, boardOptions: undefined, spiffsFiles: undefined, libraries: undefined });
  fixtures.files = [{ name: 'sketch.ino', content: 'void setup() {}' }];
  fixtures.compile.mockImplementation((_id: string, hex: string) => { fixtures.board.compiledProgram = hex; });
  fixtures.start.mockImplementation(() => {
    fixtures.board.running = true;
    fixtures.runtime.running = true;
    setTimeout(() => { if (fixtures.runtime.running) fixtures.runtime.cycles++; }, 10);
  });
  fixtures.stop.mockImplementation(() => { fixtures.runtime.stop(); fixtures.board.running = false; });
  fixtures.watch.mockReturnValue(vi.fn());
  fetcher = vi.fn()
    .mockResolvedValueOnce(new Response('{"job_id":"build1"}'))
    .mockResolvedValueOnce(new Response('{"state":"done","result":{"success":true,"hex_content":":020000000000FE\\n:00000001FF"}}'));
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const run = (seconds = 1, signal = new AbortController().signal, saved = checkpoint()) =>
  runAssistantBrowserSimulation(seconds, 'owner', saved, () => true, signal);

describe('single simulator lease operation', () => {
  it('returns only captured AVR session bytes and stops its own board', async () => {
    const operation = run();
    await vi.advanceTimersByTimeAsync(900);
    fixtures.runtime.onSerialData?.('boot\n');
    await vi.advanceTimersByTimeAsync(1500);
    expect(await operation).toEqual({ ok: true, serial: 'boot\n', serial_truncated: false });
    expect(fixtures.stop).toHaveBeenCalledExactlyOnceWith('b');
    expect(fixtures.runtime.onSerialData).toBe(fixtures.previous);
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual(['/api/compile/start', '/api/compile/status/build1']);
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({ board_fqbn: 'arduino:avr:uno', for_hardware: false, files: fixtures.files });
  });

  it('caps requested duration and UTF-8 bytes', async () => {
    const operation = run(999);
    await vi.advanceTimersByTimeAsync(900);
    for (let i = 0; i < 5000; i++) fixtures.runtime.onSerialData?.('é');
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await operation;
    expect(result.ok).toBe(true);
    expect(new TextEncoder().encode(result.serial).length).toBe(8000);
    expect(result).toMatchObject({ serial_truncated: true });
    expect(fixtures.stop).toHaveBeenCalledOnce();
  });


  it('sends the exact saved per-board compiler options, SPIFFS and declared manifest', async () => {
    fixtures.board.boardKind = 'arduino-nano';
    fixtures.board.boardOptions = { flashSize: '8MB', cpuFrequency: '160' } as never;
    fixtures.board.spiffsFiles = [{ name: 'x', contentB64: 'YQ==', size: 1 }];
    fixtures.board.libraries = ['A@1.2', 'B'];
    const operation = run();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await operation).toMatchObject({ ok: true });
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({
      board_fqbn: 'arduino:avr:nano:cpu=atmega328', board_kind: 'arduino-nano',
      board_options: { flashSize: '8MB', cpuFrequency: '160' },
      spiffs_files: [{ name: 'x', content_b64: 'YQ==' }], libraries: ['A@1.2', 'B'],
      language: null, project_id: 'project', example_id: 'example', compile_backend: 'server', for_hardware: false, initiated_by: 'agent',
    });
  });

  it.each([undefined, []] as (string[] | undefined)[])(
    'preserves the undeclared or empty manifest (%s)', async (libraries) => {
      fixtures.board.libraries = libraries;
      const operation = run();
      await vi.advanceTimersByTimeAsync(2000);
      expect(await operation).toMatchObject({ ok: true });
      expect(JSON.parse(fetcher.mock.calls[0][1].body).libraries).toEqual(libraries ?? null);
    });

  it('rejects live configuration that differs from the saved checkpoint', async () => {
    const saved = checkpoint();
    saved.boards[0].libraries = ['Saved'];
    expect(await run(1, undefined, saved)).toMatchObject({ ok: false });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['libraries', 'boardOptions', 'source', 'revision'] as const)(
    'does not run a build if %s changes while compiling', async (change) => {
      let valid = true;
      const operation = runAssistantBrowserSimulation(1, 'owner', checkpoint(), () => valid, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(100);
      if (change === 'libraries') fixtures.board.libraries = ['Changed'];
      if (change === 'boardOptions') fixtures.board.boardOptions = { flashSize: '8MB' } as never;
      if (change === 'source') fixtures.files[0].content = 'changed';
      if (change === 'revision') valid = false;
      await vi.advanceTimersByTimeAsync(1000);
      expect(await operation).toMatchObject({ ok: false });
      expect(fixtures.start).not.toHaveBeenCalled();
    });

  it('includes only a contiguous UTF-8 prefix and marks omitted bytes', async () => {
    const operation = run();
    await vi.advanceTimersByTimeAsync(900);
    fixtures.runtime.onSerialData?.('a'.repeat(7999) + 'é');
    fixtures.runtime.onSerialData?.('b');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await operation).toEqual({ ok: true, serial: 'a'.repeat(7999), serial_truncated: true });
  });

  it('does not mark output exactly at the byte limit as truncated', async () => {
    const operation = run();
    await vi.advanceTimersByTimeAsync(900);
    fixtures.runtime.onSerialData?.('a'.repeat(8000));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await operation).toMatchObject({ ok: true, serial_truncated: false });
  });

  it('rejects an already-aborted lease without issuing a compile', async () => {
    const controller = new AbortController(); controller.abort();
    expect(await run(1, controller.signal)).toMatchObject({ ok: false });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('cancels an unresponsive compiler even when fetch ignores its signal', async () => {
    fetcher.mockReset().mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const operation = run(1, controller.signal);
    controller.abort();
    expect(await operation).toMatchObject({ ok: false });
    expect(fixtures.start).not.toHaveBeenCalled();
  });

  it('times out an unresponsive server compiler and never starts the simulator', async () => {
    fetcher.mockReset().mockImplementation(() => new Promise(() => {}));
    const operation = run();
    await vi.advanceTimersByTimeAsync(35_001);
    expect(await operation).toMatchObject({ ok: false, error: expect.stringContaining('timed out') });
    expect(fixtures.start).not.toHaveBeenCalled();
  });

  it('rejects edits during observation without returning partial output', async () => {
    const operation = run(5);
    await vi.advanceTimersByTimeAsync(900);
    fixtures.runtime.onSerialData?.('partial');
    fixtures.board.libraries = ['changed'];
    await vi.advanceTimersByTimeAsync(200);
    expect(await operation).toMatchObject({ ok: false });
    expect(fixtures.stop).toHaveBeenCalledOnce();
  });

  it('fails closed for unsupported boards and when the server compiler is unavailable', async () => {
    fixtures.board.boardKind = 'raspberry-pi-3';
    expect(await run()).toMatchObject({ ok: false });
    expect(fetcher).not.toHaveBeenCalled();
    fixtures.board.boardKind = 'arduino-uno';
    fetcher.mockReset().mockResolvedValueOnce(new Response('', { status: 503 }));
    expect(await run()).toMatchObject({ ok: false });
    expect(fixtures.start).not.toHaveBeenCalled();
  });

  it('never builds or starts a different sketch or an already-running board', async () => {
    const saved = checkpoint();
    saved.fileGroups['group-b'][0].content = 'different sketch';
    expect(await run(1, undefined, saved)).toMatchObject({ ok: false });
    fixtures.running = true;
    expect(await run()).toMatchObject({ ok: false });
    expect(fixtures.start).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('stops only its owned run when aborted, without reporting partial serial as success', async () => {
    const ctrl = new AbortController();
    const operation = run(5, ctrl.signal);
    await vi.advanceTimersByTimeAsync(900);
    fixtures.runtime.onSerialData?.('partial');
    ctrl.abort();
    expect(await operation).toEqual({ ok: false, error: expect.any(String) });
    expect(fixtures.stop).toHaveBeenCalledExactlyOnceWith('b');
  });

  it('does not stop a new user run on the same runtime after the assistant run was stopped', async () => {
    const operation = run(5);
    await vi.advanceTimersByTimeAsync(900);
    const subscriber = fixtures.watch.mock.calls[0][0];
    subscriber({ boards: [{ ...fixtures.board, running: false }] }, { boards: [{ ...fixtures.board, running: true }] });
    // The assistant has been interrupted; the user can immediately run again.
    fixtures.runtime.running = true;
    expect(await operation).toMatchObject({ ok: false });
    expect(fixtures.stop).not.toHaveBeenCalled();
    expect(fixtures.runtime.onSerialData).toBe(fixtures.previous);
  });
});
