/** Minimal in-memory status for the editor task menu; no task content or token. */
export type AssistantTaskSnapshot = Readonly<{
  status: string | null;
  checking: boolean;
  error: boolean;
}>;

const empty: AssistantTaskSnapshot = Object.freeze({ status: null, checking: false, error: false });
let snapshot: AssistantTaskSnapshot = empty;
const listeners = new Set<() => void>();
export const OPEN_ASSISTANT_TASK = 'powerx-open-assistant-task';
export const AUTH_CHANGED = 'powerx-auth-changed';
export function getAssistantTaskSnapshot(): AssistantTaskSnapshot { return snapshot; }
export function subscribeAssistantTask(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
export function setAssistantTaskSnapshot(next: AssistantTaskSnapshot): void {
  if (snapshot.status === next.status && snapshot.checking === next.checking && snapshot.error === next.error) return;
  snapshot = Object.freeze({ ...next });
  listeners.forEach((listener) => listener());
}
export function clearAssistantTaskSnapshot(): void { setAssistantTaskSnapshot(empty); }
