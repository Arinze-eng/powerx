// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerProBoards } from '../lib/proBoardRegistry';
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import type { BoardInstance, BoardKind } from '../types/board';
import { DEFAULT_ESP32_OPTIONS } from '../types/boardOptions';
import { buildSavePayload } from '../utils/projectPayload';
import { snapshotToWorkspacePayload } from '../utils/simulationSnapshot';
import { compileOptionsForBoard } from '../utils/boardCompile';

const kind = 'workspace-manifest-seed-test';
registerProBoards([
  {
    kind,
    label: 'Manifest seed test',
    fqbn: null,
    description: 'test board',
    tag: 'manifest-seed-test',
    size: { w: 100, h: 100 },
    supportsMicroPython: true,
    defaultLibraries: ['Vendor Library'],
  },
]);

const board = (id: string, extra: Partial<BoardInstance> = {}): BoardInstance => ({
  id,
  boardKind: kind as BoardKind,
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
const load = (boards: BoardInstance[]) =>
  useSimulatorStore.getState().loadProjectState({
    boards,
    fileGroups: Object.fromEntries(
      boards.map((b) => [b.activeFileGroupId, [{ name: 'sketch.ino', content: `// ${b.id}` }]]),
    ),
    components: [
      { id: 'r1', metadataId: 'resistor', x: 100, y: 120, properties: { value: '220' } },
    ],
    wires: [
      {
        id: 'w1',
        start: { componentId: 'empty', pinName: '1', x: 0, y: 0 },
        end: { componentId: 'r1', pinName: '1', x: 0, y: 0 },
        waypoints: [],
        color: '#123456',
      },
    ],
    activeBoardId: 'empty',
  });

beforeEach(() =>
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1),
  ),
);
afterEach(() => vi.unstubAllGlobals());

describe('workspace manifest fidelity', () => {
  it('round-trips absent, empty and nonempty manifests through an actual checkpoint', () => {
    const options = {
      ...DEFAULT_ESP32_OPTIONS,
      eventsRunOnCore: 0 as const,
      eraseFlashOnUpload: false,
    };
    const boards = [
      board('legacy'),
      board('empty', { libraries: [], boardOptions: options, spiffsFiles: [], sdFiles: [] }),
      board('declared', { libraries: ['Library A', 'Library B'] }),
    ];
    load(boards);
    let state = useSimulatorStore.getState();
    expect(state.boards.map((b) => b.libraries)).toEqual([
      undefined,
      [],
      ['Library A', 'Library B'],
    ]);
    // Even a saved Arduino mode must override this kind's MicroPython seed.
    expect(state.boards.map((b) => b.languageMode)).toEqual(['arduino', 'arduino', 'arduino']);
    expect(compileOptionsForBoard(state.boards[1]).libraries).toEqual([]);
    const saved = buildSavePayload({ name: 'workspace' });
    const serialized = JSON.parse(saved.boards_json!);
    expect(Object.hasOwn(serialized[0], 'libraries')).toBe(false);
    expect(serialized[1].libraries).toEqual([]);
    expect(serialized[2].libraries).toEqual(['Library A', 'Library B']);
    expect(serialized[1]).toMatchObject({ boardOptions: options, spiffsFiles: [], sdFiles: [] });

    const checkpoint = snapshotToWorkspacePayload({ ...saved, active_board_id: 'empty' });
    load([board('other')]);
    useSimulatorStore.getState().loadProjectState({
      ...checkpoint,
      components: checkpoint.components as unknown as Parameters<
        ReturnType<typeof useSimulatorStore.getState>['loadProjectState']
      >[0]['components'],
    });
    state = useSimulatorStore.getState();
    expect(state.boards.map((b) => b.libraries)).toEqual([
      undefined,
      [],
      ['Library A', 'Library B'],
    ]);
    expect(state.boards[1]).toMatchObject({
      boardOptions: options,
      spiffsFiles: [],
      sdFiles: [],
      languageMode: 'arduino',
    });
    expect(state.activeBoardId).toBe('empty');
    expect(state.components).toMatchObject([{ id: 'r1', properties: { value: '220' } }]);
    expect(state.wires).toMatchObject([
      { id: 'w1', start: { componentId: 'empty' }, end: { componentId: 'r1' } },
    ]);
    expect(
      useEditorStore
        .getState()
        .getGroupFiles('group-empty')
        .map(({ name, content }) => ({ name, content })),
    ).toEqual([{ name: 'sketch.ino', content: '// empty' }]);
    expect(JSON.parse(buildSavePayload().boards_json!)).toEqual(serialized);
  });

  it.each([null, 'Library A', {}, [1], ['good', 3]].map((value) => [value]))(
    'rejects malformed manifest %j before altering the current workspace',
    (invalid) => {
      load([board('empty', { libraries: [] })]);
      const before = buildSavePayload();
      const incoming = board('bad', { libraries: invalid as BoardInstance['libraries'] });
      expect(() => load([board('first'), incoming])).toThrow(/Invalid library manifest/);
      expect(buildSavePayload()).toEqual(before);
      expect(useSimulatorStore.getState().activeBoardId).toBe('empty');
    },
  );

  it('continues to seed newly placed boards without changing legacy absent manifests on load', () => {
    load([board('legacy')]);
    expect(useSimulatorStore.getState().boards[0].libraries).toBeUndefined();
    const id = useSimulatorStore.getState().addBoard(kind as BoardKind, 0, 0, 'fresh');
    expect(useSimulatorStore.getState().boards.find((b) => b.id === id)?.libraries).toEqual([
      'Vendor Library',
    ]);
  });
});
