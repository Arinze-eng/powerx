/** Durable fence between an editor workspace and older assistant jobs.
 * An absent epoch is the pre-fence legacy generation. Storage failures fail
 * closed: live checkpoints must not be applied without a reliable fence.
 */
export const ASSISTANT_WORKSPACE_EPOCH_KEY = 'powerx.assistant.workspaceEpoch';

export function currentAssistantWorkspaceEpoch(): string | null {
  return localStorage.getItem(ASSISTANT_WORKSPACE_EPOCH_KEY);
}

export function isAssistantWorkspaceEpochCurrent(epoch: string | null | undefined): boolean {
  try { return (epoch ?? null) === currentAssistantWorkspaceEpoch(); }
  catch { return false; }
}

/** Must complete before the old workspace is replaced. */
export function detachAssistantWorkspace(): void {
  const epoch = crypto.randomUUID();
  localStorage.setItem(ASSISTANT_WORKSPACE_EPOCH_KEY, epoch);
  if (localStorage.getItem(ASSISTANT_WORKSPACE_EPOCH_KEY) !== epoch) throw new Error('Could not persist the assistant workspace boundary.');
}
