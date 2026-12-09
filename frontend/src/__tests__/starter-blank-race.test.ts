/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectStore } from '../store/useProjectStore';

const mocks = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('../utils/loadExample', () => ({ loadExample: mocks.load }));
vi.mock('../data/examples', () => ({ exampleProjects: [{ id: 'arduino-uno-blink', title: 'Blink', boardType: 'arduino-uno' }] }));
import { applyStarter } from '../components/editor/NewProjectDialog';

beforeEach(() => { mocks.load.mockReset(); useProjectStore.getState().clearCurrentProject(); });
afterEach(() => { vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

describe('starter superseded by blank project', () => {
  it('does not rewrite a new workspace URL after an old starter resolves', async () => {
    let finish!: () => void;
    mocks.load.mockImplementation(() => {
      useProjectStore.getState().clearCurrentProject();
      return new Promise<void>((resolve) => { finish = resolve; });
    });
    const started = applyStarter('arduino-uno');
    await vi.waitFor(() => expect(mocks.load).toHaveBeenCalled());
    useProjectStore.getState().clearCurrentProject();
    window.history.replaceState(null, '', '/project/newer');
    finish();
    await started;
    expect(window.location.pathname).toBe('/project/newer');
  });
  it('still routes normally when the starter has not been superseded', async () => {
    mocks.load.mockImplementation(async () => { useProjectStore.getState().clearCurrentProject(); });
    window.history.replaceState(null, '', '/project/old');
    await applyStarter('arduino-uno');
    expect(window.location.pathname).toBe('/editor');
  });
});
