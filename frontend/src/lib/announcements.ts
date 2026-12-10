import { getApiBase } from './apiBase';
import { getToken } from './authApi';

export interface Announcement {
  id: string;
  title: string;
  body: string;
  created_at: string;
}

export async function listAnnouncements(signal?: AbortSignal): Promise<Announcement[]> {
  const response = await fetch(`${getApiBase()}/announcements`, { signal });
  if (!response.ok) throw new Error('Could not load announcements.');
  return response.json();
}

export async function publishAnnouncement(title: string, body: string): Promise<Announcement> {
  const token = getToken();
  const response = await fetch(`${getApiBase()}/announcements`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ title, body }),
  });
  if (!response.ok) {
    let message = `Could not publish announcement (${response.status}).`;
    try {
      const data = await response.json();
      if (typeof data.detail === 'string') message = data.detail;
    } catch {
      /* retain generic error */
    }
    throw new Error(message);
  }
  return response.json();
}

export async function retractAnnouncement(id: string): Promise<void> {
  const token = getToken();
  const response = await fetch(`${getApiBase()}/announcements/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) throw new Error('Could not retract announcement.');
}
