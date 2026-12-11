/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BoardInstance } from '../types/board';
import type { WorkspacePayload } from '../utils/simulationSnapshot';

const f = vi.hoisted(() => {
  class Pico {
    onSerialData: ((chunk: string, uart?: number) => void) | null = null;
    running = false;
    cycles = 0;
    isRunning() { return this.running; }
    getCurrentCycles() { return this.cycles; }
    stop() { this.running = false; }
  }
  class Avr extends Pico {}
  return { Pico, Avr, runtime: new Pico(), previous: vi.fn(),
    board: { id: 'b', boardKind: 'raspberry-pi-pico', activeFileGroupId: 'g', languageMode: 'arduino', running: false, compiledProgram: null } as BoardInstance,
    files: [{ name: 'sketch.ino', content: 'void setup() {}' }],
    compile: vi.fn(), start: vi.fn(), stop: vi.fn(), subscribe: vi.fn(), verify: vi.fn(), token: 'owner', running: false };
});
vi.mock('../simulation/verify/verifyFromStore', () => ({ verifyCircuitFromStore: f.verify }));
vi.mock('../simulation/AVRSimulator', () => ({ AVRSimulator: f.Avr }));
vi.mock('../simulation/RP2040Simulator', () => ({ RP2040Simulator: f.Pico }));
vi.mock('../store/useSimulatorStore', () => ({
  getBoardSimulator: () => f.runtime,
  useSimulatorStore: {
    getState: () => ({ activeBoardId: 'b', boards: [f.board], components: [], running: f.running,
      compileBoardProgram: f.compile, startBoard: f.start, stopBoard: f.stop }),
    subscribe: f.subscribe,
  },
}));
vi.mock('../store/useCompileProgressStore', () => ({ useCompileProgressStore: { getState: () => ({ entries: {} }) } }));
vi.mock('../store/useProjectStore', () => ({ useProjectStore: { getState: () => ({ currentProject: { id: 'p' }, currentExampleId: 'e' }) } }));
vi.mock('../store/useEditorStore', () => ({ useEditorStore: { getState: () => ({ getGroupFiles: () => f.files }) } }));
vi.mock('../lib/authApi', () => ({ getToken: () => f.token }));
import { runAssistantBrowserSimulation } from '../lib/assistantBrowserSimulation';

const firmware = readFileSync(resolve(process.cwd(), 'src/__tests__/board-buses/fixtures/conf-rp2040-console/conf-rp2040-console.ino.bin'));
const firmwareB64 = firmware.toString('base64');
const completed = (binary: string, job_id = 'pico_job') => new Response(JSON.stringify({
  job_id, state: 'done', result: { success: true, binary_type: 'bin', binary_content: binary },
}));

const saved = () => ({ activeBoardId: 'b', boards: [JSON.parse(JSON.stringify(f.board))],
  fileGroups: { g: f.files.map(x => ({ ...x })) }, components: [], wires: [] }) as unknown as WorkspacePayload;
const run = (signal = new AbortController().signal, current = () => true, deadline?: number) =>
  runAssistantBrowserSimulation(1, 'owner', saved(), current, signal, deadline);
let fetcher: ReturnType<typeof vi.fn>;
const globals = window as unknown as { __velxio_compile_backend__?: string; __velxio_prebuilt_firmware__?: unknown };

beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks();
  delete globals.__velxio_compile_backend__; delete globals.__velxio_prebuilt_firmware__;
  f.runtime = new f.Pico(); f.runtime.onSerialData = f.previous;
  Object.assign(f.board, { boardKind: 'raspberry-pi-pico', languageMode: 'arduino', running: false, compiledProgram: null, libraries: undefined, boardOptions: undefined, spiffsFiles: undefined });
  f.running = false; f.token = 'owner'; f.files = [{ name: 'sketch.ino', content: 'void setup() {}' }];
  f.compile.mockImplementation((_id: string, program: string) => { f.board.compiledProgram = program; });
  f.start.mockImplementation(() => { f.board.running = true; f.runtime.running = true; setTimeout(() => f.runtime.cycles++, 10); });
  f.stop.mockImplementation(() => { f.runtime.stop(); f.board.running = false; });
  f.subscribe.mockReturnValue(vi.fn()); f.verify.mockResolvedValue(null);
  fetcher = vi.fn().mockResolvedValueOnce(new Response('{"job_id":"pico_job"}'))
    .mockResolvedValueOnce(completed(firmwareB64));
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); delete globals.__velxio_compile_backend__; delete globals.__velxio_prebuilt_firmware__; });

