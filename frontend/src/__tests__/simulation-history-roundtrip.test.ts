// @vitest-environment jsdom
/**
 * Simulation history must bring a run back exactly.
 *
 * A run writes a snapshot (buildSavePayload + active_board_id) to history. The
 * server stores it as JSON. Restoring it must rebuild the same workspace the
 * user had when they ran: every board with its per-board state, every file of
 * every board's group (and chip program groups), the components and wires, and
 * which board was active.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useEditorStore } from '../store/useEditorStore';
import { useProjectStore } from '../store/useProjectStore';
import { buildSavePayload } from '../utils/projectPayload';
import { snapshotToWorkspacePayload } from '../utils/simulationSnapshot';
import type { SimulationSnapshot } from '../lib/simulationHistoryApi';
import type { Component } from '../types/components';
import type { Wire } from '../types/wire';
import { useAssistantHistoryStore } from '../store/useAssistantHistoryStore';

/** Save as EditorToolbar does, then pass through the server's JSON storage. */
function takeSnapshot(): SimulationSnapshot {
  const sim = useSimulatorStore.getState();
  const payload = buildSavePayload({ name: 'run', isPublic: false });
  const live: SimulationSnapshot = { ...payload, active_board_id: sim.activeBoardId };
  return JSON.parse(JSON.stringify(live)) as SimulationSnapshot;
}

/** Apply a restored payload the way SimulationHistoryModal does. */
function restore(snapshot: SimulationSnapshot) {
  const payload = snapshotToWorkspacePayload(snapshot);
  useProjectStore.getState().clearCurrentProject();
  useSimulatorStore.getState().loadProjectState({
    boards: payload.boards,
    fileGroups: payload.fileGroups,
    // The store's loadProjectState types components with a Component that
    // does not match types/components (pre-existing); the runtime shape is the same.
    components: payload.components as never,
    wires: payload.wires,
    activeBoardId: payload.activeBoardId,
  });
}

function groupsOf(boardIds: string[]) {
  const sim = useSimulatorStore.getState();
  const editor = useEditorStore.getState();
  return Object.fromEntries(
    sim.boards
      .filter((b) => boardIds.includes(b.id))
      .map((b) => [
        b.id,
        (editor.fileGroups[b.activeFileGroupId] ?? []).map((f) => [f.name, f.content]),
      ]),
  );
}

describe('simulation history round trip', () => {
  beforeEach(() => {
    useSimulatorStore.setState({ components: [], wires: [] });
    useAssistantHistoryStore.getState().clearHistory();
  });

  it('restores code, circuit and the active board after a run', () => {
    const sim = useSimulatorStore.getState();
    const uno = sim.boards[0];
    const second = sim.addBoard('esp32', 400, 60, 'esp-main');
    useSimulatorStore.getState().setActiveBoardId(second);

    const unoGroup = useEditorStore.getState().fileGroups[uno.activeFileGroupId];
    expect(unoGroup).toBeDefined();
    const espGroup = `group-${second}`;
    useEditorStore.getState().replaceFileGroups({
      [uno.activeFileGroupId]: [{ name: 'sketch.ino', content: 'void setup() { /*uno*/ }' }],
      [espGroup]: [
        { name: 'sketch.ino', content: 'void setup() { /*esp*/ }' },
        { name: 'util.h', content: '#define X 1' },
      ],
    });
    const comps: Component[] = [
      { id: 'r1', type: 'resistor', x: 10, y: 20, properties: { value: 220 } },
    ];
    const wires: Wire[] = [
      {
        id: 'w1',
        start: { componentId: 'esp-main', pinName: '2', x: 0, y: 0 },
        end: { componentId: 'r1', pinName: '1', x: 0, y: 0 },
        waypoints: [],
        color: '#f00',
      } as Wire,
    ];
    useSimulatorStore.getState().setComponents(comps as never);
    useSimulatorStore.getState().setWires(wires);

    const snapshot = takeSnapshot();

    // The user refreshes: the workspace is gone, the history entry is not.
    useSimulatorStore.setState({ components: [], wires: [] });
    useSimulatorStore.getState().loadProjectState({
      boards: [],
      fileGroups: {},
      components: [],
      wires: [],
      activeBoardId: null,
    });

    restore(snapshot);

    const after = useSimulatorStore.getState();
    expect(after.boards.map((b) => [b.id, b.boardKind])).toEqual([
      [uno.id, uno.boardKind],
      ['esp-main', 'esp32'],
    ]);
    expect(after.activeBoardId).toBe('esp-main');
    expect(after.components.map((c) => c.id)).toEqual(['r1']);
    expect(after.wires.map((w) => w.id)).toEqual(['w1']);
    expect(groupsOf(['esp-main'])).toEqual({
      'esp-main': [
        ['sketch.ino', 'void setup() { /*esp*/ }'],
        ['util.h', '#define X 1'],
      ],
    });
    expect(groupsOf([uno.id])).toEqual({
      [uno.id]: [['sketch.ino', 'void setup() { /*uno*/ }']],
    });
  });

  it('keeps per-board state that rides in boards_json', () => {
    const sim = useSimulatorStore.getState();
    const uno = sim.boards[0];
    useSimulatorStore.getState().updateBoard(uno.id, {
      rotation: 90,
      libraries: ['Servo'],
    } as never);

    const snapshot = takeSnapshot();
    restore(snapshot);

    const board = useSimulatorStore.getState().boards.find((b) => b.id === uno.id)!;
    expect(board.libraries).toEqual(['Servo']);
    expect(board.rotation).toBe(90);
  });

  it('restores the AI transcript with the simulation workspace', () => {
    const snapshot = takeSnapshot();
    snapshot.ai_history = [
      { role: 'user', content: 'Build a regulated power circuit.' },
      { role: 'assistant', content: 'I placed the power components and checked the circuit.' },
    ];

    const payload = snapshotToWorkspacePayload(snapshot);
    useAssistantHistoryStore.getState().setHistory(payload.aiHistory);

    expect(useAssistantHistoryStore.getState().history).toEqual(snapshot.ai_history);
  });
});
