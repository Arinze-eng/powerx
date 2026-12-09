/** Owner-scoped local link between an assistant job and its originating editor.
 * The workspace itself remains on the authenticated server; no token is stored.
 */
import { get, set, del } from 'idb-keyval';
import { orderDraftWrite, waitForDraftWrites } from './orderedDraftWrites';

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
  await waitForDraftWrites(token);
  const draft: unknown = await get(await key(token));
  if (!draft || typeof draft !== 'object') return null;
  const d = draft as Partial<AssistantLiveDraft>;
  if (typeof d.requestId !== 'string' || (d.jobId !== null && typeof d.jobId !== 'string') ||
      (d.projectId !== null && typeof d.projectId !== 'string') || typeof d.expectedHash !== 'string' ||
      (d.submissionHash !== undefined && typeof d.submissionHash !== 'string')) return null;
  return d as AssistantLiveDraft;
}
export async function writeLiveDraft(token: string, draft: AssistantLiveDraft): Promise<void> {
  // Capture immediately: the live object can advance while a previous write
  // is still pending. Queue clears too, so an older write cannot resurrect it.
  const snapshot = { ...draft };
  await orderDraftWrite(token, async () => set(await key(token), snapshot));
}
export async function clearLiveDraft(token: string): Promise<void> {
  await orderDraftWrite(token, async () => del(await key(token)));
}
