import { useCallback, useEffect, useState } from 'react';
import { simulationHistoryApi, type SimulationHistoryItem } from '../../lib/simulationHistoryApi';
import { useProjectStore } from '../../store/useProjectStore';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { snapshotToWorkspacePayload } from '../../utils/simulationSnapshot';
import { useAssistantHistoryStore } from '../../store/useAssistantHistoryStore';
import './SimulationHistoryModal.css';

const PAGE_SIZE = 30;

type Props = { isOpen: boolean; onClose: () => void };

export function SimulationHistoryModal({ isOpen, onClose }: Props) {
  const [items, setItems] = useState<SimulationHistoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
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
      const payload = snapshotToWorkspacePayload(entry.snapshot);
      useProjectStore.getState().clearCurrentProject();
      useSimulatorStore.getState().loadProjectState(payload);
      useAssistantHistoryStore.getState().setHistory(payload.aiHistory);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not restore this simulation.');
    } finally {
      setRestoringId(null);
    }
  };

  const remove = async (item: SimulationHistoryItem) => {
    if (!window.confirm(`Delete “${item.name}” from simulation history? This cannot be undone.`)) return;
    setDeletingId(item.id);
    setError('');
    try {
      await simulationHistoryApi.delete(item.id);
      setItems((previous) => previous.filter((entry) => entry.id !== item.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not delete this simulation.');
    } finally {
      setDeletingId(null);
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
            <p>Each run saves your private circuit, code, and AI conversation so you can continue later.</p>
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
                  disabled={restoringId !== null || deletingId !== null}
                >
                  {restoringId === item.id ? 'Restoring…' : 'Restore'}
                </button>
                <button
                  type="button"
                  className="simulation-history-delete"
                  onClick={() => void remove(item)}
                  disabled={restoringId !== null || deletingId !== null}
                  aria-label={`Delete ${item.name}`}
                >
                  {deletingId === item.id ? 'Deleting…' : 'Delete'}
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
