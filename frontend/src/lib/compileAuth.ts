import { getToken } from './authApi';
import { getApiBase } from './apiBase';

/** Bearer credentials are only sent to our same-origin compile API, never to
 * a configured external backend or the archive's presigned download URL. */
export function compileAuthHeaders(requestUrl: string): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    const url = new URL(requestUrl, window.location.href);
    if (url.origin !== window.location.origin || url.username || url.password || url.search || url.hash) return {};
    const base = new URL(getApiBase(), window.location.href);
    if (base.origin !== window.location.origin || base.username || base.password || base.search || base.hash) return {};
    // The configured same-origin API prefix is trusted; only exact compiler
    // endpoints under it may receive a token. No encoded separators or paths.
    const prefix = base.pathname.replace(/\/+$/, '');
    if (prefix && !/^\/(?:[a-zA-Z0-9._~-]+\/?)+$/.test(prefix)) return {};
    const path = url.pathname.slice(prefix.length);
    if (!url.pathname.startsWith(`${prefix}/`) || !/^\/compile\/(?:start|esp32-browser-bundle|status\/[a-zA-Z0-9_-]+)$/.test(path)) return {};
    const token = getToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}
