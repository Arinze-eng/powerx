import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserEsp32Compiler } from '../index';
import type { BrowserCompileRequest, CompilerWorker, VerifiedProfile } from '../index';

// Transport double, NOT a compiler. No produced byte is claimed to be firmware.
class FakeWorker {
  sent: unknown[] = [];
  terminated = false;
  listeners = new Map<string, Array<(event: never) => void>>();
  postMessage(message: unknown) {
    this.sent.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  addEventListener(type: string, listener: (event: never) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, data?: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn({ data } as never);
  }
}
const fixture: VerifiedProfile = {
  id: 'test-only-driver-1',
  board: 'test:esp32:exact-board:variant=one',
  output: 'elf',
  file: { name: 'fixture.cpp', content: 'fixture, not source code' },
};
const request = (): BrowserCompileRequest => ({
  board: fixture.board,
  output: fixture.output,
  file: { ...fixture.file },
});
const ready = (worker: FakeWorker, patch: Record<string, unknown> = {}) =>
  worker.emit('message', {
    type: 'ready',
    protocol: 1,
    profileId: fixture.id,
    board: fixture.board,
    output: fixture.output,
    ...patch,
  });
const make = (worker: FakeWorker) =>
  new BrowserEsp32Compiler({
    enabled: true,
    verifiedProfiles: [fixture],
    createWorker: () => worker as unknown as CompilerWorker,
  });
afterEach(() => vi.useRealTimers());

describe('browser ESP32 compiler transport (no actual compiler)', () => {
  it('defaults to disabled and cannot silently fall back', async () => {
    const client = new BrowserEsp32Compiler();
    expect(client.availability().status).toBe('disabled');
    await expect(client.compile(request())).rejects.toMatchObject({ code: 'disabled' });
    const opted = new BrowserEsp32Compiler({ enabled: true });
    expect(opted.availability().status).toBe('unavailable');
    await expect(opted.compile(request())).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('requires a worker and a locally verified profile, not either alone', async () => {
    const factory = vi.fn(() => new FakeWorker() as unknown as CompilerWorker);
    for (const config of [
      { enabled: true, createWorker: factory },
      { enabled: true, verifiedProfiles: [fixture] },
    ]) {
      const client = new BrowserEsp32Compiler(config);
      expect(client.availability().status).toBe('unavailable');
      await expect(client.compile(request())).rejects.toMatchObject({ code: 'unavailable' });
    }
    expect(factory).not.toHaveBeenCalled();
  });
  it('fails closed for other boards, code, files, outputs and unknown request options', async () => {
    const worker = new FakeWorker();
    const client = make(worker);
    for (const bad of [
      { ...request(), board: 'test:esp32:other-board' },
      { ...request(), file: { ...request().file, content: 'changed' } },
      { ...request(), file: { ...request().file, name: 'other.cpp' } },
      { ...request(), output: 'bin' },
      { ...request(), libraries: ['WiFi'] },
      { ...request(), file: { ...request().file, extra: true } },
    ]) {
      await expect(client.compile(bad as BrowserCompileRequest)).rejects.toMatchObject({
        code: 'unsupported',
      });
    }
    expect(worker.sent).toEqual([]);
  });
  it('handshakes, emits diagnostics, and returns only a matching non-empty artifact', async () => {
    const worker = new FakeWorker();
    const client = make(worker);
    expect(client.availability().status).toBe('configured-unverified');
    const diagnostics = vi.fn();
    const result = client.compile(request(), { onDiagnostic: diagnostics });
    expect(worker.sent).toEqual([
      {
        type: 'hello',
        protocol: 1,
        profileId: fixture.id,
        board: fixture.board,
        output: fixture.output,
      },
    ]);
    ready(worker);
    expect(worker.sent[1]).toEqual({
      type: 'compile',
      protocol: 1,
      profileId: fixture.id,
      board: fixture.board,
      output: fixture.output,
      file: fixture.file,
    });
    worker.emit('message', { type: 'diagnostic', severity: 'warning', message: 'example warning' });
    const artifact = new Uint8Array([1, 2]).buffer;
    worker.emit('message', {
      type: 'result',
      success: true,
      output: fixture.output,
      artifact,
      stdout: 'out',
      stderr: 'err',
    });
    expect(await result).toEqual({
      success: true,
      output: 'elf',
      artifact,
      stdout: 'out',
      stderr: 'err',
    });
    expect(diagnostics).toHaveBeenCalledWith({ severity: 'warning', message: 'example warning' });
    expect(worker.terminated).toBe(true);
  });
  it('reports compile failures separately from transport errors', async () => {
    const worker = new FakeWorker();
    const result = make(worker).compile(request());
    ready(worker);
    worker.emit('message', {
      type: 'result',
      success: false,
      error: 'bad syntax',
      stdout: '',
      stderr: 'details',
    });
    expect(await result).toEqual({
      success: false,
      error: 'bad syntax',
      stdout: '',
      stderr: 'details',
    });
    expect(worker.terminated).toBe(true);
  });
  it.each([{ board: 'other' }, { profileId: 'other' }, { protocol: 2 }, { output: 'bin' }])(
    'rejects a mismatched handshake %o',
    async (patch) => {
      const worker = new FakeWorker();
      const result = make(worker).compile(request());
      ready(worker, patch);
      await expect(result).rejects.toMatchObject({ code: 'protocol_error' });
      expect(worker.terminated).toBe(true);
      expect(worker.sent).toHaveLength(1);
    },
  );
  it.each([
    {
      type: 'result',
      success: true,
      output: 'elf',
      artifact: new ArrayBuffer(0),
      stdout: '',
      stderr: '',
    },
    {
      type: 'result',
      success: true,
      output: 'bin',
      artifact: new ArrayBuffer(1),
      stdout: '',
      stderr: '',
    },
    { type: 'result', success: true, output: 'elf', artifact: 'fake', stdout: '', stderr: '' },
    { type: 'diagnostic', severity: 'bogus', message: 'x' },
    { type: 'result', success: false, error: '', stdout: '', stderr: '' },
  ])('rejects malformed output or diagnostics', async (message) => {
    const worker = new FakeWorker();
    const result = make(worker).compile(request());
    ready(worker);
    worker.emit('message', message);
    await expect(result).rejects.toMatchObject({ code: 'protocol_error' });
    expect(worker.terminated).toBe(true);
  });
  it('cancels and terminates; pre-aborted requests do not spawn', async () => {
    const worker = new FakeWorker();
    const controller = new AbortController();
    const client = make(worker);
    const result = client.compile(request(), { signal: controller.signal });
    controller.abort();
    await expect(result).rejects.toMatchObject({ code: 'cancelled' });
    expect(worker.terminated).toBe(true);
    const secondWorker = new FakeWorker();
    await expect(
      make(secondWorker).compile(request(), { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(secondWorker.sent).toEqual([]);
  });
  it('times out from worker startup and terminates', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const result = make(worker).compile(request(), { timeoutMs: 25 });
    const assertion = expect(result).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(25);
    await assertion;
    expect(worker.terminated).toBe(true);
  });
  it.each([
    ['error', 'worker_error'],
    ['messageerror', 'protocol_error'],
  ])('rejects worker %s events', async (event, code) => {
    const worker = new FakeWorker();
    const result = make(worker).compile(request());
    worker.emit(event);
    await expect(result).rejects.toMatchObject({ code });
    expect(worker.terminated).toBe(true);
  });
  it('snapshots profiles before caller mutation', async () => {
    const mutable = { ...fixture, file: { ...fixture.file } };
    const worker = new FakeWorker();
    const client = new BrowserEsp32Compiler({
      enabled: true,
      createWorker: () => worker as unknown as CompilerWorker,
      verifiedProfiles: [mutable],
    });
    mutable.file.content = 'modified';
    const result = client.compile(request());
    ready(worker);
    expect((worker.sent[1] as { file: { content: string } }).file.content).toBe(
      fixture.file.content,
    );
    worker.emit('message', {
      type: 'result',
      success: false,
      error: 'fixture',
      stdout: '',
      stderr: '',
    });
    await result;
  });
  it('snapshots arbitrary experimental source rather than a fixture', async () => {
    const worker = new FakeWorker();
    const profile = {
      id: 'test-experimental',
      board: fixture.board,
      output: 'elf' as const,
      mode: 'experimental-single-ino' as const,
    };
    const client = new BrowserEsp32Compiler({
      enabled: true,
      createWorker: () => worker as unknown as CompilerWorker,
      experimentalSketchProfile: profile,
    });
    const source = 'int n = 42; void setup(){} void loop(){n++;}';
    const req = {
      board: profile.board,
      output: 'elf' as const,
      file: { name: 'sketch.ino', content: source },
    };
    const result = client.compile(req);
    req.file.content = 'changed';
    ready(worker, { profileId: profile.id });
    expect((worker.sent[1] as { file: { content: string } }).file.content).toBe(source);
    worker.emit('message', {
      type: 'result',
      success: false,
      error: 'test',
      stdout: '',
      stderr: '',
    });
    await result;
  });
  it('rejects overlap between experimental and fixture profiles', () => {
    expect(
      () =>
        new BrowserEsp32Compiler({
          verifiedProfiles: [fixture],
          experimentalSketchProfile: {
            id: 'other',
            board: fixture.board,
            output: 'elf',
            mode: 'experimental-single-ino',
          },
        }),
    ).toThrow();
  });
  it('rejects ambiguous profiles even when their IDs differ', () => {
    expect(
      () =>
        new BrowserEsp32Compiler({
          verifiedProfiles: [fixture, { ...fixture, id: 'different-toolchain' }],
        }),
    ).toThrow('profiles must not match the same request');
  });
  it('does not restart the deadline after the handshake', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const result = make(worker).compile(request(), { timeoutMs: 25 });
    const assertion = expect(result).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(20);
    ready(worker);
    await vi.advanceTimersByTimeAsync(5);
    await assertion;
    expect(worker.terminated).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('cleans up and ignores messages after cancellation', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const controller = new AbortController();
    const callback = vi.fn();
    const result = make(worker).compile(request(), {
      signal: controller.signal,
      onDiagnostic: callback,
    });
    ready(worker);
    controller.abort();
    worker.emit('message', { type: 'diagnostic', severity: 'info', message: 'late' });
    await expect(result).rejects.toMatchObject({ code: 'cancelled' });
    expect(callback).not.toHaveBeenCalled();
    expect(worker.terminated).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('handles abort during worker creation without posting or retaining a timer', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const controller = new AbortController();
    const client = new BrowserEsp32Compiler({
      enabled: true,
      verifiedProfiles: [fixture],
      createWorker: () => {
        controller.abort();
        return worker as unknown as CompilerWorker;
      },
    });
    await expect(client.compile(request(), { signal: controller.signal })).rejects.toMatchObject({
      code: 'cancelled',
    });
    expect(worker.terminated).toBe(true);
    expect(worker.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('stops initialization if a worker synchronously reports an error', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const add = worker.addEventListener.bind(worker);
    worker.addEventListener = (type, listener) => {
      add(type, listener);
      if (type === 'error') worker.emit('error');
    };
    await expect(make(worker).compile(request())).rejects.toMatchObject({ code: 'worker_error' });
    expect(worker.terminated).toBe(true);
    expect(worker.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('reports worker creation and postMessage failures without fallback', async () => {
    const noWorker = new BrowserEsp32Compiler({
      enabled: true,
      verifiedProfiles: [fixture],
      createWorker: () => {
        throw new Error('not installed');
      },
    });
    await expect(noWorker.compile(request())).rejects.toMatchObject({ code: 'unavailable' });
    const worker = new FakeWorker();
    worker.postMessage = () => {
      throw new Error('failed');
    };
    await expect(make(worker).compile(request())).rejects.toMatchObject({ code: 'worker_error' });
    expect(worker.terminated).toBe(true);
  });
  it('ignores late messages and isolates diagnostic callback failures', async () => {
    const worker = new FakeWorker();
    const callback = vi.fn(() => {
      throw new Error('UI failed');
    });
    const result = make(worker).compile(request(), { onDiagnostic: callback });
    ready(worker);
    worker.emit('message', { type: 'diagnostic', severity: 'info', message: 'hello' });
    worker.emit('message', {
      type: 'result',
      success: false,
      error: 'fixture',
      stdout: '',
      stderr: '',
    });
    worker.emit('message', { type: 'diagnostic', severity: 'info', message: 'late' });
    await expect(result).resolves.toMatchObject({ success: false });
    expect(callback).toHaveBeenCalledTimes(1);
  });
  it('refuses invalid profiles and invalid timeouts', async () => {
    expect(() => new BrowserEsp32Compiler({ verifiedProfiles: [fixture, fixture] })).toThrow();
    const worker = new FakeWorker();
    await expect(make(worker).compile(request(), { timeoutMs: NaN })).rejects.toThrow();
    expect(worker.sent).toEqual([]);
  });
});
