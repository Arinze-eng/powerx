/**
 * Turn a saved simulation-history snapshot back into a workspace payload.
 *
 * A snapshot is written by EditorToolbar.saveSimulationHistory (buildSavePayload
 * plus active_board_id). This is the inverse: the payload it returns is what
 * useSimulatorStore.loadProjectState takes.
 */

import type { BoardInstance, BoardKind } from '../types/board';
import type { Component } from '../types/components';
import type { Wire } from '../types/wire';
import type { SimulationSnapshot } from '../lib/simulationHistoryApi';
import type { ChatMessage } from '../lib/aiApi';

export interface WorkspacePayload {
  boards: BoardInstance[];
  fileGroups: Record<string, { name: string; content: string }[]>;
  components: Component[];
  wires: Wire[];
  activeBoardId: string | null;
  aiHistory: ChatMessage[];
}

export function snapshotToWorkspacePayload(snapshot: SimulationSnapshot): WorkspacePayload {
  let storedBoards: (Partial<BoardInstance> & { id: string; boardKind: string })[] = [];
  let components: Component[] = [];
  let wires: Wire[] = [];
  try {
    const parsed = JSON.parse(snapshot.boards_json ?? '[]');
    if (Array.isArray(parsed)) storedBoards = parsed;
  } catch {
    storedBoards = [];
  }
  try {
    const parsed = JSON.parse(snapshot.components_json || '[]');
    if (Array.isArray(parsed)) components = parsed as Component[];
  } catch {
    components = [];
  }
  try {
    const parsed = JSON.parse(snapshot.wires_json || '[]');
    if (Array.isArray(parsed)) wires = parsed as Wire[];
  } catch {
    wires = [];
  }

  const boards = storedBoards.map((board) => ({
    ...board,
    boardKind: board.boardKind as BoardKind,
    x: board.x ?? 50,
    y: board.y ?? 50,
    running: false,
    compiledProgram: null,
    serialOutput: '',
    serialBaudRate: board.serialBaudRate ?? 0,
    serialMonitorOpen: false,
    activeFileGroupId: board.activeFileGroupId ?? `group-${board.id}`,
    languageMode: board.languageMode ?? 'arduino',
  })) as BoardInstance[];

  const fileGroups: Record<string, { name: string; content: string }[]> = {};
  for (const group of snapshot.file_groups ?? []) {
    fileGroups[group.groupId] = group.files.map((file) => ({ ...file }));
  }
  for (const board of boards) {
    if (!fileGroups[board.activeFileGroupId]?.length) {
      fileGroups[board.activeFileGroupId] = (
        snapshot.files?.length
          ? snapshot.files
          : snapshot.code
            ? [{ name: 'sketch.ino', content: snapshot.code }]
            : [{ name: 'sketch.ino', content: '' }]
      ).map((file) => ({ ...file }));
    }
  }

  const activeBoardId =
    snapshot.active_board_id && boards.some((board) => board.id === snapshot.active_board_id)
      ? snapshot.active_board_id
      : (boards[0]?.id ?? null);

  return {
    boards,
    fileGroups,
    components,
    wires,
    activeBoardId,
    aiHistory: snapshot.ai_history ?? [],
  };
}
