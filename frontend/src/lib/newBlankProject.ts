import { detachAssistantWorkspace } from './assistantWorkspaceEpoch';
import { hasBrowserAssistantTurn } from './browserAssistantTurn';

/** Returns false without replacing the workspace on cancellation or storage failure. */
export function startNewBlankProject(actions: {
  discardStash: () => void;
  clearWorkspace: () => void;
  navigateToEditor: () => void;
}): boolean {
  if (hasBrowserAssistantTurn()) {
    window.alert('A browser assistant is still working. Stop it in the assistant panel and wait for it to finish before starting a blank project. Server tasks do not need to be stopped.');
    return false;
  }
  if (!window.confirm('Start a new blank project? This removes the current workspace from the editor, including any unsaved changes. Save or export it first if you need it. Running simulations will stop. Server assistant tasks will continue and remain available in Assistant tasks. For safety, automatic live updates and restoration of existing assistant jobs will also pause in other tabs of this browser; their results can still be loaded manually with confirmation. The assistant chat and any design lock remain unchanged; unlock the design in chat if needed.')) return false;
  try {
    // A durable fence must exist before resetting identity or touching stores.
    detachAssistantWorkspace();
    actions.discardStash();
  } catch {
    window.alert('Could not safely start a blank project. The workspace was not cleared, but automatic assistant updates may have been paused. Check that browser storage is available and try again.');
    return false;
  }
  actions.clearWorkspace();
  actions.navigateToEditor();
  return true;
}
