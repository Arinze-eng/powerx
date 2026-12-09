/** @vitest-environment jsdom */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { startNewBlankProject } from '../lib/newBlankProject';
import { currentAssistantWorkspaceEpoch } from '../lib/assistantWorkspaceEpoch';
import { beginBrowserAssistantTurn, endBrowserAssistantTurn } from '../lib/browserAssistantTurn';

beforeEach(() => { localStorage.clear(); vi.stubGlobal('confirm', vi.fn(() => true)); vi.stubGlobal('alert', vi.fn()); });
afterEach(() => vi.unstubAllGlobals());

describe('new blank project safety', () => {
  it('does nothing when cancelled', () => {
    vi.mocked(window.confirm).mockReturnValue(false);
    const actions = { discardStash: vi.fn(), clearWorkspace: vi.fn(), navigateToEditor: vi.fn() };
    expect(startNewBlankProject(actions)).toBe(false);
    expect(currentAssistantWorkspaceEpoch()).toBeNull();
    expect(actions.clearWorkspace).not.toHaveBeenCalled();
    expect(actions.navigateToEditor).not.toHaveBeenCalled();
  });
  it('persists a fence before clearing, then routes away', () => {
    const order: string[] = [];
    const actions = { discardStash: () => { expect(currentAssistantWorkspaceEpoch()).not.toBeNull(); order.push('stash'); },
      clearWorkspace: () => order.push('clear'), navigateToEditor: () => order.push('route') };
    expect(startNewBlankProject(actions)).toBe(true);
    expect(order).toEqual(['stash', 'clear', 'route']);
    expect(vi.mocked(window.confirm).mock.calls[0][0]).toMatch(/unsaved changes.*Server assistant tasks will continue/);
    expect(vi.mocked(window.confirm).mock.calls[0][0]).toMatch(/automatic live updates.*pause in other tabs.*manually/);
  });
  it('fails closed if storage is blocked and while a browser task is still running', () => {
    const actions = { discardStash: vi.fn(), clearWorkspace: vi.fn(), navigateToEditor: vi.fn() };
    beginBrowserAssistantTurn();
    try { expect(startNewBlankProject(actions)).toBe(false); } finally { endBrowserAssistantTurn(); }
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('blocked'); });
    expect(startNewBlankProject(actions)).toBe(false);
    expect(actions.clearWorkspace).not.toHaveBeenCalled();
    expect(actions.navigateToEditor).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
