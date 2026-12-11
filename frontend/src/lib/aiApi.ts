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
