import { getApiBase } from './apiBase';
import { getToken } from './authApi';

export interface CreditPack {
  id: string;
  credits: number;
  amount_ngn: number;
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

export const creditsApi = {
  balance: () => request<{ credits: number }>('/credits/me'),
  packs: () =>
    request<{ currency: string; paymentUrl: string; packs: CreditPack[] }>('/credits/packs'),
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
};
