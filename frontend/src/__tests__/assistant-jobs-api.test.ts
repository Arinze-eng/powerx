/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assistantJobsApi, assistantBrowserStepKind, isTerminalAssistantJob, validAssistantJobWorkspace, validBrowserStep } from '../lib/assistantJobsApi';
import { ApiError } from '../lib/aiApi';
import { snapshotToWorkspacePayload } from '../utils/simulationSnapshot';

const request_id = '123e4567-e89b-42d3-a456-426614174000';
const workspace = {
  name: '', is_public: true, board_type: 'arduino-uno', files: [], file_groups: [],
  components_json: '[]', wires_json: '[]', boards_json: '[]', active_board_id: null,
};

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('assistant job API', () => {
  it('sends the full snapshot and bearer token to the owner-scoped endpoint', async () => {
    localStorage.setItem('powerx.auth.token', 'account-token');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ job_id: 'abc', status: 'queued' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const input = { request_id, mode: 'act' as const, design_locked: true, messages: [{ role: 'user' as const, content: 'Build it' }], context: { board: 'uno' }, workspace };
    expect(await assistantJobsApi.start(input, 'account-token')).toEqual({ job_id: 'abc', status: 'queued' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/assistant/jobs');
    expect(init.headers.Authorization).toBe('Bearer account-token');
    expect(JSON.parse(init.body)).toEqual(input);
  });

  it('reads latest, URL-encodes ids, and does not turn HTTP errors into success', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ job: null }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Not yours' }), { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await assistantJobsApi.latest()).toEqual({ job: null });
    await expect(assistantJobsApi.cancel('a/b')).rejects.toMatchObject({ status: 403, message: 'Not yours' } satisfies Partial<ApiError>);
    expect(fetchMock.mock.calls[1][0]).toBe('/api/assistant/jobs/a%2Fb/cancel');
  });

  it('polls lightweight status and accepts the saved workspace once terminal', async () => {
    const running = { job_id: 'a/b', status: 'running', workspace: null, messages: [],
      events: [{ type: 'tool_started', name: 'compile' }], error: null };
    const finished = { ...running, status: 'completed', workspace };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ job: running })))
      .mockResolvedValueOnce(new Response(JSON.stringify(running)))
      .mockResolvedValueOnce(new Response(JSON.stringify(finished)));
    vi.stubGlobal('fetch', fetchMock);
    expect(await assistantJobsApi.latest()).toEqual({ job: running });
    expect(await assistantJobsApi.get('a/b')).toEqual(running);
    expect(await assistantJobsApi.get('a/b')).toEqual(finished);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/assistant/jobs/latest?progress_only=true',
      '/api/assistant/jobs/a%2Fb?progress_only=true',
      '/api/assistant/jobs/a%2Fb?progress_only=true',
    ]);
  });

  it('rejects malformed success responses instead of treating them as no job', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('{}', { status: 200 })));
    await expect(assistantJobsApi.latest()).rejects.toThrow('Invalid latest job response');
    await expect(assistantJobsApi.get('job-1')).rejects.toThrow('Invalid job status response');
    await expect(assistantJobsApi.start({ request_id, mode: 'act', design_locked: false, messages: [], context: {}, workspace }, null)).rejects.toThrow('Invalid job submission response');
  });


  it('retries a lost response once with the exact same serialized body and owner', async () => {
    localStorage.setItem('powerx.auth.token', 'owner');
    const input = { request_id, mode: 'act' as const, design_locked: false, messages: [{ role: 'user' as const, content: 'original' }], context: {}, workspace };
    const fetchMock = vi.fn().mockImplementationOnce(async () => {
      input.messages[0].content = 'changed in memory';
      throw new TypeError('network lost');
    }).mockResolvedValueOnce(new Response(JSON.stringify({ job_id: 'abc', status: 'queued' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await assistantJobsApi.start(input, 'owner')).toEqual({ job_id: 'abc', status: 'queued' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].body).toBe(fetchMock.mock.calls[1][1].body);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({ request_id, messages: [{ content: 'original' }] });
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer owner');
  });

  it('retries a 5xx or malformed success once, but bounds failures at two attempts', async () => {
    const input = { request_id, mode: 'act' as const, design_locked: false, messages: [], context: {}, workspace };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('error', { status: 503 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(assistantJobsApi.start(input, null)).rejects.toThrow('Invalid job submission response');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].body).toBe(fetchMock.mock.calls[1][1].body);
  });

  it.each([400, 401, 403, 409, 413, 429])('never retries HTTP %i', async (status) => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response('{}', { status }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(assistantJobsApi.start({ request_id, mode: 'act', design_locked: false, messages: [], context: {}, workspace }, null)).rejects.toMatchObject({ status });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not submit or retry after the owner changes', async () => {
    const input = { request_id, mode: 'act' as const, design_locked: false, messages: [], context: {}, workspace };
    localStorage.setItem('powerx.auth.token', 'different');
    const fetchMock = vi.fn().mockImplementation(async () => {
      localStorage.setItem('powerx.auth.token', 'different');
      throw new TypeError('network lost');
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(assistantJobsApi.start(input, 'owner')).rejects.toThrow('Account changed');
    expect(fetchMock).not.toHaveBeenCalled();
    localStorage.setItem('powerx.auth.token', 'owner');
    await expect(assistantJobsApi.start(input, 'owner')).rejects.toThrow('Account changed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not accept a success response after the owner changes', async () => {
    localStorage.setItem('powerx.auth.token', 'owner');
    const fetchMock = vi.fn().mockImplementation(async () => {
      localStorage.setItem('powerx.auth.token', 'different');
      return new Response(JSON.stringify({ job_id: 'abc', status: 'queued' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(assistantJobsApi.start({ request_id, mode: 'act', design_locked: false, messages: [], context: {}, workspace }, 'owner')).rejects.toThrow('Account changed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('accepts actual snapshot conversion and refuses invalid wire records', () => {
    const snapshot = { ...workspace, active_board_id: 'b1', boards_json: JSON.stringify([{ id: 'b1', boardKind: 'arduino-uno', activeFileGroupId: 'group-b1' }]),
      file_groups: [{ groupId: 'group-b1', files: [{ name: 'sketch.ino', content: 'void setup() {}' }] }] };
    expect(validAssistantJobWorkspace(snapshot)).toBe(true);
    expect(snapshotToWorkspacePayload(snapshot)).toMatchObject({ activeBoardId: 'b1', fileGroups: { 'group-b1': [{ name: 'sketch.ino', content: 'void setup() {}' }] } });
    expect(validAssistantJobWorkspace({ ...snapshot, wires_json: '[{}]' })).toBe(false);
  });

  it('supports waiting poll responses and encodes both owner-scoped lease requests', async () => {
    localStorage.setItem('powerx.auth.token', 'owner');
    const step = { id: 'step-1', seconds: 3, revision: 'rev' };
    const waiting = { job_id: 'a/b', status: 'waiting_browser', workspace: null,
      messages: [], events: [], error: null, workspace_revision: 'rev', browser_step: step };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(waiting)))
      .mockResolvedValueOnce(new Response('{"lease_token":"lease"}'))
      .mockResolvedValueOnce(new Response('{"job_id":"a/b","status":"queued"}'));
    vi.stubGlobal('fetch', fetchMock);
    expect(await assistantJobsApi.get('a/b')).toEqual(waiting);
    expect(isTerminalAssistantJob(waiting.status)).toBe(false);
    expect(await assistantJobsApi.claimBrowserStep('a/b', step, 'owner')).toEqual({ lease_token: 'lease', lease_seconds: 60 });
    await assistantJobsApi.submitBrowserResult('a/b', step.id, 'lease', { ok: true, serial: 'A' }, 'owner');
    expect(fetchMock.mock.calls.slice(1).map(([url, init]) => [url, init.headers.Authorization, JSON.parse(init.body)])).toEqual([
      ['/api/assistant/jobs/a%2Fb/browser-step/claim', 'Bearer owner', { step_id: 'step-1', revision: 'rev' }],
      ['/api/assistant/jobs/a%2Fb/browser-step/result', 'Bearer owner', { step_id: 'step-1', lease_token: 'lease', result: { ok: true, serial: 'A' } }],
    ]);
    localStorage.setItem('powerx.auth.token', 'another-owner');
    await expect(assistantJobsApi.claimBrowserStep('a/b', step, 'owner')).rejects.toThrow('Account changed');
    await expect(assistantJobsApi.submitBrowserResult('a/b', step.id, 'lease', { ok: false }, 'owner')).rejects.toThrow('Account changed');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('validates the exact ESP step shape and accepts a 30-minute lease', async () => {
    const step = { id: 's', revision: 'r', seconds: 3, kind: 'esp_compile_v1' as const };
    expect(validBrowserStep(step)).toBe(true);
    for (const bad of [
      { ...step, extra: true }, { ...step, seconds: 0 }, { ...step, seconds: 11 },
      { ...step, seconds: 1.5 }, { ...step, seconds: '3' }, { ...step, id: '' },
      { ...step, revision: '' }, { ...step, kind: 'esp_compile_v2' },
      { id: 's', seconds: 3, kind: 'esp_compile_v1' },
    ]) expect(validBrowserStep(bad)).toBe(false);
    localStorage.setItem('powerx.auth.token', 'owner');
    const job = { job_id: 'id', status: 'waiting_browser', workspace: null, messages: [], events: [], browser_step: step };
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(job)))
      .mockResolvedValueOnce(new Response('{"lease_token":"lease","lease_seconds":1800}'));
    vi.stubGlobal('fetch', fetchMock);
    expect((await assistantJobsApi.get('id')).browser_step).toEqual(step);
    expect(await assistantJobsApi.claimBrowserStep('id', step, 'owner')).toEqual({ lease_token: 'lease', lease_seconds: 1800 });
  });

  it('claims session writes with their argument digest and declines only validated writes', async () => {
    localStorage.setItem('powerx.auth.token', 'owner');
    const write = { id: 'a'.repeat(32), revision: 'b'.repeat(32), seconds: 3, kind: 'session_v1', name: 'write_serial',
      arguments: { text: 'hello', newline: true }, class: 'write', args_digest: 'a'.repeat(64) } as const;
    const read = { id: 'c'.repeat(32), revision: 'd'.repeat(32), seconds: 3, kind: 'session_v1', name: 'read_serial',
      arguments: { max_chars: 20 }, class: 'read' } as const;
    expect(validBrowserStep(write)).toBe(true);
    expect(validBrowserStep(read)).toBe(true);
    expect(validBrowserStep({ ...write, args_digest: undefined })).toBe(false);
    expect(assistantBrowserStepKind(read, workspace)).toBe('readonly');
    const fetchMock = vi.fn().mockImplementation(async () => new Response('{"lease_token":"lease"}'));
    vi.stubGlobal('fetch', fetchMock);
    await assistantJobsApi.claimBrowserStep('job', write, 'owner');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ step_id: 'a'.repeat(32), revision: 'b'.repeat(32), args_digest: 'a'.repeat(64) });
    await assistantJobsApi.declineBrowserStep('job', write, 'owner');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/assistant/jobs/job/browser-step/decline');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ step_id: 'a'.repeat(32), revision: 'b'.repeat(32) });
    await expect(assistantJobsApi.declineBrowserStep('job', read as never, 'owner')).rejects.toThrow('Only a validated browser session write');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('classifies kindless steps only from the unique active board of a validated checkpoint', () => {
    const step = { id: 's', seconds: 2.5, revision: 'r' };
    const boards = [{ id: 'a', boardKind: 'arduino-uno' }, { id: 'b', boardKind: 'esp32-c3' }];
    const saved = { ...workspace, active_board_id: 'b', boards_json: JSON.stringify(boards) };
    expect(validBrowserStep(step)).toBe(true); // legacy positive finite duration remains valid
    expect(assistantBrowserStepKind(step, saved)).toBe('esp');
    expect(assistantBrowserStepKind(step, { ...saved, active_board_id: 'a' })).toBe('simulation');
    expect(assistantBrowserStepKind(step, { ...saved, active_board_id: null })).toBe('invalid');
    expect(assistantBrowserStepKind(step, { ...saved, active_board_id: 'missing' })).toBe('invalid');
    expect(assistantBrowserStepKind(step, { ...saved, boards_json: JSON.stringify([...boards, { id: 'b', boardKind: 'arduino-uno' }]) })).toBe('invalid');
    expect(assistantBrowserStepKind(step, { ...saved, wires_json: 'broken' })).toBe('invalid');
    const tagged = { ...step, seconds: 3, kind: 'esp_compile_v1' as const };
    expect(assistantBrowserStepKind(tagged, { ...saved, active_board_id: 'a' })).toBe('mismatch');
    expect(assistantBrowserStepKind(tagged, saved)).toBe('esp');
  });

  it.each([
    [900, 900], [1200, 1200], [1500, 1500], [1800, 1800], [9999, 1800], [30, 30],
  ])('uses a bounded explicit lease duration %s', async (input, expected) => {
    localStorage.setItem('powerx.auth.token', 'owner');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ lease_token: 'lease', lease_seconds: input }))));
    await expect(assistantJobsApi.claimBrowserStep('id', { id: 's', revision: 'r', seconds: 3 }, 'owner'))
      .resolves.toEqual({ lease_token: 'lease', lease_seconds: expected });
  });

  it.each([0, -1, null, '900', {}, []])('rejects an invalid explicit duration %s', async (lease_seconds) => {
    localStorage.setItem('powerx.auth.token', 'owner');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ lease_token: 'lease', lease_seconds }))));
    await expect(assistantJobsApi.claimBrowserStep('id', { id: 's', revision: 'r', seconds: 3 }, 'owner')).rejects.toThrow('Invalid browser step lease duration');
  });

  it('accepts per-job execution locations and legacy views but rejects unknown values', async () => {
    const job = { job_id: 'id', status: 'running', workspace: null, messages: [], events: [], error: null };
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ...job, execution_location: 'intermediary' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...job, execution_location: 'server' })))
      .mockResolvedValueOnce(new Response(JSON.stringify(job)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...job, execution_location: 'browser' })));
    vi.stubGlobal('fetch', fetchMock);
    expect((await assistantJobsApi.get('id')).execution_location).toBe('intermediary');
    expect((await assistantJobsApi.get('id')).execution_location).toBe('server');
    expect((await assistantJobsApi.get('id')).execution_location).toBeUndefined();
    await expect(assistantJobsApi.get('id')).rejects.toThrow('Invalid job status response');
  });

  it.each(['claim', 'result'])('propagates abort to a hung %s request without a retry', async which => {
    localStorage.setItem('powerx.auth.token', 'owner');
    const fetchMock = vi.fn().mockReturnValue(new Promise(() => {}));
    vi.stubGlobal('fetch', fetchMock);
    const ctrl = new AbortController();
    const request = which === 'claim' ? assistantJobsApi.claimBrowserStep('id', { id: 'step', revision: 'rev', seconds: 3 }, 'owner', ctrl.signal) :
      assistantJobsApi.submitBrowserResult('id', 'step', 'lease', { ok: true, serial: 'x', serial_truncated: true }, 'owner', ctrl.signal);
    ctrl.abort();
    await expect(request).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1].signal).toBe(ctrl.signal);
    if (which === 'result') expect(JSON.parse(fetchMock.mock.calls[0][1].body).result.serial_truncated).toBe(true);
  });

  it('only treats known terminal states as terminal and refuses malformed snapshots', () => {
    expect(isTerminalAssistantJob('completed')).toBe(true);
    expect(isTerminalAssistantJob('failed')).toBe(true);
    expect(isTerminalAssistantJob('cancelled')).toBe(true);
    expect(isTerminalAssistantJob('running')).toBe(false);
    expect(isTerminalAssistantJob('unknown')).toBe(false);
    expect(validAssistantJobWorkspace(workspace)).toBe(true);
    expect(validAssistantJobWorkspace({ ...workspace, components_json: 'broken' })).toBe(false);
    expect(validAssistantJobWorkspace({ ...workspace, boards_json: '[null]' })).toBe(false);
    expect(validAssistantJobWorkspace({ ...workspace, file_groups: [{ groupId: 'a', files: [{}] }] })).toBe(false);
  });
});
