// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildLoadPayload } from '../pages/ProjectByIdPage';
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import type { BoardInstance } from '../types/board';
import { buildSavePayload } from '../utils/projectPayload';

const board = (id: string, extra: Partial<BoardInstance> = {}): BoardInstance => ({
  id,
  boardKind: 'arduino-uno',
  x: 30,
  y: 40,
  running: false,
  compiledProgram: null,
  serialOutput: '',
  serialBaudRate: 0,
  serialMonitorOpen: false,
  activeFileGroupId: `group-${id}`,
  languageMode: 'arduino',
  ...extra,
});

const load = (
  boards: BoardInstance[],
  fileGroups: Record<string, { name: string; content: string }[]> = {},
  components: Parameters<
    ReturnType<typeof useSimulatorStore.getState>['loadProjectState']
  >[0]['components'] = [],
  wires: Parameters<
    ReturnType<typeof useSimulatorStore.getState>['loadProjectState']
  >[0]['wires'] = [],
  activeBoardId: string | null = boards[0]?.id ?? null,
) => {
  useSimulatorStore
    .getState()
    .loadProjectState({ boards, fileGroups, components, wires, activeBoardId });
};

beforeEach(() => {
  // Position calculation normally runs after canvas elements mount.
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe('project restore: board file groups and scale', () => {
  it('round-trips distinct non-default groups and switches the editor to the saved active board', () => {
    const boards = [
      board('first', { activeFileGroupId: 'source-one' }),
      board('second', { activeFileGroupId: 'source-two' }),
    ];
    const fileGroups = {
      'source-one': [{ name: 'first.ino', content: '// first circuit' }],
      'source-two': [{ name: 'second.ino', content: '// background circuit' }],
    };
    load(boards, fileGroups, [], [], 'second');
    const saved = buildSavePayload({ name: 'circuit' });
    // Exercise the real saved-project parser, then restore into a different workspace.
    const parsed = buildLoadPayload(saved as never);
    parsed.activeBoardId = 'second';
    load([board('other')]);
    useSimulatorStore.getState().loadProjectState(parsed);

    const sim = useSimulatorStore.getState();
    const editor = useEditorStore.getState();
    expect(sim.boards.map((b) => b.activeFileGroupId)).toEqual(['source-one', 'source-two']);
    expect(sim.activeBoardId).toBe('second');
    expect(editor.activeGroupId).toBe('source-two');
    expect(editor.files.map(({ name, content }) => ({ name, content }))).toEqual(
      fileGroups['source-two'],
    );
    expect(
      editor.getGroupFiles('source-one').map(({ name, content }) => ({ name, content })),
    ).toEqual(fileGroups['source-one']);
    sim.setActiveBoardId('first');
    expect(useEditorStore.getState().files[0].content).toBe('// first circuit');
    expect(buildSavePayload().file_groups).toEqual([
      { groupId: 'source-one', files: fileGroups['source-one'] },
      { groupId: 'source-two', files: fileGroups['source-two'] },
    ]);
  });

  it('uses the generated group for older saves with no group id', () => {
    const legacy = { ...board('legacy'), activeFileGroupId: undefined } as unknown as BoardInstance;
    load([legacy], { 'group-legacy': [{ name: 'sketch.ino', content: '// legacy' }] });
    expect(useSimulatorStore.getState().boards[0].activeFileGroupId).toBe('group-legacy');
    expect(useEditorStore.getState().files[0].content).toBe('// legacy');
  });

  it('restores unseated scale from an existing saved payload and normalizes invalid values', () => {
    load([
      board('scaled', { scale: 0.7 }),
      board('clamped', { scale: 9 }),
      board('invalid', { scale: -2 }),
    ]);
    const boards = useSimulatorStore.getState().boards;
    expect(boards.map((b) => b.scale)).toEqual([0.7, 2, undefined]);
    expect(boards.every((b) => !b.seatedOn)).toBe(true);
  });

  it('restores a seated scale but clears the seat and scale when its breadboard is missing', () => {
    const seated = board('seated', { seatedOn: 'bb', scale: 0.75 });
    const bb = { id: 'bb', metadataId: 'breadboard', x: 0, y: 0, properties: {} };
    const wire = {
      id: 'seat-wire',
      bb: true,
      start: { componentId: 'seated', pinName: '1', x: 0, y: 0 },
      end: { componentId: 'bb', pinName: '1t.a', x: 0, y: 0 },
      waypoints: [],
      color: '#000000',
    };
    load([seated], {}, [bb], [wire]);
    expect(useSimulatorStore.getState().boards[0]).toMatchObject({ seatedOn: 'bb', scale: 0.75 });
    expect(useSimulatorStore.getState().wires).toHaveLength(1);
    load([seated], {}, [], [wire]);
    expect(useSimulatorStore.getState().boards[0].seatedOn).toBeUndefined();
    expect(useSimulatorStore.getState().boards[0].scale).toBeUndefined();
    expect(useSimulatorStore.getState().wires).toHaveLength(0);
  });
});
