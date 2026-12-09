/** Never replace another workspace or overwrite edits made since the last sync. */
export interface LiveSyncDecisionInput {
  originProjectId: string | null;
  currentProjectId: string | null;
  expectedHash: string;
  submissionHash?: string;
  currentHash: string;
  workspaceVersionMatches: boolean;
  isReload: boolean;
  pristineEmptyEditor: boolean;
  simulationRunning: boolean;
}
export function mayApplyLiveCheckpoint(input: LiveSyncDecisionInput): boolean {
  if (input.simulationRunning || !input.workspaceVersionMatches) return false;
  if (input.originProjectId === input.currentProjectId && input.currentHash === input.expectedHash) return true;
  // A tab may close before autosave persists the last applied checkpoint.
  // For the same saved project on reload, the exact submission snapshot is
  // also a safe base. Never allow this shortcut for an active editing session.
  if (input.isReload && input.originProjectId !== null && input.currentProjectId === input.originProjectId &&
      input.submissionHash !== undefined && input.currentHash === input.submissionHash) return true;
  // An unsaved workspace is gone after reload. Restore it only into a pristine,
  // unnamed editor, never over a loaded project, example or user-created work.
  return input.isReload && input.originProjectId === null && input.currentProjectId === null && input.pristineEmptyEditor;
}
