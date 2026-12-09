/** @vitest-environment jsdom */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  id: 'old', version: 1, get: vi.fn(), load: vi.fn(), setProject: vi.fn(), clear: vi.fn(),
}));
vi.mock('react-router-dom', () => ({ useParams: () => ({ id: mocks.id }), useNavigate: () => vi.fn() }));
vi.mock('../services/projectService', () => ({ getProjectById: mocks.get }));
vi.mock('../store/useSimulatorStore', () => ({ useSimulatorStore: (select: (state: unknown) => unknown) => select({ loadProjectState: mocks.load }) }));
vi.mock('../store/useProjectStore', () => ({ useProjectStore: Object.assign(
  (select: (state: unknown) => unknown) => select({ setCurrentProject: mocks.setProject, clearCurrentProject: mocks.clear, currentProject: null }),
  { getState: () => ({ workspaceVersion: mocks.version }) },
) }));
vi.mock('../utils/useSEO', () => ({ useSEO: vi.fn() }));
vi.mock('../pages/EditorPage', () => ({ EditorPage: () => createElement('div', null, 'editor') }));
import { ProjectByIdPage } from '../pages/ProjectByIdPage';

const project = { id: 'old', slug: 'old', owner_username: 'owner', is_public: false, board_type: 'arduino-uno', files: [], code: '', components_json: '[]', wires_json: '[]' };
let root: Root;
let container: HTMLDivElement;
let resolve!: (value: typeof project) => void;
let reject!: (reason: unknown) => void;
beforeEach(async () => {
  vi.clearAllMocks(); mocks.id = 'old'; mocks.version = 1;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.get.mockReturnValue(new Promise((yes, no) => { resolve = yes; reject = no; }));
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  await act(async () => { root.render(createElement(ProjectByIdPage)); });
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
describe('project route async loading', () => {
  it('still loads a current request', async () => {
    await act(async () => { resolve(project); });
    expect(mocks.load).toHaveBeenCalledOnce();
    expect(mocks.setProject).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('editor');
  });
  it('ignores success after a workspace replacement', async () => {
    mocks.version++;
    await act(async () => { resolve(project); });
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.setProject).not.toHaveBeenCalled();
  });
  it('ignores failure after a workspace replacement', async () => {
    mocks.version++;
    await act(async () => { reject({ response: { status: 404 } }); });
    expect(mocks.clear).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Project not found');
  });
  it('reports an apply error even if loading advanced the workspace version', async () => {
    mocks.load.mockImplementationOnce(() => {
      mocks.version++;
      throw new Error('bad project state');
    });
    await act(async () => { resolve(project); });
    expect(container.textContent).toContain('Failed to load project.');
    expect(mocks.clear).toHaveBeenCalledOnce();
    expect(mocks.setProject).not.toHaveBeenCalled();
  });
  it('reports a current fetch error', async () => {
    await act(async () => { reject({ response: { status: 403 } }); });
    expect(container.textContent).toContain('This project is private.');
    expect(mocks.clear).toHaveBeenCalledOnce();
  });
  it('ignores a late response after unmount', async () => {
    await act(async () => { root.unmount(); });
    root = createRoot(container);
    await act(async () => { resolve(project); });
    expect(mocks.load).not.toHaveBeenCalled();
  });
});
