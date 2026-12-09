/** Apply file-only server checkpoints without tearing down Monaco or the canvas. */
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import type { SimulationSnapshot } from './simulationHistoryApi';
import { buildSavePayload } from '../utils/projectPayload';

export function applyFileOnlyCheckpoint(snapshot: SimulationSnapshot): boolean {
  const current = buildSavePayload();
  const sim = useEditorStore.getState();
  // File-only means every persisted circuit structure is byte-for-byte equal.
  // Any doubt falls back to the validated full workspace loader.
  if (useSimulatorStore.getState().activeBoardId !== (snapshot.active_board_id ?? null) ||
      current.boards_json !== snapshot.boards_json || current.components_json !== snapshot.components_json ||
      current.wires_json !== snapshot.wires_json || !Array.isArray(snapshot.file_groups)) return false;
  const groupIds = new Set(snapshot.file_groups.map(group => group.groupId));
  if (groupIds.size !== snapshot.file_groups.length || snapshot.file_groups.some(group =>
      !sim.fileGroups[group.groupId] || new Set(group.files.map(file => file.name)).size !== group.files.length)) return false;
  useEditorStore.setState((state) => {
    const groups = { ...state.fileGroups };
    const activeIds = { ...state.activeGroupFileId };
    const openIds = { ...state.openGroupFileIds };
    for (const group of snapshot.file_groups!) {
      const old = groups[group.groupId];
      const files = group.files.map(file => {
        const previous = old.find(item => item.name === file.name);
        return previous
          ? { ...previous, content: file.content, modified: previous.modified || previous.content !== file.content }
          : { id: crypto.randomUUID(), name: file.name, content: file.content, modified: true };
      });
      const ids = new Set(files.map(file => file.id));
      groups[group.groupId] = files;
      const active = activeIds[group.groupId];
      activeIds[group.groupId] = ids.has(active) ? active : (files[0]?.id ?? '');
      openIds[group.groupId] = (openIds[group.groupId] ?? []).filter(id => ids.has(id));
      if (activeIds[group.groupId] && !openIds[group.groupId].includes(activeIds[group.groupId])) openIds[group.groupId].push(activeIds[group.groupId]);
    }
    const activeGroupId = state.activeGroupId;
    return { fileGroups: groups, activeGroupFileId: activeIds, openGroupFileIds: openIds,
      files: groups[activeGroupId] ?? state.files,
      activeFileId: activeIds[activeGroupId] ?? state.activeFileId,
      openFileIds: openIds[activeGroupId] ?? state.openFileIds,
      codeChangedSinceLastCompile: true };
  });
  return true;
}
