/** Owner-scoped server assistant jobs. Submission retries reuse the exact serialized payload. */
import { getApiBase } from './apiBase';
import { getToken } from './authApi';
import { ApiError, type AssistantMode, type ChatMessage } from './aiApi';
import type { SimulationSnapshot } from './simulationHistoryApi';
import { validReadOnlyStep, type AssistantReadOnlyStep } from './assistantBrowserReadOnly';
import { validSessionStep, type AssistantBrowserSessionStep } from './assistantBrowserSession';
import { BOARD_SUPPORTS_ESPIDF, type BoardKind } from '../types/board';

const JOB_STATUSES = ['queued', 'running', 'waiting_browser', 'completed', 'failed', 'cancelled', 'canceled'];

/** Kindless wire shape is shared by legacy simulation and ESP compile-only steps. */
export interface AssistantAvrBrowserStep {
  id: string;
  seconds: number;
  revision: string;
  kind?: never;
}
export interface AssistantEspCompileStep {
  id: string;
  seconds: number;
  revision: string;
  kind: 'esp_compile_v1';
}
export type AssistantBrowserStep = AssistantAvrBrowserStep | AssistantReadOnlyStep | AssistantEspCompileStep | AssistantBrowserSessionStep;

export interface AssistantBrowserResult {
  ok: boolean;
  serial?: string;
  serial_truncated?: boolean;
  data_json?: string;
  error?: string;
}

export interface AssistantJobView {
  job_id: string;
  execution_location?: 'server' | 'intermediary';
  workspace_revision?: string;
  browser_step?: AssistantBrowserStep | null;
  status: string;
  workspace: SimulationSnapshot | null;
  messages: ChatMessage[];
  events: unknown[];
  error: unknown;
}

export interface AssistantJobInput {
  request_id: string;
  mode: AssistantMode;
  /** Browser design-loop lock, captured when the job is submitted. */
  design_locked: boolean;
  messages: ChatMessage[];
  context: Record<string, unknown>;
  workspace: SimulationSnapshot;
}

