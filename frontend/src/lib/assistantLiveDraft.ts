/** Owner-scoped local link between an assistant job and its originating editor.
 * The workspace itself remains on the authenticated server; no token is stored.
 */
import { get, set, del } from 'idb-keyval';

export interface AssistantLiveDraft {
  requestId: string;
  jobId: string | null;
  projectId: string | null;
  expectedHash: string;
  submissionHash?: string;
}

async function key(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return `powerx.assistant.live.${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')}`;
}

export async function readLiveDraft(token: string): Promise<AssistantLiveDraft | null> {
  const draft: unknown = await get(await key(token));
  if (!draft || typeof draft !== 'object') return null;
  const d = draft as Partial<AssistantLiveDraft>;
  if (typeof d.requestId !== 'string' || (d.jobId !== null && typeof d.jobId !== 'string') ||
      (d.projectId !== null && typeof d.projectId !== 'string') || typeof d.expectedHash !== 'string' ||
      (d.submissionHash !== undefined && typeof d.submissionHash !== 'string')) return null;
  return d as AssistantLiveDraft;
}
export async function writeLiveDraft(token: string, draft: AssistantLiveDraft): Promise<void> {
  await set(await key(token), draft);
}
export async function clearLiveDraft(token: string): Promise<void> {
  await del(await key(token));
}
