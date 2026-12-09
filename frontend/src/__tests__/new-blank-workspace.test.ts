/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { clearWorkspaceForStarter } from '../components/editor/NewProjectDialog';
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useProjectStore } from '../store/useProjectStore';

describe('blank workspace reset', () => {
  it('drops project identity before circuit mutations, and empties all files and circuit objects', () => {
    useProjectStore.getState().setCurrentProject({ id: 'saved', slug: 'saved', ownerUsername: 'owner', isPublic: false });
    useEditorStore.getState().createFileGroup('extra-files', [{ name: 'test.txt', content: 'unsaved' }]);
    const projectsDuringMutations: Array<string | null> = [];
    const off = useSimulatorStore.subscribe(() => projectsDuringMutations.push(useProjectStore.getState().currentProject?.id ?? null));
    try { clearWorkspaceForStarter(); } finally { off(); }
    const sim = useSimulatorStore.getState();
    const editor = useEditorStore.getState();
    expect(projectsDuringMutations.length).toBeGreaterThan(0);
    expect(projectsDuringMutations.every((id) => id === null)).toBe(true);
    expect(useProjectStore.getState().currentProject).toBeNull();
    expect(sim.boards).toEqual([]);
    expect(sim.components).toEqual([]);
    expect(sim.wires).toEqual([]);
    expect(editor.fileGroups).toEqual({});
    expect(editor.files).toEqual([]);
  });
});
