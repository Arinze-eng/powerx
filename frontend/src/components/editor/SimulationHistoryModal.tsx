import { useCallback, useEffect, useState } from 'react';
import type { BoardInstance, BoardKind } from '../../types/board';
import type { Component } from '../../types/components';
import type { Wire } from '../../types/wire';
import { simulationHistoryApi, type SimulationHistoryItem } from '../../lib/simulationHistoryApi';
import { useProjectStore } from '../../store/useProjectStore';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import './SimulationHistoryModal.css';

const PAGE_SIZE = 30;

type Props = { isOpen: boolean; onClose: () => void };

export function SimulationHistoryModal({ isOpen, onClose }: Props) {
  const [items, setItems] = useState<SimulationHistoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (offset: number, append: boolean) => {
    if (append) setLoadingMore(true);
    else {
      setLoading(true);
      setItems([]);
      setHasMore(false);
    }
    setError('');
    try {
      const result = await simulationHistoryApi.list(PAGE_SIZE, offset);
      setItems((previous) => (append ? [...previous, ...result.items] : result.items));
      setHasMore(result.hasMore);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load simulation history.');
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setTimeout(() => void load(0, false), 0);
    return () => window.clearTimeout(timer);
  }, [isOpen, load]);

  useEffect(() => {
    if (!isOpen) return;
    const refresh = () => void load(0, false);
    window.addEventListener('simulation-history-updated', refresh);
    return () => window.removeEventListener('simulation-history-updated', refresh);
  }, [isOpen, load]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const restore = async (item: SimulationHistoryItem) => {
    if (
      !window.confirm(
        `Restore “${item.name}”? This replaces the workspace currently open in the editor.`,
      )
    ) {
      return;
    }
    setRestoringId(item.id);
    setError('');
    try {
      const entry = await simulationHistoryApi.get(item.id);
      const snapshot = entry.snapshot;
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
      useProjectStore.getState().clearCurrentProject();
      useSimulatorStore.getState().loadProjectState({
        boards,
        fileGroups,
        components,
        wires,
        activeBoardId,
      });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not restore this simulation.');
    } finally {
      setRestoringId(null);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="simulation-history-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="simulation-history-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="simulation-history-title"
      >
        <header className="simulation-history-header">
          <div>
            <h2 id="simulation-history-title">Simulation history</h2>
            <p>Each run saves a private snapshot of your circuit and code.</p>
          </div>
          <button
            type="button"
            className="simulation-history-close"
            onClick={onClose}
            aria-label="Close history"
          >
            ×
          </button>
        </header>

        {error && (
          <p className="simulation-history-error" role="alert">
            {error}
          </p>
        )}
        {loading ? (
          <p className="simulation-history-empty">Loading your saved runs…</p>
        ) : items.length === 0 && !error ? (
          <p className="simulation-history-empty">
            No saved runs yet. Sign in and run a simulation to keep its history here.
          </p>
        ) : (
          <div className="simulation-history-list">
            {items.map((item) => (
              <article className="simulation-history-item" key={item.id}>
                <div className="simulation-history-meta">
                  <strong>{item.name}</strong>
                  <span>
                    {item.boardType} · {new Date(item.createdAt).toLocaleString()}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void restore(item)}
                  disabled={restoringId !== null}
                >
                  {restoringId === item.id ? 'Restoring…' : 'Restore'}
                </button>
              </article>
            ))}
          </div>
        )}

        {hasMore && !loading && (
          <button
            className="simulation-history-more"
            type="button"
            onClick={() => void load(items.length, true)}
            disabled={loadingMore}
          >
            {loadingMore ? 'Loading…' : 'Load older runs'}
          </button>
        )}
      </section>
    </div>
  );
}
