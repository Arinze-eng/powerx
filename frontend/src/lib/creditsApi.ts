import { getApiBase } from './apiBase';
import { getToken } from './authApi';

export interface CreditPack {
  id: string;
  credits: number;
  amount_ngn: number;
}

export interface Esp32Plan {
  id: string;
  label: string;
  amount_ngn: number;
  paymentUrl: string;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init.headers as object),
  };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${getApiBase()}${path}`, { ...init, headers });
  if (!response.ok) {
    let detail = `Request failed (${response.status})`;
    try {
      const body = await response.json();
      if (typeof body?.detail === 'string') detail = body.detail;
    } catch {
      // Keep the generic status message.
    }
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

export interface CreditWallet {
  /** Paid credits (bought or granted). Never reset. */
  credits: number;
  /** Free credits left today (UTC day). Resets at freeCreditsResetAt. */
  freeCredits: number;
  /** Admin-set daily free allowance. */
  dailyFreeCredits: number;
  freeCreditsResetAt: string;
  esp32CompileAccess: boolean;
  esp32CompileExpiresAt: string | null;
  /** Server-task eligibility (signed-in and unblocked); mode and AI credits are separate. */
  serverTaskAccess: boolean;
  serverTaskExpiresAt: string | null;
}

export const creditsApi = {
  balance: () => request<CreditWallet>('/credits/me'),
  adminGetDailyFree: () => request<{ dailyFreeCredits: number }>('/admin/credits/daily-free'),
  adminSetDailyFree: (credits: number) =>
    request<{ dailyFreeCredits: number }>('/admin/credits/daily-free', {
      method: 'PUT',
      body: JSON.stringify({ credits }),
    }),
  packs: () =>
    request<{ currency: string; paymentUrl: string; packs: CreditPack[]; plans: Esp32Plan[] }>(
      '/credits/packs',
    ),
  requeryPayment: (transactionId: string) =>
    request<{ status: string; duplicate?: boolean; entitlement?: string; reason?: string }>(
      '/payments/flutterwave/requery',
      { method: 'POST', body: JSON.stringify({ transactionId }) },
    ),
  adminPayments: () =>
    request<{
      payments: {
        transactionId: string;
        reference: string | null;
        email: string;
        name: string | null;
        amountNgn: number;
        credits: number;
        status: 'credited' | 'unmatched' | 'rejected';
        createdAt: string | null;
      }[];
    }>('/admin/credits/payments'),
  adminGrant: (userId: string, credits: number, note: string) =>
    request<{ credits: number }>(`/admin/credits/users/${encodeURIComponent(userId)}/grant`, {
      method: 'POST',
      body: JSON.stringify({ credits, note }),
    }),
  adminSetAllEsp32: (grant: boolean) =>
    request<{ changed: number }>('/admin/entitlements/esp32/all', {
      method: grant ? 'POST' : 'DELETE',
    }),
  adminGrantEsp32: (userId: string, note: string) =>
    request<{ esp32CompileAccess: boolean; esp32CompileExpiresAt: string | null }>(
      `/admin/entitlements/users/${encodeURIComponent(userId)}/esp32`,
      {
        method: 'POST',
        body: JSON.stringify({ note }),
      },
    ),
  adminRevokeEsp32: (userId: string) =>
    request<{ esp32CompileAccess: boolean; esp32CompileExpiresAt: string | null }>(
      `/admin/entitlements/users/${encodeURIComponent(userId)}/esp32`,
      {
        method: 'DELETE',
      },
    ),

  // ── generic entitlements ────────────────────────────────────────────────
  // The named ESP32 helpers above are kept so nothing that already calls them
  // breaks. New capabilities use these, which take the entitlement in the path.
  adminUserEntitlements: (userId: string) =>
    request<{ entitlements: Record<string, EntitlementState> }>(
      `/admin/entitlements/users/${encodeURIComponent(userId)}`,
    ),
  /** Give an entitlement for free — no payment, no credits deducted. */
  adminGrantEntitlement: (userId: string, entitlement: string, note: string) =>
    request<{ entitlements: Record<string, EntitlementState> }>(
      `/admin/entitlements/users/${encodeURIComponent(userId)}/${encodeURIComponent(entitlement)}`,
      { method: 'POST', body: JSON.stringify({ note }) },
    ),
  adminRevokeEntitlement: (userId: string, entitlement: string) =>
    request<{ entitlements: Record<string, EntitlementState> }>(
      `/admin/entitlements/users/${encodeURIComponent(userId)}/${encodeURIComponent(entitlement)}`,
      { method: 'DELETE' },
    ),
};

export interface EntitlementState {
  active: boolean;
  expiresAt: string | null;
  source: string | null;
}
