/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), isAxiosError: vi.fn(() => false) }));
vi.mock('axios', () => ({ default: http }));
import { compileAuthHeaders } from '../lib/compileAuth';
import { setToken } from '../lib/authApi';
import { compileCode } from '../services/compilation';
import { downloadExperimentalBundle, fetchBundleTicket } from '../services/browserEsp32/bundleDownload';
import { ARCHIVE_BYTES, ARCHIVE_SHA256 } from '../services/browserEsp32/archiveImporter';

const ticket = { url: 'https://storage.example/archive?signature=abc', sha256: ARCHIVE_SHA256, sizeBytes: ARCHIVE_BYTES, expiresInSeconds: 60 };
beforeEach(() => { vi.clearAllMocks(); setToken('signed-in-token'); delete window.__VELXIO_API_BASE__; });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); setToken(null); delete window.__VELXIO_API_BASE__; });

describe('compile bearer identity', () => {
  it('allows only the exact same-origin API endpoints and rejects hostile URLs', () => {
    expect(compileAuthHeaders('/api/compile/start')).toEqual({ Authorization: 'Bearer signed-in-token' });
    expect(compileAuthHeaders(`${location.origin}/api/compile/status/job-123`)).toEqual({ Authorization: 'Bearer signed-in-token' });
    for (const url of ['https://evil.example/api/compile/start', '//evil.example/api/compile/start', '/api/other', '/api/compile/status/../start?x=1', '/api/compile/start?redirect=https://evil.example', '/api/compile/status/a/b', 'not a valid url']) {
      expect(compileAuthHeaders(url)).toEqual({});
    }
    setToken(null);
    expect(compileAuthHeaders('/api/compile/start')).toEqual({});
  });

  it('sends identity on start and polling, and preserves anonymous requests', async () => {
    vi.useFakeTimers();
    http.post.mockResolvedValue({ data: { job_id: 'job-123' } });
    http.get.mockResolvedValue({ data: { state: 'done', result: { success: true, stdout: '', stderr: '' }, stdout: '' } });
    const run = compileCode([{ name: 'main.ino', content: '' }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await run).success).toBe(true);
    expect(http.post.mock.calls[0][2].headers).toEqual({ Authorization: 'Bearer signed-in-token' });
    expect(http.get.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer signed-in-token' });
    setToken(null);
    const anonymous = compileCode([{ name: 'main.ino', content: '' }]);
    await vi.advanceTimersByTimeAsync(1000);
    await anonymous;
    expect(http.post.mock.calls[1][2].headers).toEqual({});
    expect(http.get.mock.calls[1][1].headers).toEqual({});
  });

  it('authenticates only the ticket and never the presigned download', async () => {
    http.get.mockResolvedValue({ data: ticket });
    expect(await fetchBundleTicket()).toEqual(ticket);
    expect(http.get.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer signed-in-token' });
    Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: vi.fn() } });
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 403 });
    vi.stubGlobal('fetch', fetchMock);
    await expect(downloadExperimentalBundle(ticket, true)).rejects.toThrow('HTTP 403');
    expect(fetchMock).toHaveBeenCalledWith(ticket.url, { credentials: 'omit', redirect: 'error', cache: 'no-store' });
  });

  it('does not send tokens to an externally configured backend', async () => {
    window.__VELXIO_API_BASE__ = 'https://evil.example/api';
    http.get.mockResolvedValue({ data: ticket });
    await fetchBundleTicket();
    expect(http.get.mock.calls[0][1].headers).toEqual({});
    vi.useFakeTimers();
    http.post.mockResolvedValue({ data: { job_id: 'job-123' } });
    http.get.mockResolvedValue({ data: { state: 'done', result: { success: true, stdout: '', stderr: '' } } });
    const run = compileCode([{ name: 'main.ino', content: '' }]);
    await vi.advanceTimersByTimeAsync(1000);
    await run;
    expect(http.post.mock.calls[0][2].headers).toEqual({});
    expect(http.get.mock.calls[1][1].headers).toEqual({});
  });
});
