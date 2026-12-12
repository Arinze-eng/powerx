/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assistantBrowserComplete, BrowserCompletionUncertainError } from '../lib/aiApi';

const reply = { message: { role: 'assistant', content: 'real result', tool_calls: [{ id: 'call', type: 'function', function: { name: 'x', arguments: '{}' } }] }, finish_reason: 'tool_calls', mode: 'act' };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); };

beforeEach(() => { vi.useFakeTimers(); localStorage.setItem('powerx.auth.token', 'owner'); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); });

describe('browser model completions', () => {
  it('retries the exact start, polls the same id after a lost status, and returns the real reply', async () => {
    let id = '';
    const fetcher = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        id = JSON.parse(init.body as string).request_id;
        if (fetcher.mock.calls.length === 1) throw new TypeError('offline');
        return response({ request_id: id, status: 'pending' });
      }
      if (fetcher.mock.calls.length === 3) throw new TypeError('offline');
      return response({ request_id: id, status: 'done', reply });
    });
    vi.stubGlobal('fetch', fetcher);
    const messages = [{ role: 'user' as const, content: 'original' }];
    const result = assistantBrowserComplete('act', messages, { board: 'uno' });
    messages[0].content = 'changed';
    await tick(500); await tick(1000); await tick(500);
    expect(await result).toEqual(reply);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[0][1].body).toBe(fetcher.mock.calls[1][1].body);
    expect(JSON.parse(fetcher.mock.calls[0][1].body).messages[0].content).toBe('original');
    expect(fetcher.mock.calls[2][0]).toBe(`/api/assistant/browser-completions/${id}`);
    expect(fetcher.mock.calls[3][0]).toBe(fetcher.mock.calls[2][0]);
    expect(fetcher.mock.calls[3][1].headers.Authorization).toBe('Bearer owner');
  });

  it('does not retry ordinary HTTP errors', async () => {
    const fetcher = vi.fn().mockResolvedValue(response({ detail: 'forbidden' }, 403));
    vi.stubGlobal('fetch', fetcher);
    await expect(assistantBrowserComplete('suggest', [], {})).rejects.toMatchObject({ status: 403 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('aborts a hanging request and does not retry after Stop', async () => {
    const fetcher = vi.fn().mockReturnValue(new Promise(() => {}));
    vi.stubGlobal('fetch', fetcher);
    const ctrl = new AbortController();
    const result = assistantBrowserComplete('suggest', [], {}, ctrl.signal);
    const assertion = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    ctrl.abort(); await assertion; await tick(30_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not send a retry under a changed account', async () => {
    const fetcher = vi.fn().mockRejectedValue(new TypeError('offline'));
    vi.stubGlobal('fetch', fetcher);
    const result = assistantBrowserComplete('suggest', [], {});
    const assertion = expect(result).rejects.toThrow('Account changed');
    await tick(0); localStorage.setItem('powerx.auth.token', 'other'); await tick(500);
    await assertion;
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('bounds elapsed time and warns instead of starting a new request', async () => {
    const fetcher = vi.fn().mockRejectedValue(new TypeError('offline'));
    vi.stubGlobal('fetch', fetcher);
    const result = assistantBrowserComplete('suggest', [], {});
    const assertion = expect(result).rejects.toBeInstanceOf(BrowserCompletionUncertainError);
    await tick(31 * 60_000); await assertion;
    expect(new Set(fetcher.mock.calls.filter(([, init]) => init.method === 'POST').map(([, init]) => JSON.parse(init.body).request_id)).size).toBe(1);
    expect(fetcher.mock.calls.at(-1)?.[1].method).toBe('GET');
  });

  it('returns the server error without retry and treats malformed results as uncertain', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url, init) => response({ request_id: JSON.parse(init.body).request_id, status: 'error', detail: 'provider failed' })));
    await expect(assistantBrowserComplete('suggest', [], {})).rejects.toThrow('provider failed');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ status: 'done' })));
    await expect(assistantBrowserComplete('suggest', [], {})).rejects.toBeInstanceOf(BrowserCompletionUncertainError);
  });
  it('retries transient server failures with the original request', async () => {
    const fetcher = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      if (fetcher.mock.calls.length === 1) return response({ detail: 'busy' }, 503);
      return response({ request_id: JSON.parse(init.body as string).request_id, status: 'done', reply });
    });
    vi.stubGlobal('fetch', fetcher);
    const result = assistantBrowserComplete('act', [], {});
    await tick(500);
    expect(await result).toEqual(reply);
    expect(fetcher.mock.calls[0][1].body).toBe(fetcher.mock.calls[1][1].body);
  });

  it('accepts an actual completed result even if the tab resumes after the elapsed limit', async () => {
    let finish!: (value: Response) => void;
    let id = '';
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      id = JSON.parse(init.body as string).request_id;
      return new Promise<Response>((resolve) => { finish = resolve; });
    }));
    const result = assistantBrowserComplete('act', [], {});
    vi.setSystemTime(Date.now() + 360_000);
    finish(response({ request_id: id, status: 'done', reply }));
    expect(await result).toEqual(reply);
  });

  it('makes one final status check after a suspended tab resumes past the deadline', async () => {
    let id = '';
    const fetcher = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') { id = JSON.parse(init.body as string).request_id; return response({ request_id: id, status: 'pending' }); }
      return response({ request_id: id, status: 'done', reply });
    });
    vi.stubGlobal('fetch', fetcher);
    const result = assistantBrowserComplete('act', [], {});
    await tick(0);
    vi.setSystemTime(Date.now() + 32 * 60_000);
    await tick(1000);
    expect(await result).toEqual(reply);
    expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET']);
  });

  it('does not fall back on initial or later 404', async () => {
    const fetcher = vi.fn().mockResolvedValue(response({ detail: 'Not Found' }, 404));
    vi.stubGlobal('fetch', fetcher);
    await expect(assistantBrowserComplete('act', [], {})).rejects.toBeInstanceOf(BrowserCompletionUncertainError);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toContain('/browser-completions');
  });

  it.each([
    { content: 4 }, { reasoning: {} }, { tool_calls: {} },
    { tool_calls: [{ id: 'x', type: 'function', function: { name: 'x', arguments: {} } }] },
    { tool_calls: [null] },
  ])('rejects malformed reply fields without executing them: %o', async (patch) => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url, init) => response({ request_id: JSON.parse(init.body).request_id, status: 'done', reply: { ...reply, message: { ...reply.message, ...patch } } })));
    await expect(assistantBrowserComplete('act', [], {})).rejects.toBeInstanceOf(BrowserCompletionUncertainError);
  });

  it('reports the whitelisted no-credit failure without an uncertainty warning', async () => {
    const detail = 'No credits remaining. Your free daily credits reset at midnight UTC, or buy a credit pack.';
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url, init) => response({ request_id: JSON.parse(init.body).request_id, status: 'error', detail })));
    const error = await assistantBrowserComplete('act', [], {}).catch((e) => e);
    expect(error.message).toBe(detail);
    expect(error).not.toBeInstanceOf(BrowserCompletionUncertainError);
  });

  it('continues beyond the backend 20-minute model timeout', async () => {
    let id = '';
    const fetcher = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') id = JSON.parse(init.body as string).request_id;
      return response({ request_id: id, status: Date.now() - started >= 20 * 60_000 ? 'done' : 'pending', reply });
    });
    const started = Date.now();
    vi.stubGlobal('fetch', fetcher);
    const result = assistantBrowserComplete('act', [], {});
    await tick(20 * 60_000);
    expect(await result).toEqual(reply);
    expect(fetcher.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
  });

  it('does a final status check even if an in-flight start fails after suspension', async () => {
    let reject!: (e: Error) => void;
    const fetcher = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      if (init.method === 'POST') return new Promise((_resolve, rejecter) => { reject = rejecter; });
      return Promise.resolve(response({ detail: 'Not found' }, 404));
    });
    vi.stubGlobal('fetch', fetcher);
    const result = assistantBrowserComplete('act', [], {});
    const assertion = expect(result).rejects.toBeInstanceOf(BrowserCompletionUncertainError);
    vi.setSystemTime(Date.now() + 32 * 60_000);
    reject(new TypeError('offline'));
    await assertion;
    expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET']);
  });

});
