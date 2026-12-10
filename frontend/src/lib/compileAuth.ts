import { getToken } from './authApi';

/** Bearer credentials are only sent to our same-origin compile API, never to
 * a configured external backend or the archive's presigned download URL. */
export function compileAuthHeaders(requestUrl: string): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    const url = new URL(requestUrl, window.location.href);
    if (url.origin !== window.location.origin || url.username || url.password || url.search || url.hash) return {};
    if (!/^\/api\/compile\/(?:start|esp32-browser-bundle|status\/[a-zA-Z0-9_-]+)$/.test(url.pathname)) return {};
    const token = getToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}
