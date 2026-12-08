import { getApiBase } from './apiBase';
import { getToken } from './authApi';
import type { ProjectSaveData } from '../services/projectService';
import type { ChatMessage } from './aiApi';

export interface SimulationSnapshot extends ProjectSaveData {
  active_board_id: string | null;
  ai_history?: ChatMessage[];
}

export interface SimulationHistoryItem {
  id: string;
  name: string;
  boardType: string;
  createdAt: string;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'application/json');
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const response = await fetch(`${getApiBase()}${path}`, { ...init, headers });
  if (!response.ok) {
    let message =
      response.status === 401
        ? 'Sign in to use simulation history.'
        : `Request failed (${response.status}).`;
    try {
      const body = await response.json();
      if (typeof body?.detail === 'string') message = body.detail;
    } catch {
      // Keep the status-based fallback.
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export const simulationHistoryApi = {
  create: (name: string, boardType: string, snapshot: SimulationSnapshot) =>
    request<SimulationHistoryItem>('/simulation-history', {
      method: 'POST',
      body: JSON.stringify({ name, board_type: boardType, snapshot }),
    }),
  list: (limit: number, offset: number) =>
    request<{ items: SimulationHistoryItem[]; hasMore: boolean }>(
      `/simulation-history?limit=${limit}&offset=${offset}`,
    ),
  get: (id: string) =>
    request<SimulationHistoryItem & { snapshot: SimulationSnapshot }>(
      `/simulation-history/${encodeURIComponent(id)}`,
    ),
  delete: (id: string) =>
    request<{ deleted: boolean }>(`/simulation-history/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};