describe('existing browser Pico simulator handoff', () => {
  it.each(['raspberry-pi-pico', 'pi-pico-w'] as const)('uses %s compiler settings and the existing board runtime exactly once', async kind => {
    f.board.boardKind = kind; f.board.libraries = [];
    const op = run(); await vi.advanceTimersByTimeAsync(900);
    f.runtime.onSerialData?.('hello '); f.runtime.onSerialData?.('\xc3'); f.runtime.onSerialData?.('\xa9');
    f.runtime.onSerialData?.('not monitor', 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toMatchObject({ ok: true, serial: 'hello é', serial_truncated: false, error: expect.stringContaining('manual inputs') });
    expect(f.previous).toHaveBeenCalledWith('not monitor', 1);
    expect(f.runtime.onSerialData).toBe(f.previous);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][0]).toMatch(/\/compile\/intermediary\/start$/);
    expect(fetcher.mock.calls[1][0]).toMatch(/\/compile\/status\/pico_job$/);
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({ board_fqbn: kind === 'pi-pico-w' ? 'rp2040:rp2040:rpipicow' : 'rp2040:rp2040:rpipico',
      board_kind: kind, language: 'arduino', compile_backend: 'server', libraries: [], initiated_by: 'agent', for_hardware: false, files: f.files });
    expect(f.verify).toHaveBeenCalledOnce(); expect(f.compile).toHaveBeenCalledOnce(); expect(f.start).toHaveBeenCalledExactlyOnceWith('b'); expect(f.stop).toHaveBeenCalledExactlyOnceWith('b');
  });
  it('accepts another existing compiled Pico fixture', async () => {
    const image = readFileSync(resolve(process.cwd(), 'src/__tests__/board-buses/fixtures/rp2040-uart-chip/rp2040-uart-chip.ino.bin')).toString('base64');
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"job_id":"pico_job"}'))
      .mockResolvedValueOnce(completed(image));
    const op = run(); await vi.advanceTimersByTimeAsync(2000);
    expect(await op).toMatchObject({ ok: true });
    expect(f.compile).toHaveBeenCalledWith('b', image, expect.anything());
  });
  it('forwards the github_actions compiler selection', async () => {
    globals.__velxio_compile_backend__ = 'github_actions';
    const op = run(); await vi.advanceTimersByTimeAsync(2000);
    expect(await op).toMatchObject({ ok: true });
    expect(JSON.parse(fetcher.mock.calls[0][1].body).compile_backend).toBe('github_actions');
  });
  it.each([
    ['three-byte base64', () => Buffer.from([1, 2, 3])],
    ['ELF header', () => Buffer.concat([Buffer.from('\x7fELF'), firmware.subarray(4)])],
    ['UF2 header', () => Buffer.concat([Buffer.from([0x55, 0x46, 0x32, 0x0a, 0x57, 0x51, 0x5d, 0x9e]), firmware.subarray(8)])],
    ['corrupt boot2 CRC', () => { const b = Buffer.from(firmware); b[3] ^= 1; return b; }],
    ['invalid stack pointer', () => { const b = Buffer.from(firmware); b.writeUInt32LE(0x10000000, 256); return b; }],
    ['reset without Thumb bit', () => { const b = Buffer.from(firmware); b.writeUInt32LE(0x100001e2, 260); return b; }],
    ['reset outside image', () => { const b = Buffer.from(firmware); b.writeUInt32LE(0x101fffff, 260); return b; }],
  ])('rejects %s firmware before loading or starting', async (_name, make) => {
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"job_id":"pico_job"}'))
      .mockResolvedValueOnce(completed(make().toString('base64')));
    const op = run(); await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toMatchObject({ ok: false, error: expect.stringContaining('supported Pico') });
    expect(f.compile).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled();
  });
  it('does not consent to Run-anyway when preflight finds errors', async () => {
    f.verify.mockResolvedValueOnce({ errors: [{ code: 'short' }], warnings: [] });
    expect(await run()).toMatchObject({ ok: false, error: expect.stringContaining('Circuit verification') });
    expect(fetcher).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled();
  });
  it('refuses ESP and Linux Pi without compiling or starting a server QEMU bridge', async () => {
    for (const kind of ['esp32', 'esp32-c3', 'raspberry-pi-4'] as const) {
      f.board.boardKind = kind;
      expect(await run()).toMatchObject({ ok: false, error: expect.stringContaining('Run') });
    }
    expect(fetcher).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled();
  });
  it('fails closed for a prebuilt provider and incompatible firmware formats', async () => {
    globals.__velxio_prebuilt_firmware__ = () => null;
    expect(await run()).toMatchObject({ ok: false, error: expect.stringContaining('prebuilt') });
    expect(fetcher).not.toHaveBeenCalled(); delete globals.__velxio_prebuilt_firmware__;
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"job_id":"id"}'))
      .mockResolvedValueOnce(new Response('{"job_id":"id","state":"done","result":{"success":true,"binary_type":"uf2","binary_content":"AQID"}}'));
    const op = run(); await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toMatchObject({ ok: false }); expect(f.start).not.toHaveBeenCalled();
  });
  it.each(['revision', 'owner', 'compiler', 'files', 'busy'] as const)('refuses a %s change during compilation', async change => {
    let current = true;
    const op = run(undefined, () => current); await vi.advanceTimersByTimeAsync(10);
    if (change === 'revision') current = false;
    if (change === 'owner') f.token = 'other';
    if (change === 'compiler') globals.__velxio_compile_backend__ = 'github_actions';
    if (change === 'files') f.files[0].content = 'changed';
    if (change === 'busy') f.running = true;
    await vi.advanceTimersByTimeAsync(1000); expect(await op).toMatchObject({ ok: false }); expect(f.start).not.toHaveBeenCalled();
  });
  it('cancels a stuck compiler without retrying or starting', async () => {
    fetcher.mockReset().mockImplementation(() => new Promise(() => {}));
    const ctrl = new AbortController(); const op = run(ctrl.signal); await vi.advanceTimersByTimeAsync(10); ctrl.abort();
    expect(await op).toMatchObject({ ok: false }); expect(fetcher).toHaveBeenCalledOnce(); expect(f.start).not.toHaveBeenCalled();
  });

  it('cancels a known job once on abort with independent authenticated fetch', async () => {
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"job_id":"pico_job"}'))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(new Response('{}'));
    const ctrl = new AbortController(); const op = run(ctrl.signal);
    await vi.advanceTimersByTimeAsync(800); ctrl.abort();
    expect(await op).toMatchObject({ ok: false, error: expect.stringContaining('remote build may have started') });
    expect(fetcher).toHaveBeenCalledTimes(3);
    const [url, options] = fetcher.mock.calls[2];
    expect(url).toBe('/api/compile/intermediary/pico_job/cancel');
    expect(options).toMatchObject({ method: 'POST', credentials: 'omit', headers: { Authorization: 'Bearer owner' } });
    expect(options.signal).not.toBe(ctrl.signal); expect(options.signal.aborted).toBe(false);
    expect(fetcher.mock.calls[0][1].headers.Authorization).toBe('Bearer owner');
  });
  it('cancels a stale job and bounds an unresponsive cancellation', async () => {
    let current = true;
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"job_id":"pico_job"}'))
      .mockImplementation(() => new Promise(() => {}));
    const op = run(undefined, () => current); await vi.advanceTimersByTimeAsync(100);
    current = false; await vi.advanceTimersByTimeAsync(250);
    expect(await op).toMatchObject({ ok: false });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const cancelSignal = fetcher.mock.calls[1][1].signal;
    expect(cancelSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2000); expect(cancelSignal.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('does not cancel under a different owner', async () => {
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"job_id":"pico_job"}'));
    const op = run(); await vi.advanceTimersByTimeAsync(100); f.token = 'other';
    await vi.advanceTimersByTimeAsync(300);
    expect(await op).toMatchObject({ ok: false, error: expect.stringContaining('remote build') });
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('captures the start job before a stale fence and cancels it', async () => {
    let current = true;
    fetcher.mockReset().mockResolvedValueOnce({ ok: true, json: async () => { current = false; return { job_id: 'pico_job' }; } })
      .mockResolvedValueOnce(new Response('{}'));
    const op = run(undefined, () => current); await vi.advanceTimersByTimeAsync(10);
    expect(await op).toMatchObject({ ok: false });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/compile/intermediary/start', '/api/compile/intermediary/pico_job/cancel']);
  });
  it('reports an uncertain lost start without dispatching again', async () => {
    fetcher.mockReset().mockRejectedValueOnce(new Error('private backend details'));
    const result = await run();
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('remote build may have started') });
    expect(JSON.stringify(result)).not.toContain('private backend details');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('does not cancel a completed build even if it becomes stale at the status fence', async () => {
    let current = true;
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"job_id":"pico_job"}'))
      .mockResolvedValueOnce({ ok: true, json: async () => { current = false; return { job_id: 'pico_job', state: 'done' }; } });
    const op = run(undefined, () => current); await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toMatchObject({ ok: false }); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('fails closed when the dedicated endpoint is unavailable; never tries the general start', async () => {
    fetcher.mockReset().mockResolvedValueOnce(new Response('', { status: 404 }));
    expect(await run()).toMatchObject({ ok: false });
    expect(fetcher).toHaveBeenCalledOnce(); expect(f.start).not.toHaveBeenCalled();
  });
  it.each([undefined, 'other_job'])('rejects a status for the wrong or missing job (%s)', async job_id => {
    fetcher.mockReset().mockResolvedValueOnce(new Response(JSON.stringify({ job_id: 'wanted' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ job_id, state: 'done', result: { success: true, binary_type: 'bin', binary_content: 'AQID' } })));
    const op = run(); await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toMatchObject({ ok: false }); expect(f.compile).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled();
  });
  it('allows a long Pico build while respecting the absolute monotonic deadline', async () => {
    let finish!: (response: Response) => void;
    fetcher.mockReset().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(completed(firmwareB64, 'long'));
    const op = run(undefined, () => true, performance.now() + 25 * 60_000);
    await vi.advanceTimersByTimeAsync(40_000); expect(f.start).not.toHaveBeenCalled();
    finish(new Response('{"job_id":"long"}')); await vi.advanceTimersByTimeAsync(2000);
    expect(await op).toMatchObject({ ok: true }); expect(f.start).toHaveBeenCalledOnce();
  });
  it('aborts a stuck build at the reserved budget and never starts after a late reply', async () => {
    let finish!: (response: Response) => void;
    fetcher.mockReset().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const op = run(undefined, () => true, performance.now() + 8_000);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(await op).toMatchObject({ ok: false });
    finish(new Response('{"job_id":"late"}')); await vi.advanceTimersByTimeAsync(3000);
    expect(fetcher).toHaveBeenCalledOnce(); expect(f.compile).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled();
  });
  it('caps Pico build waiting at twenty minutes even with a longer lease', async () => {
    fetcher.mockReset().mockImplementation(() => new Promise(() => {}));
    const op = run(undefined, () => true, performance.now() + 30 * 60_000);
    await vi.advanceTimersByTimeAsync(20 * 60_000 + 1);
    expect(await op).toMatchObject({ ok: false, error: expect.stringContaining('timed out') });
    expect(f.start).not.toHaveBeenCalled();
  });
  it('interrupts a hanging request promptly when the revision changes', async () => {
    let current = true;
    fetcher.mockReset().mockImplementation(() => new Promise(() => {}));
    const op = run(undefined, () => current, performance.now() + 20 * 60_000);
    await vi.advanceTimersByTimeAsync(10); current = false; await vi.advanceTimersByTimeAsync(300);
    expect(await op).toMatchObject({ ok: false }); expect(f.start).not.toHaveBeenCalled();
  });
  it('does not stop a user replacement run', async () => {
    const op = run(); await vi.advanceTimersByTimeAsync(900);
    const notify = f.subscribe.mock.calls[0][0];
    notify({ boards: [{ ...f.board, running: false }] }, { boards: [{ ...f.board, running: true }] });
    f.runtime.running = true;
    expect(await op).toMatchObject({ ok: false }); expect(f.stop).not.toHaveBeenCalled();
  });

  it('bounds byte output without replay or splitting a UTF-8 character', async () => {
    const op = run(); await vi.advanceTimersByTimeAsync(900);
    f.runtime.onSerialData?.('a'.repeat(7999) + '\xc3\xa9' + 'tail');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toMatchObject({ ok: true, serial: 'a'.repeat(7999), serial_truncated: true });
  });
  it.each([
    ['invalid bytes below the input cap', '\xff'.repeat(3000), 2666],
    ['invalid bytes at the input cap', '\xff'.repeat(8000), 2666],
    ['mixed invalid and multibyte characters', 'a'.repeat(7995) + '\xff' + '\xc3\xa9' + 'z', 7995],
  ])('caps re-encoded serial for %s', async (_name, input, prefixLength) => {
    const op = run(); await vi.advanceTimersByTimeAsync(900);
    f.runtime.onSerialData?.(input, 0);
    await vi.advanceTimersByTimeAsync(1000);
    const result = await op;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.serial_truncated).toBe(true);
    expect(new TextEncoder().encode(result.serial).length).toBeLessThanOrEqual(8000);
    expect(result.serial).toHaveLength(prefixLength + (_name.startsWith('mixed') ? 2 : 0));
    if (_name.startsWith('mixed')) expect(result.serial).toBe('a'.repeat(7995) + '�é');
    else expect(result.serial).toBe('�'.repeat(2666));
  });
  it('decodes invalid UTF-8 when its replacement still fits', async () => {
    const op = run(); await vi.advanceTimersByTimeAsync(900);
    f.runtime.onSerialData?.('ok\xff', 0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toMatchObject({ ok: true, serial: 'ok�', serial_truncated: false });
  });
  it('preserves a successful AVR compile and serial observation', async () => {
    f.board.boardKind = 'arduino-uno'; f.runtime = new f.Avr();
    fetcher.mockReset().mockResolvedValueOnce(new Response('{"job_id":"avr_job"}'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ state: 'done', result: { success: true,
        hex_content: ':0100000001FE\n:00000001FF' } })));
    const op = run(); await vi.advanceTimersByTimeAsync(900);
    f.runtime.onSerialData?.('AVR é');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await op).toMatchObject({ ok: true, serial: 'AVR é', serial_truncated: false });
    expect(fetcher.mock.calls[0][0]).toMatch(/\/compile\/start$/);
    expect(f.start).toHaveBeenCalledOnce(); expect(f.stop).toHaveBeenCalledOnce();
  });
  it('keeps AVR on its original short build timeout and endpoint despite a long sixth argument', async () => {
    f.board.boardKind = 'arduino-uno'; f.runtime = new f.Avr();
    fetcher.mockReset().mockImplementation(() => new Promise(() => {}));
    const op = run(undefined, () => true, performance.now() + 30 * 60_000);
    await vi.advanceTimersByTimeAsync(35_001);
    expect(await op).toMatchObject({ ok: false, error: expect.stringContaining('timed out') });
    expect(fetcher.mock.calls[0][0]).toMatch(/\/compile\/start$/); expect(f.start).not.toHaveBeenCalled();
  });
  it('accepts an actual RP2040Simulator instance and routes the compiled BIN to it', async () => {
    const { RP2040Simulator: ActualPico } = await vi.importActual<typeof import('../simulation/RP2040Simulator')>('../simulation/RP2040Simulator');
    const { PinManager } = await vi.importActual<typeof import('../simulation/PinManager')>('../simulation/PinManager');
    vi.resetModules();
    vi.doMock('../simulation/RP2040Simulator', () => ({ RP2040Simulator: ActualPico }));
    try {
      const real = new ActualPico(new PinManager());
      let running = false; let cycles = 0;
      vi.spyOn(real, 'isRunning').mockImplementation(() => running);
      vi.spyOn(real, 'getCurrentCycles').mockImplementation(() => cycles);
      const load = vi.spyOn(real, 'loadBinary').mockImplementation(() => {});
      vi.spyOn(real, 'stop').mockImplementation(() => { running = false; });
      f.runtime = real as unknown as typeof f.runtime;
      f.compile.mockImplementation((_id: string, program: string) => { real.loadBinary(program); f.board.compiledProgram = program; });
      f.start.mockImplementation(() => { f.board.running = true; running = true; setTimeout(() => cycles++, 10); });
      const { runAssistantBrowserSimulation: actualRunner } = await import('../lib/assistantBrowserSimulation');
      const op = actualRunner(1, 'owner', saved(), () => true, new AbortController().signal, performance.now() + 10_000);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await op).toMatchObject({ ok: true });
      expect(load).toHaveBeenCalledExactlyOnceWith(firmwareB64); expect(f.stop).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock('../simulation/RP2040Simulator'); vi.resetModules();
    }
  });

});
