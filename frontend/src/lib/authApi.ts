/**
 * Client for the shared account system (/api/auth).
 *
 * Accounts live in the same Postgres `users` table as the existing ReceiptGuard
 * deployment, so a token issued here is honoured there and vice versa. The
 * recovery code is shown once after sign-up and must be typed back before the
 * account is usable — that gate is enforced by `recoveryCodeConfirmed`.
 */

import { getApiBase } from './apiBase';
import { AUTH_CHANGED } from '../components/assistant/assistantTaskStatus';

const TOKEN_KEY = 'powerx.auth.token';

export interface PublicUser {
  id: string;
  name: string;
  phone: string;
  email: string;
  role: 'user' | 'admin';
  blocked: boolean;
  lastSeen: string | null;
  createdAt: string | null;
  recoveryCodeConfirmed: boolean;
}

export interface AuthResult {
  token: string;
  user: PublicUser;
  recoveryCode: string | null;
}

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null): void {
  const before = getToken();
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* private mode: session lives in memory only */
  }
  if (typeof window !== 'undefined' && before !== getToken()) window.dispatchEvent(new Event(AUTH_CHANGED));
}

export class AuthError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(path: string, init: RequestInit = {}, auth = false): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init.headers as object),
  };
  if (auth) {
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(`${getApiBase()}/auth${path}`, {
    ...init,
    headers,
    credentials: 'include',
  });
  if (!res.ok) {
    let detail = `Request failed (${res.status})`;
    try {
      const body = await res.json();
      if (typeof body?.detail === 'string') detail = body.detail;
    } catch {
      /* keep the generic message */
    }
    throw new AuthError(res.status, detail);
  }
  return (await res.json()) as T;
}

export interface AuthStatus {
  enabled: boolean;
  admin_email: string | null;
}

export const authApi = {
  status: () => call<AuthStatus>('/status'),
  signUp: (input: { name: string; phone: string; email: string; password: string }) =>
    call<AuthResult>('/signup', { method: 'POST', body: JSON.stringify(input) }),
  signIn: (email: string, password: string) =>
    call<AuthResult>('/signin', { method: 'POST', body: JSON.stringify({ email, password }) }),
  me: () => call<{ user: PublicUser | null; recoveryCode: string | null }>('/me', {}, true),
  confirmRecovery: (code: string) =>
    call<{ user: PublicUser }>(
      '/confirm-recovery',
      { method: 'POST', body: JSON.stringify({ code }) },
      true,
    ),
  recover: (email: string, code: string, newPassword: string) =>
    call<AuthResult>('/recover', {
      method: 'POST',
      body: JSON.stringify({ email, code, newPassword }),
    }),
  changePassword: (currentPassword: string, newPassword: string) =>
    call<{ ok: boolean }>(
      '/change-password',
      { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) },
      true,
    ),
  signOut: () => setToken(null),

  // ── admin ──
  adminUsers: (search = '') =>
    call<{
      users: {
        id: string;
        name: string;
        phone: string;
        email: string;
        role: string;
        blocked: boolean;
        lastSeen: string | null;
        createdAt: string | null;
        recoveryConfirmed: boolean;
        credits: number;
        esp32CompileAccess: boolean;
        esp32CompileExpiresAt: string | null;
        /** Omitted by a server predating the bundled server-task entitlement. */
        serverTaskAccess?: boolean;
        serverTaskExpiresAt?: string | null;
      }[];
      stats: { total: number; blocked: number; active7: number };
      viewer: string;
    }>(`/admin/users${search ? `?search=${encodeURIComponent(search)}` : ''}`, {}, true),
  adminSetBlocked: (userId: string, blocked: boolean) =>
    call<{ id: string; blocked: boolean }>(
      `/admin/users/${userId}/blocked`,
      {
        method: 'POST',
        body: JSON.stringify({ blocked }),
      },
      true,
    ),
  adminRecoveryCode: (userId: string) =>
    call<{ code: string; reveals: { at: string | null; admin: string | null }[] }>(
      `/admin/users/${userId}/recovery`,
      {},
      true,
    ),
  adminReveals: () =>
    call<{ reveals: { at: string | null; admin: string | null; user: string | null }[] }>(
      '/admin/reveals',
      {},
      true,
    ),
};
