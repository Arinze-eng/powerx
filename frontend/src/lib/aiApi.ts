/**
 * HTTP client for the AI admin panel (/api/admin) and the editor assistant
 * (/api/assistant). Keys never reach the browser: the admin config only
 * carries masked key views, and the assistant only sees model replies.
 */

import { getApiBase } from './apiBase';
import { getToken } from './authApi';

const TOKEN_KEY = 'velxio.admin.token';

export class ApiError extends Error {
  status: number;
  retryAfter: number | null;
  constructor(status: number, message: string, retryAfter: number | null = null) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

async function readError(res: Response): Promise<ApiError> {
  let detail = `Request failed (${res.status})`;
  try {
    const body = await res.json();
    if (typeof body?.detail === 'string') detail = body.detail;
    else if (Array.isArray(body?.detail)) detail = 'Invalid request.';
  } catch {
    /* non-JSON body: keep the generic message */
  }
  const ra = Number(res.headers.get('Retry-After'));
  return new ApiError(res.status, detail, Number.isFinite(ra) && ra > 0 ? ra : null);
}

// ── admin ──────────────────────────────────────────────────────────────────

export interface AdminKey {
  id: number;
  label: string;
  masked: string;
  enabled: boolean;
  cooldown_s: number;
  last_error: string | null;
}

export interface AdminEndpoint {
  id: number;
  name: string;
  base_url: string;
  enabled: boolean;
  keys: AdminKey[];
}

export type ExecutionLocation = 'browser' | 'server' | 'intermediary';
export type CompilerLocation = 'server' | 'browser';

export interface CompilerSettings {
  compiler_location: CompilerLocation;
  /** Legacy API field: the ESP32 GitHub Actions runner is configured. */
  browser_available: boolean;
  raspberry_pi_actions_configured?: boolean;
}

export interface AdminSettings {
  model: string;
  system_prompt: string;
  rate_limit_per_minute: number;
  execution_location: ExecutionLocation;
}

/** One row of the admin model list. endpoint_id null means every endpoint. */
export interface AdminModel {
  id: number;
  model_id: string;
  endpoint_id: number | null;
  vision: boolean;
  reasoning: boolean;
  enabled: boolean;
}

export interface AdminModelInput {
  model_id: string;
  endpoint_id: number | null;
  vision: boolean;
  reasoning: boolean;
  enabled: boolean;
}

export interface DiscoveredModels {
  models: string[];
}

export interface AdminConfig {
  settings: AdminSettings;
  endpoints: AdminEndpoint[];
  models: AdminModel[];
  /** Legacy single model id. It serves requests only while the model list is empty. */
  legacy_model: { model_id: string; in_use: boolean };
  context_sources: string[];
}

export interface KeyTestResult {
  ok: boolean;
  status: number;
  detail: string;
  /** Model's answer to the probe prompt. Absent on failure. */
  reply?: string;
  model?: string;
  endpoint?: string;
  latency_ms?: number;
  /** Present when the config has more than one key and every key was tried. */
  keys?: {
    endpoint: string;
    ok: boolean;
    status: number | null;
    detail: string | null;
    latency_ms: number | null;
  }[];
}

export function getAdminToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function setAdminToken(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable: the panel just asks again on reload */
  }
}

async function adminRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = getAdminToken();
  const res = await fetch(`${getApiBase()}/admin${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) setAdminToken(null);
  if (!res.ok) throw await readError(res);
  return (await res.json()) as T;
}

export async function adminLogin(password: string): Promise<void> {
  const res = await fetch(`${getApiBase()}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) throw await readError(res);
  const data = (await res.json()) as { token: string };
  setAdminToken(data.token);
}

export function adminSignOut(): void {
  setAdminToken(null);
}

export const adminApi = {
  config: () => adminRequest<AdminConfig>('GET', '/config'),
  compilerSettings: () => adminRequest<CompilerSettings>('GET', '/compiler-settings'),
  updateCompilerSettings: (compiler_location: CompilerLocation) =>
    adminRequest<CompilerSettings>('PUT', '/compiler-settings', { compiler_location }),
  updateSettings: (patch: Partial<AdminSettings>) =>
    adminRequest<AdminConfig>('PUT', '/settings', patch),
  createEndpoint: (name: string, base_url: string) =>
    adminRequest<AdminConfig>('POST', '/endpoints', { name, base_url }),
  listEndpointModels: (id: number) =>
    adminRequest<DiscoveredModels>('GET', `/endpoints/${id}/models`),
  patchEndpoint: (
    id: number,
    patch: Partial<Pick<AdminEndpoint, 'name' | 'base_url' | 'enabled'>>,
  ) => adminRequest<AdminConfig>('PATCH', `/endpoints/${id}`, patch),
  deleteEndpoint: (id: number) => adminRequest<AdminConfig>('DELETE', `/endpoints/${id}`),
  createKey: (endpointId: number, key: string, label: string) =>
    adminRequest<AdminConfig>('POST', `/endpoints/${endpointId}/keys`, { key, label }),
  patchKey: (id: number, patch: Partial<Pick<AdminKey, 'label' | 'enabled'>>) =>
    adminRequest<AdminConfig>('PATCH', `/keys/${id}`, patch),
  deleteKey: (id: number) => adminRequest<AdminConfig>('DELETE', `/keys/${id}`),
  createModel: (input: AdminModelInput) => adminRequest<AdminConfig>('POST', '/models', input),
  patchModel: (id: number, patch: Partial<AdminModelInput>) =>
    adminRequest<AdminConfig>('PATCH', `/models/${id}`, patch),
  deleteModel: (id: number) => adminRequest<AdminConfig>('DELETE', `/models/${id}`),
  testModelRow: (id: number, prompt?: string) =>
    adminRequest<KeyTestResult>('POST', `/models/${id}/test`, prompt ? { prompt } : {}),
  testKey: (id: number, prompt?: string) =>
    adminRequest<KeyTestResult>('POST', `/keys/${id}/test`, prompt ? { prompt } : {}),
  testModel: (prompt?: string) =>
    adminRequest<KeyTestResult>('POST', '/test', prompt ? { prompt } : {}),
};

