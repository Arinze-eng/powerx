import { describe, it, expect } from 'vitest';
import { mayApplyLiveCheckpoint, type LiveSyncDecisionInput } from '../lib/assistantLiveDecision';

const safe: LiveSyncDecisionInput = {
  originProjectId: 'project-1', currentProjectId: 'project-1', expectedHash: 'baseline', currentHash: 'baseline',
  workspaceVersionMatches: true, isReload: false, pristineEmptyEditor: false, simulationRunning: false,
};
describe('assistant live synchronization', () => {
  it('updates the originating unchanged workspace', () => expect(mayApplyLiveCheckpoint(safe)).toBe(true));
  it('never overwrites a user edit, different project, switched workspace, or running simulation', () => {
    for (const patch of [{ currentHash: 'user edit' }, { currentProjectId: 'another project' },
      { workspaceVersionMatches: false }, { simulationRunning: true }]) {
      expect(mayApplyLiveCheckpoint({ ...safe, ...patch })).toBe(false);
    }
  });
  it('recovers the same saved project if the tab closed before autosave', () => {
    const resumed = { ...safe, isReload: true, expectedHash: 'latest', submissionHash: 'baseline' };
    expect(mayApplyLiveCheckpoint(resumed)).toBe(true);
    expect(mayApplyLiveCheckpoint({ ...resumed, isReload: false })).toBe(false);
    expect(mayApplyLiveCheckpoint({ ...resumed, currentProjectId: 'other' })).toBe(false);
    expect(mayApplyLiveCheckpoint({ ...resumed, currentHash: 'new user edits' })).toBe(false);
  });
  it('restores an unsaved job after reload only into an untouched empty editor', () => {
    const restored = { ...safe, originProjectId: null, currentProjectId: null, currentHash: 'blank', isReload: true, pristineEmptyEditor: true };
    expect(mayApplyLiveCheckpoint(restored)).toBe(true);
    expect(mayApplyLiveCheckpoint({ ...restored, pristineEmptyEditor: false })).toBe(false);
    expect(mayApplyLiveCheckpoint({ ...restored, currentProjectId: 'other' })).toBe(false);
    expect(mayApplyLiveCheckpoint({ ...restored, originProjectId: 'old project' })).toBe(false);
    expect(mayApplyLiveCheckpoint({ ...restored, isReload: false })).toBe(false);
  });
});
