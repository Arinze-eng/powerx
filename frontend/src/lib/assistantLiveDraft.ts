/** Owner-scoped local link between an assistant job and its originating editor.
 * The workspace itself remains on the authenticated server; no token is stored.
 */
import { get, del, update } from 'idb-keyval';
import { orderDraftWrite, waitForDraftWrites } from './orderedDraftWrites';
import { isAssistantWorkspaceEpochCurrent } from './assistantWorkspaceEpoch';

export interface AssistantLiveDraft {
  requestId: string;
  jobId: string | null;
  projectId: string | null;
  expectedHash: string;
  submissionHash?: string;
  workspaceEpoch?: string | null;
}

async function key(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return `powerx.assistant.live.${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')}`;
}

// includeStale is only for notifying users; callers must fence before using it.
export async function readLiveDraft(token: string, options?: { includeStale?: boolean }): Promise<AssistantLiveDraft | null> {
  await waitForDraftWrites(token);
  const draft: unknown = await get(await key(token));
  if (!draft || typeof draft !== 'object') return null;
  const d = draft as Partial<AssistantLiveDraft>;
  if (typeof d.requestId !== 'string' || (d.jobId !== null && typeof d.jobId !== 'string') ||
      (d.projectId !== null && typeof d.projectId !== 'string') || typeof d.expectedHash !== 'string' ||
      (d.submissionHash !== undefined && typeof d.submissionHash !== 'string') ||
      (d.workspaceEpoch != null && typeof d.workspaceEpoch !== 'string') ||
      (!options?.includeStale && !isAssistantWorkspaceEpochCurrent(d.workspaceEpoch))) return null;
  return d as AssistantLiveDraft;
}
export async function writeLiveDraft(token: string, draft: AssistantLiveDraft): Promise<void> {
  // Capture immediately: the live object can advance while a previous write
  // is still pending. Queue clears too, so an older write cannot resurrect it.
  const snapshot = { ...draft };
  await orderDraftWrite(token, async () => {
    const storageKey = await key(token);
    // The fence must be checked when this readwrite transaction actually runs,
    // not before an asynchronous write that another tab could overtake.
    // Preserve whatever is already stored when this snapshot is stale (or
    // localStorage cannot be read), including a newer tab's draft.
    await update(storageKey, (value: unknown) =>
      isAssistantWorkspaceEpochCurrent(snapshot.workspaceEpoch) ? snapshot : value,
    );
  });
}
// Conditional clears must compare inside one IndexedDB readwrite transaction:
// the per-tab queue alone cannot protect a draft written by another tab.
// update stores undefined rather than deleting the key, which readLiveDraft
// treats as absent. A later write overwrites it normally.
export type LiveDraftIdentity = { requestId: string; jobId?: string | null } | { jobId: string };
export async function clearLiveDraft(token: string, expected?: LiveDraftIdentity): Promise<void> {
  await orderDraftWrite(token, async () => {
    const storageKey = await key(token);
    if (!expected) return del(storageKey);
    await update(storageKey, (value: unknown) => {
      if (!value || typeof value !== 'object') return value;
      const draft = value as Partial<AssistantLiveDraft>;
      if ('requestId' in expected && draft.requestId !== expected.requestId) return value;
      if ('jobId' in expected && draft.jobId !== expected.jobId) return value;
      return undefined;
    });
  });
}