// ── assistant ──────────────────────────────────────────────────────────────

export type AssistantMode = 'act' | 'suggest';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

/** Wire format of one chat message. `system` is never sent by the client. */
export interface ChatMessage {
  role: 'user' | 'assistant' | 'tool';
  /** Plain text, or parts when a user message carries images. */
  content?: string | ContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface AssistantReply {
  message: {
    role: 'assistant';
    content: string | null;
    tool_calls?: ToolCall[];
    /** The model's reasoning, when it was asked to reason. Shown to the user, never sent back. */
    reasoning?: string;
  };
  finish_reason: string | null;
  mode: AssistantMode;
}

export interface AssistantCapabilities {
  /** True when an enabled model can take image input. */
  vision: boolean;
  /** Effective execution location for new PowerX tasks. */
  execution_location: ExecutionLocation;
}

function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** What the browser may offer right now (for example, whether image attach is available). */
export async function assistantCapabilities(signal?: AbortSignal): Promise<AssistantCapabilities> {
  const res = await fetch(`${getApiBase()}/assistant/capabilities`, {
    headers: authHeaders(),
    signal,
  });
  if (!res.ok) throw await readError(res);
  return (await res.json()) as AssistantCapabilities;
}

/** The component reference the model reads once per chat through read_component_skill. */
export async function assistantSkill(signal?: AbortSignal): Promise<string> {
  const res = await fetch(`${getApiBase()}/assistant/skill`, { headers: authHeaders(), signal });
  if (!res.ok) throw await readError(res);
  const data = (await res.json()) as { content: string };
  return data.content;
}

export async function assistantComplete(
  mode: AssistantMode,
  messages: ChatMessage[],
  context: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<AssistantReply> {
  const token = getToken();
  const res = await fetch(`${getApiBase()}/assistant/complete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ mode, messages, context }),
    signal,
  });
  if (!res.ok) throw await readError(res);
  const result = (await res.json()) as AssistantReply;
  window.dispatchEvent(new Event('credits-balance-update'));
  return result;
}

/** The server may have accepted this request; starting a new one can charge again. */
export class BrowserCompletionUncertainError extends Error {
  readonly requestId: string;
  constructor(requestId: string, detail?: string) {
    super(`${detail ? `${detail} ` : ''}The model result could not be confirmed. It may still complete and be billed; sending again starts a new request.`);
    this.name = 'BrowserCompletionUncertainError';
    this.requestId = requestId;
  }
}

class BrowserCompletionKnownError extends Error {}

const NO_CREDITS = 'No credits remaining. Your free daily credits reset at midnight UTC, or buy a credit pack.';

function validAssistantReply(value: unknown): value is AssistantReply {
  if (!value || typeof value !== 'object') return false;
  const reply = value as Record<string, unknown>;
  if (!reply.message || typeof reply.message !== 'object' || Array.isArray(reply.message)) return false;
  const msg = reply.message as Record<string, unknown>;
  if (msg.role !== 'assistant' || !(msg.content === null || typeof msg.content === 'string') ||
      !(msg.reasoning === undefined || typeof msg.reasoning === 'string') ||
      !(reply.finish_reason === null || typeof reply.finish_reason === 'string') ||
      (reply.mode !== 'act' && reply.mode !== 'suggest')) return false;
  if (msg.tool_calls === undefined) return true;
  if (!Array.isArray(msg.tool_calls)) return false;
  return msg.tool_calls.every((call: unknown) => {
    if (!call || typeof call !== 'object' || Array.isArray(call)) return false;
    const c = call as Record<string, unknown>;
    if (typeof c.id !== 'string' || !c.id || c.type !== 'function' ||
        !c.function || typeof c.function !== 'object' || Array.isArray(c.function)) return false;
    const fn = c.function as Record<string, unknown>;
    return typeof fn.name === 'string' && !!fn.name && typeof fn.arguments === 'string';
  });
}

// Backend marks interrupted work unknown after 30 minutes. Allow time to observe it.
const BROWSER_COMPLETION_LIMIT_MS = 31 * 60_000;
const BROWSER_REQUEST_LIMIT_MS = 20_000;

/** One id per model round, retained for every start retry and status poll. */
export async function assistantBrowserComplete(
  mode: AssistantMode,
  messages: ChatMessage[],
  context: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<AssistantReply> {
  const owner = getToken();
  const id = crypto.randomUUID();
  // Serialize once: even if the editor changes, the id always names the same body.
  const body = JSON.stringify({ request_id: id, mode, messages, context });
  const deadline = Date.now() + BROWSER_COMPLETION_LIMIT_MS;
  let starting = true;
  let failures = 0;
  let mayHaveStarted = false;
  let finalCheck = false;
  const uncertain = () => new BrowserCompletionUncertainError(id);
  const check = () => {
    signal?.throwIfAborted();
    if (getToken() !== owner) throw new Error('Account changed; the model result was not applied.');
  };
  const wait = async (ms: number) => {
    check();
    await new Promise<void>((resolve, reject) => {
      const stop = () => { clearTimeout(timer); reject(signal?.reason ?? new DOMException('Stopped', 'AbortError')); };
      const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, Math.min(ms, Math.max(0, deadline - Date.now())));
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
    });
    check();
  };
  while (true) {
    check();
    if (Date.now() >= deadline) {
      if (finalCheck) throw uncertain();
      // A suspended tab may wake after the deadline. Query once before giving
      // up, even if the original start response was never received. Never
      // issue a new POST after the deadline.
      finalCheck = true;
      starting = false;
    }
    const controller = new AbortController();
    const stop = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', stop, { once: true });
    const timeout = setTimeout(() => controller.abort(), finalCheck ? BROWSER_REQUEST_LIMIT_MS : Math.min(BROWSER_REQUEST_LIMIT_MS, Math.max(0, deadline - Date.now())));
    try {
      // Race even the JSON decode, including implementations that ignore abort.
      const operation = (async () => {
        const response = await fetch(`${getApiBase()}/assistant/browser-completions${starting ? '' : `/${encodeURIComponent(id)}`}`, {
          method: starting ? 'POST' : 'GET',
          headers: { ...(starting ? { 'Content-Type': 'application/json' } : {}), ...(owner ? { Authorization: `Bearer ${owner}` } : {}) },
          ...(starting ? { body } : {}),
          signal: controller.signal,
        });
        if (!response.ok) throw await readError(response);
        try { return await response.json() as unknown; }
        catch (err) { if (err instanceof TypeError || controller.signal.aborted) throw err; throw uncertain(); }
      })();
      const result = await Promise.race([operation, new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(controller.signal.reason);
        else controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      })]);
      check();
      if (!result || typeof result !== 'object') throw uncertain();
      const record = result as { request_id?: unknown; status?: unknown; reply?: AssistantReply; detail?: unknown };
      if (record.request_id !== id) throw uncertain();
      if (record.status === 'done') {
        if (!validAssistantReply(record.reply)) throw uncertain();
        window.dispatchEvent(new Event('credits-balance-update'));
        return record.reply;
      }
      if (record.status === 'error') {
        if (record.detail === NO_CREDITS) throw new BrowserCompletionKnownError(NO_CREDITS);
        throw new BrowserCompletionUncertainError(id, typeof record.detail === 'string' ? record.detail : 'The model completion failed.');
      }
      if (record.status !== 'pending') throw uncertain();
      if (finalCheck) throw uncertain();
      starting = false;
      mayHaveStarted = true;
      failures = 0;
    } catch (err) {
      check();
      if (finalCheck) {
        if (err instanceof BrowserCompletionUncertainError || err instanceof BrowserCompletionKnownError) throw err;
        throw uncertain();
      }
      // A suspended tab can receive a failed/stale request only after the
      // deadline; still make the one final status query before giving up.
      if (Date.now() >= deadline) continue;
      if (err instanceof BrowserCompletionUncertainError || err instanceof BrowserCompletionKnownError) throw err;
      // A bare 404 could come from a proxy or rolling deploy; it is not proof
      // that a POST did not start work. Never fall back to /complete here.
      if (err instanceof ApiError && err.status === 404) throw new BrowserCompletionUncertainError(id, 'Browser completion endpoint or status not found; the backend may be in a rolling deployment.');
      if (err instanceof ApiError && ![500, 502, 503, 504].includes(err.status)) {
        if (mayHaveStarted) throw uncertain();
        throw err;
      }
      // Only transport failures and selected transient server responses are retried.
      if (!(err instanceof TypeError) && !(err instanceof ApiError) && !controller.signal.aborted) throw err;
      mayHaveStarted = true;
      failures++;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', stop);
    }
    await wait(failures ? Math.min(10_000, 500 * 2 ** Math.min(failures - 1, 5)) : 1000);
  }
}
