/**
 * Admin → Users. Backed by the same account table the existing system uses, so
 * this is a view over real production users, not a parallel list.
 *
 * Controls: search, block/unblock, last-seen, and reveal recovery code. A reveal
 * writes a row to `recovery_reveals`, so the audit trail records every look.
 */

import { useCallback, useEffect, useState } from 'react';
import { authApi, AuthError, type PublicUser } from '../../lib/authApi';
import './UsersPanel.css';

type AdminUser = {
  id: string;
  name: string;
  phone: string;
  email: string;
  role: string;
  blocked: boolean;
  lastSeen: string | null;
  createdAt: string | null;
  recoveryConfirmed: boolean;
};

function timeAgo(iso: string | null): string {
  if (!iso) return 'never';
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '—';
  const mins = Math.floor((Date.now() - then) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function UsersPanel({ viewer }: { viewer: PublicUser }) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [stats, setStats] = useState<{ total: number; blocked: number; active7: number } | null>(null);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [reveals, setReveals] = useState<{ at: string | null; admin: string | null; user: string | null }[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const r = await authApi.adminUsers(search.trim());
      setUsers(r.users);
      setStats(r.stats);
    } catch (err) {
      setError(err instanceof AuthError ? err.message : 'Could not load users.');
    } finally {
      setLoading(false);
    }
  }, [search]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void authApi.adminReveals().then((r) => setReveals(r.reveals)).catch(() => undefined);
  }, []);

  const toggleBlock = async (u: AdminUser) => {
    setBusyId(u.id);
    setError('');
    try {
      const r = await authApi.adminSetBlocked(u.id, !u.blocked);
      setUsers((prev) => prev.map((x) => (x.id === r.id ? { ...x, blocked: r.blocked } : x)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update that user.');
    } finally {
      setBusyId(null);
    }
  };

  const reveal = async (u: AdminUser) => {
    if (revealed[u.id]) {
      setRevealed((prev) => {
        const next = { ...prev };
        delete next[u.id];
        return next;
      });
      return;
    }
    setBusyId(u.id);
    setError('');
    try {
      const r = await authApi.adminRecoveryCode(u.id);
      setRevealed((prev) => ({ ...prev, [u.id]: r.code }));
      setReveals((prev) => [{ at: new Date().toISOString(), admin: viewer.email, user: u.email }, ...prev]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No recovery code stored for that user.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="users-panel">
      <header className="users-head">
        <div>
          <h2>Users</h2>
          <p className="users-muted">
            {stats ? `${stats.total} accounts · ${stats.blocked} blocked · ${stats.active7} active in 7 days` : '…'}
          </p>
        </div>
        <div className="users-tools">
          <input
            placeholder="Search name, email or phone"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            maxLength={120}
          />
          <button type="button" className="users-btn" onClick={() => void load()} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </header>

      {error && <p className="users-error">{error}</p>}

      <div className="users-table-wrap">
        <table className="users-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Role</th>
              <th>Last seen</th>
              <th>Recovery</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className={u.blocked ? 'is-blocked' : ''}>
                <td>{u.name}</td>
                <td className="users-email">
                  {u.email}
                  {revealed[u.id] && <div className="users-reveal">{revealed[u.id]}</div>}
                </td>
                <td>{u.phone || '—'}</td>
                <td>
                  <span className={`users-role users-role--${u.role === 'admin' ? 'admin' : 'user'}`}>{u.role}</span>
                </td>
                <td title={u.lastSeen ?? ''}>{timeAgo(u.lastSeen)}</td>
                <td>{u.recoveryConfirmed ? 'confirmed' : 'pending'}</td>
                <td className="users-actions">
                  <button type="button" className="users-btn" onClick={() => void reveal(u)} disabled={busyId === u.id}>
                    {revealed[u.id] ? 'Hide code' : 'Reveal code'}
                  </button>
                  <button
                    type="button"
                    className={`users-btn ${u.blocked ? 'users-btn--unblock' : 'users-btn--block'}`}
                    onClick={() => void toggleBlock(u)}
                    disabled={busyId === u.id || (u.id === viewer.id && !u.blocked)}
                  >
                    {u.blocked ? 'Unblock' : 'Block'}
                  </button>
                </td>
              </tr>
            ))}
            {!loading && users.length === 0 && (
              <tr>
                <td colSpan={7} className="users-empty">
                  No users match that search.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {reveals.length > 0 && (
        <details className="users-audit">
          <summary>Recovery-code audit ({reveals.length} recent)</summary>
          <ul>
            {reveals.slice(0, 15).map((r, i) => (
              <li key={i}>
                {r.admin ?? 'unknown'} viewed {r.user ?? 'a user'} · {timeAgo(r.at)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

export default UsersPanel;