// Race the entire request, including response body decoding: even a fetch shim
// that ignores AbortSignal must not hold a claimed step indefinitely.
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) { stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

async function request<T>(path: string, method = 'GET', body?: string, expectedOwner?: string | null, signal?: AbortSignal): Promise<T> {
  const token = getToken();
  // Check immediately before fetch so a retry cannot be sent as another owner.
  if (expectedOwner !== undefined && token !== expectedOwner) throw new Error('Account changed.');
  signal?.throwIfAborted();
  const response = await abortable(fetch(`${getApiBase()}/assistant/jobs${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body }),
    ...(signal ? { signal } : {}),
  }), signal);
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const data = await abortable(response.json(), signal);
      if (typeof data?.detail === 'string') message = data.detail;
    } catch (err) { if (signal?.aborted) throw err; /* retain status */ }
    const retryAfter = Number(response.headers.get('Retry-After'));
    throw new ApiError(response.status, message, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null);
  }
  return abortable(response.json() as Promise<T>, signal);
}

function validJob(value: unknown): value is AssistantJobView {
  if (!value || typeof value !== 'object') return false;
  const job = value as Record<string, unknown>;
  return typeof job.job_id === 'string' && job.job_id.length > 0 &&
    typeof job.status === 'string' && JOB_STATUSES.includes(job.status) &&
    (job.execution_location === undefined || job.execution_location === 'server' || job.execution_location === 'intermediary') &&
    (job.browser_step == null || validBrowserStep(job.browser_step)) &&
    Array.isArray(job.messages) && Array.isArray(job.events) && 'workspace' in job;
}

export function validBrowserStep(value: unknown): value is AssistantBrowserStep {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const step = value as Record<string, unknown>;
  if (step.kind === 'session_v1') return validSessionStep(value);
  if (step.kind === 'esp_compile_v1') {
    return Object.keys(step).length === 4 && Object.keys(step).every(key => ['id', 'revision', 'seconds', 'kind'].includes(key)) &&
      typeof step.id === 'string' && !!step.id && typeof step.revision === 'string' && !!step.revision &&
      typeof step.seconds === 'number' && Number.isInteger(step.seconds) && step.seconds >= 1 && step.seconds <= 10;
  }
  if ('kind' in step) return validReadOnlyStep(value);
  return Object.keys(step).every(key => ['id', 'revision', 'seconds'].includes(key)) &&
    typeof step.id === 'string' && !!step.id && typeof step.revision === 'string' && !!step.revision &&
    typeof step.seconds === 'number' && Number.isFinite(step.seconds) && step.seconds > 0;
}

export const assistantJobsApi = {
  start: async (input: AssistantJobInput, owner: string | null) => {
    // Serialize once: even if editor state changes while the first call is in
    // flight, the replay has exactly the same request_id and request body.
    const body = JSON.stringify(input);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (getToken() !== owner) throw new Error('Account changed.');
      try {
        const result = await request<{ job_id: string; status: string }>('', 'POST', body, owner);
        if (!result || typeof result.job_id !== 'string' || !result.job_id || typeof result.status !== 'string' || !JOB_STATUSES.includes(result.status)) {
          throw new Error('Invalid job submission response.');
        }
        if (getToken() !== owner) throw new Error('Account changed.');
        return result;
      } catch (err) {
        if (getToken() !== owner) throw new Error('Account changed.');
        // HTTP 4xx (including conflicts and rate limits) are definitive. Retry
        // only transport failures, malformed success responses, and 5xx once.
        if (attempt === 1 || (err instanceof ApiError && (err.status < 500 || err.status >= 600))) throw err;
      }
    }
    throw new Error('Could not confirm job submission.');
  },
  latest: async () => {
    const result = await request<{ job: AssistantJobView | null }>('/latest?progress_only=true');
    if (!result || !('job' in result) || (result.job !== null && !validJob(result.job))) {
      throw new Error('Invalid latest job response.');
    }
    return result;
  },
  get: async (id: string) => {
    const result = await request<AssistantJobView>(`/${encodeURIComponent(id)}?progress_only=true`);
    if (!validJob(result) || result.job_id !== id) throw new Error('Invalid job status response.');
    return result;
  },
  byRequest: async (requestId: string) => {
    const result = await request<AssistantJobView>(`/by-request/${encodeURIComponent(requestId)}`);
    if (!validJob(result)) throw new Error('Invalid recovered job response.');
    return result;
  },
  checkpoint: async (id: string) => {
    const result = await request<AssistantJobView>(`/${encodeURIComponent(id)}?checkpoint=true`);
    if (!validJob(result) || result.job_id !== id || !result.workspace) throw new Error('Invalid job checkpoint.');
    return result;
  },
  claimBrowserStep: async (id: string, step: AssistantBrowserStep, owner: string, signal?: AbortSignal) => {
    if (!validBrowserStep(step)) throw new Error('Invalid browser step.');
    const body: { step_id: string; revision: string; args_digest?: string } = { step_id: step.id, revision: step.revision };
    if (step.kind === 'session_v1' && step.class === 'write') body.args_digest = step.args_digest;
    const result = await request<{ lease_token: string; lease_seconds?: unknown }>(`/${encodeURIComponent(id)}/browser-step/claim`, 'POST',
      JSON.stringify(body), owner, signal);
    if (getToken() !== owner) throw new Error('Account changed.');
    if (!result || typeof result.lease_token !== 'string' || !result.lease_token) throw new Error('Invalid browser step lease.');
    // A missing duration is the legacy 60-second protocol. Never extend a
    // short server lease; cap unusually long leases to bound local execution.
    const seconds = result.lease_seconds === undefined ? 60 : result.lease_seconds;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) throw new Error('Invalid browser step lease duration.');
    return { lease_token: result.lease_token, lease_seconds: Math.min(seconds, 1800) };
  },
  submitBrowserResult: async (id: string, stepId: string, leaseToken: string, result: AssistantBrowserResult, owner: string, signal?: AbortSignal) => {
    if (result.data_json !== undefined) {
      try {
        const parsed: unknown = JSON.parse(result.data_json);
        if (typeof result.data_json !== 'string' || new TextEncoder().encode(result.data_json).length > 12000 ||
            !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid');
      } catch { throw new Error('Invalid browser read-only result.'); }
    }
    await request<unknown>(`/${encodeURIComponent(id)}/browser-step/result`, 'POST',
      JSON.stringify({ step_id: stepId, lease_token: leaseToken, result }), owner, signal);
  },
  declineBrowserStep: async (id: string, step: AssistantBrowserSessionStep, owner: string) => {
    if (!validSessionStep(step) || step.class !== 'write') throw new Error('Only a validated browser session write can be declined.');
    await request<unknown>(`/${encodeURIComponent(id)}/browser-step/decline`, 'POST',
      JSON.stringify({ step_id: step.id, revision: step.revision }), owner);
  },
  cancel: (id: string) => request<unknown>(`/${encodeURIComponent(id)}/cancel`, 'POST'),
};

export function isTerminalAssistantJob(status: string): boolean {
  return ['completed', 'failed', 'cancelled', 'canceled'].includes(status);
}

/** Do not let the permissive history converter silently replace a workspace with empty arrays. */
export function validAssistantJobWorkspace(value: unknown): value is SimulationSnapshot {
  if (!value || typeof value !== 'object') return false;
  const workspace = value as Record<string, unknown>;
  const validFile = (f: unknown) => !!f && typeof f === 'object' &&
    typeof (f as Record<string, unknown>).name === 'string' &&
    typeof (f as Record<string, unknown>).content === 'string';
  if (workspace.files != null && (!Array.isArray(workspace.files) || !workspace.files.every(validFile))) return false;
  if (workspace.code != null && typeof workspace.code !== 'string') return false;
  if (workspace.active_board_id != null && typeof workspace.active_board_id !== 'string') return false;
  if (!Array.isArray(workspace.file_groups)) return false;
  if (!(workspace.file_groups as unknown[]).every((group) => {
    if (!group || typeof group !== 'object') return false;
    const g = group as Record<string, unknown>;
    return typeof g.groupId === 'string' && Array.isArray(g.files) && g.files.every(validFile);
  })) return false;
  for (const key of ['boards_json', 'components_json', 'wires_json']) {
    try {
      if (typeof workspace[key] !== 'string') return false;
      const items = JSON.parse(workspace[key] as string);
      if (!Array.isArray(items) || items.some((item) => !item || typeof item !== 'object')) return false;
      if (key === 'boards_json' && items.some((board) => typeof board.id !== 'string' || typeof board.boardKind !== 'string' ||
        (board.name != null && typeof board.name !== 'string') ||
        (board.x != null && typeof board.x !== 'number') || (board.y != null && typeof board.y !== 'number') ||
        (board.activeFileGroupId != null && typeof board.activeFileGroupId !== 'string'))) return false;
      if (key === 'components_json' && items.some((item) => typeof item.id !== 'string')) return false;
      if (key === 'wires_json' && items.some((wire) => typeof wire.id !== 'string' ||
        !wire.start || typeof wire.start.componentId !== 'string' || typeof wire.start.pinName !== 'string' ||
        !wire.end || typeof wire.end.componentId !== 'string' || typeof wire.end.pinName !== 'string')) return false;
    } catch { return false; }
  }
  return true;
}

/** Resolve the wire step only against the exact active board in a validated checkpoint.
 * The general snapshot converter deliberately falls back to the first board; that
 * fallback is unsafe for deciding whether a browser operation may simulate.
 */
export function assistantBrowserStepKind(step: AssistantBrowserStep, workspace: unknown): 'readonly' | 'esp' | 'simulation' | 'mismatch' | 'invalid' {
  if (!validBrowserStep(step) || !validAssistantJobWorkspace(workspace)) return 'invalid';
  if (step.kind === 'readonly_v1' || step.kind === 'session_v1') return 'readonly';
  const activeId = workspace.active_board_id;
  if (typeof activeId !== 'string' || !activeId || typeof workspace.boards_json !== 'string') return 'invalid';
  const boards = JSON.parse(workspace.boards_json) as Array<{ id: string; boardKind: string }>;
  const matches = boards.filter(board => board.id === activeId);
  if (matches.length !== 1) return 'invalid';
  const isEsp = BOARD_SUPPORTS_ESPIDF.has(matches[0].boardKind as BoardKind);
  if (step.kind === 'esp_compile_v1') return isEsp ? 'esp' : 'mismatch';
  return isEsp ? 'esp' : 'simulation';
}
