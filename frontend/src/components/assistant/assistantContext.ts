/**
 * Builds the `project` context the assistant sees: the whole open project
 * (files, board, parts, wires, serial, last compile). The backend renders it
 * through its own context source registry (backend/app/ai/context.py), so the
 * shape here must match `render_project` there.
 */

import { useEditorStore } from '../../store/useEditorStore';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { useCompileProgressStore } from '../../store/useCompileProgressStore';
import { useCompileLogsStore } from '../../store/useCompileLogsStore';
import { fqbnForLanguage } from '../../types/board';

const SERIAL_TAIL_CHARS = 2000;
const ERRORS_CAP = 15;

export interface LastCompile {
  boardId: string;
  success: boolean;
  errors: string[];
  finishedAt: number;
}

let lastCompile: LastCompile | null = null;
const recordedFinishes = new Map<string, object>();

/** Compile error lines logged at or after `since` (epoch ms). */
export function compileErrorsSince(since: number, boardId?: string): string[] {
  const out: string[] = [];
  for (const log of useCompileLogsStore.getState().logs) {
    if (log.type !== 'error') continue;
    if (boardId && log.target?.id !== boardId) continue;
    const at = new Date(log.timestamp).getTime();
    if (Number.isFinite(at) && at < since) continue;
    out.push(String(log.message).slice(0, 500));
    if (out.length >= ERRORS_CAP) break;
  }
  return out;
}

export function getLastCompile(): LastCompile | null {
  return lastCompile;
}

// Track the outcome of every finished compile, whoever started it (toolbar
// button, menu, the assistant). Track the finished entry object rather than
// its timestamp: two builds can start in the same millisecond.
useCompileProgressStore.subscribe((state) => {
  for (const entry of Object.values(state.entries)) {
    if (entry.outcome === null) continue;
    if (recordedFinishes.get(entry.boardId) === entry) continue;
    recordedFinishes.set(entry.boardId, entry);
    lastCompile = {
      boardId: entry.boardId,
      success: entry.outcome === 'success',
      errors: entry.outcome === 'success' ? [] : compileErrorsSince(entry.startedAt, entry.boardId),
      finishedAt: Date.now(),
    };
  }
});

export interface ProjectContext {
  project: {
    files: { path: string; content: string }[];
    activeFile: string | null;
    boards: { id: string; name?: string; kind: string; fqbn: string | null; language: string }[];
    components: { id: string; type: string; x: number; y: number; properties: Record<string, unknown> }[];
    wires: {
      id: string;
      from: { componentId: string; pinName: string };
      to: { componentId: string; pinName: string };
    }[];
    simulation: { running: boolean };
    serial: string;
    lastCompile: { success: boolean; errors: string[] } | null;
  };
}

export function buildProjectContext(): ProjectContext {
  const editor = useEditorStore.getState();
  const sim = useSimulatorStore.getState();

  const files = editor.files.map((f) => ({ path: f.name, content: f.content }));
  const activeFile = editor.files.find((f) => f.id === editor.activeFileId)?.name ?? null;

  const boards = sim.boards.map((b) => ({
    id: b.id,
    ...(b.name ? { name: b.name } : {}),
    kind: b.boardKind,
    fqbn: fqbnForLanguage(b.boardKind, b.languageMode),
    language: b.languageMode ?? 'arduino',
  }));

  const components = sim.components.map((c) => ({
    id: c.id,
    type: c.metadataId,
    x: c.x,
    y: c.y,
    properties: c.properties,
  }));

  // Breadboard seat wires (`bb`) are one per header pad and carry no
  // information the model needs; leave them out to keep the context small.
  const wires = sim.wires
    .filter((w) => !w.bb)
    .map((w) => ({
      id: w.id,
      from: { componentId: w.start.componentId, pinName: w.start.pinName },
      to: { componentId: w.end.componentId, pinName: w.end.pinName },
    }));

  const last = getLastCompile();

  return {
    project: {
      files,
      activeFile,
      boards,
      components,
      wires,
      simulation: { running: sim.running },
      serial: sim.serialOutput.slice(-SERIAL_TAIL_CHARS),
      lastCompile:
        last && last.boardId === sim.activeBoardId
          ? { success: last.success, errors: last.errors }
          : null,
    },
  };
}
