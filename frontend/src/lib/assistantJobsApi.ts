/** Owner-scoped server assistant jobs. Submission retries reuse the exact serialized payload. */
import { getApiBase } from './apiBase';
import { getToken } from './authApi';
import { ApiError, type AssistantMode, type ChatMessage } from './aiApi';
import type { SimulationSnapshot } from './simulationHistoryApi';

export interface AssistantJobView {
  job_id: string;
  workspace_revision?: string;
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

async function request<T>(path: string, method = 'GET', body?: string, expectedOwner?: string | null): Promise<T> {
  const token = getToken();
  // Check immediately before fetch so a retry cannot be sent as another owner.
  if (expectedOwner !== undefined && token !== expectedOwner) throw new Error('Account changed.');
  const response = await fetch(`${getApiBase()}/assistant/jobs${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body }),
  });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const data = await response.json();
      if (typeof data?.detail === 'string') message = data.detail;
    } catch { /* retain status */ }
    const retryAfter = Number(response.headers.get('Retry-After'));
    throw new ApiError(response.status, message, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null);
  }
  return response.json() as Promise<T>;
}

function validJob(value: unknown): value is AssistantJobView {
  if (!value || typeof value !== 'object') return false;
  const job = value as Record<string, unknown>;
  return typeof job.job_id === 'string' && job.job_id.length > 0 &&
    typeof job.status === 'string' && ['queued', 'running', 'completed', 'failed', 'cancelled', 'canceled'].includes(job.status) &&
    Array.isArray(job.messages) && Array.isArray(job.events) && 'workspace' in job;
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
        if (!result || typeof result.job_id !== 'string' || !result.job_id || typeof result.status !== 'string' || !['queued', 'running', 'completed', 'failed', 'cancelled', 'canceled'].includes(result.status)) {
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
