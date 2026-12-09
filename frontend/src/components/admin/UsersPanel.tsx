/**
 * Admin → Users. Backed by the same account table the existing system uses, so
 * this is a view over real production users, not a parallel list.
 *
 * Controls: search, block/unblock, last-seen, and reveal recovery code. A reveal
 * writes a row to `recovery_reveals`, so the audit trail records every look.
 */

import { useCallback, useEffect, useState } from 'react';
import { authApi, AuthError, type PublicUser } from '../../lib/authApi';
import { creditsApi } from '../../lib/creditsApi';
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
  credits: number;
  esp32CompileAccess: boolean;
  esp32CompileExpiresAt: string | null;
  /** Absent on a server that predates the bundled server-task entitlement. */
  serverTaskAccess?: boolean;
  serverTaskExpiresAt?: string | null;
};

/** Entitlement state per user, keyed by the name the API expects. */
type EntitlementFlags = {
  esp32_compile: { active: boolean; expiresAt: string | null };
  server_task: { active: boolean; expiresAt: string | null };
};

type AdminPayment = Awaited<ReturnType<typeof creditsApi.adminPayments>>['payments'][number];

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
  const [stats, setStats] = useState<{ total: number; blocked: number; active7: number } | null>(
    null,
  );
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [reveals, setReveals] = useState<
    { at: string | null; admin: string | null; user: string | null }[]
  >([]);
  const [payments, setPayments] = useState<AdminPayment[]>([]);
  const [grantAmounts, setGrantAmounts] = useState<Record<string, string>>({});
  // Live entitlement state per user. The users list only carries the two legacy
  // ESP32 fields, so this is what the server-task toggle reads after a grant.
  const [entitlements, setEntitlements] = useState<Record<string, EntitlementFlags>>({});
  const [notice, setNotice] = useState('');
  const [dailyFree, setDailyFree] = useState<string>('');
  const [dailyFreeSaved, setDailyFreeSaved] = useState<number | null>(null);
  const [dailyFreeBusy, setDailyFreeBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [r, paymentResult] = await Promise.all([
        authApi.adminUsers(search.trim()),
        creditsApi.adminPayments(),
      ]);
      setUsers(r.users);
      setStats(r.stats);
      setPayments(paymentResult.payments);
      // Entitlement flags: the users list is the source of truth, but a server
      // predating the server-task column sends neither field. Default them so
      // the row type stays honest and the toggles render as "locked".
      setEntitlements((prev) => {
        const next = { ...prev };
        for (const u of r.users) {
          next[u.id] = {
            esp32_compile: next[u.id]?.esp32_compile ?? {
              active: Boolean(u.esp32CompileAccess),
              expiresAt: u.esp32CompileExpiresAt ?? null,
            },
            server_task: next[u.id]?.server_task ?? {
              active: Boolean(u.serverTaskAccess),
              expiresAt: u.serverTaskExpiresAt ?? null,
            },
          };
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof AuthError ? err.message : 'Could not load users.');
    } finally {
      setLoading(false);
    }
  }, [search]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    void creditsApi
      .adminGetDailyFree()
      .then((r) => {
        setDailyFreeSaved(r.dailyFreeCredits);
        setDailyFree(String(r.dailyFreeCredits));
      })
      .catch(() => undefined);
  }, []);

  const saveDailyFree = async () => {
    const amount = Number(dailyFree);
    if (!Number.isInteger(amount) || amount < 0 || amount > 1000000) {
      setError('Daily free credits must be a whole number from 0 to 1,000,000.');
      return;
    }
    setDailyFreeBusy(true);
    setError('');
    setNotice('');
    try {
      const r = await creditsApi.adminSetDailyFree(amount);
      setDailyFreeSaved(r.dailyFreeCredits);
      setDailyFree(String(r.dailyFreeCredits));
      setNotice(
        `Every user now gets ${r.dailyFreeCredits.toLocaleString()} free credits per day (UTC).`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the daily free credits.');
    } finally {
      setDailyFreeBusy(false);
    }
  };

  useEffect(() => {
    void authApi
      .adminReveals()
      .then((r) => setReveals(r.reveals))
      .catch(() => undefined);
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
      setReveals((prev) => [
        { at: new Date().toISOString(), admin: viewer.email, user: u.email },
        ...prev,
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No recovery code stored for that user.');
    } finally {
      setBusyId(null);
    }
  };

  const grantCredits = async (u: AdminUser) => {
    const amount = Number(grantAmounts[u.id]);
    if (!Number.isInteger(amount) || amount <= 0) {
      setError('Enter a positive whole number of credits to grant.');
      return;
    }
    setBusyId(u.id);
    setError('');
    setNotice('');
    try {
      const result = await creditsApi.adminGrant(u.id, amount, 'Manual admin grant');
      setUsers((prev) => prev.map((x) => (x.id === u.id ? { ...x, credits: result.credits } : x)));
      setGrantAmounts((prev) => ({ ...prev, [u.id]: '' }));
      setNotice(`Granted ${amount.toLocaleString()} credits to ${u.email}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not grant credits.');
    } finally {
      setBusyId(null);
    }
  };

  const toggleEsp32Access = async (u: AdminUser) => {
    await toggleEntitlement(u, 'esp32_compile');
  };

  /**
   * Free grant/revoke of any entitlement. No payment is involved and no
   * credits are touched — this is the "give it to them anyway" switch.
   * The server returns the full entitlement set, so both toggles stay in sync
   * without re-fetching the whole user list.
   */
  const toggleEntitlement = async (
    u: AdminUser,
    entitlement: 'esp32_compile' | 'server_task',
  ) => {
    const isEsp32 = entitlement === 'esp32_compile';
    const flags = entitlements[u.id];
    const currentlyActive = isEsp32
      ? flags?.esp32_compile.active ?? u.esp32CompileAccess
      : flags?.server_task.active ?? Boolean(u.serverTaskAccess);
    const label = isEsp32 ? 'ESP32 compile access' : 'server-side task access';
    setBusyId(u.id);
    setError('');
    setNotice('');
    try {
      const result = currentlyActive
        ? await creditsApi.adminRevokeEntitlement(u.id, entitlement)
        : await creditsApi.adminGrantEntitlement(
            u.id,
            entitlement,
            `Manual admin free grant: ${entitlement}`,
          );
      const esp32 = result.entitlements?.esp32_compile;
      const server = result.entitlements?.server_task;
      setEntitlements((prev) => ({
        ...prev,
        [u.id]: {
          esp32_compile: { active: Boolean(esp32?.active), expiresAt: esp32?.expiresAt ?? null },
          server_task: { active: Boolean(server?.active), expiresAt: server?.expiresAt ?? null },
        },
      }));
      // Keep the legacy columns in step so other parts of the table agree.
      setUsers((prev) =>
        prev.map((x) =>
          x.id === u.id
            ? {
                ...x,
                esp32CompileAccess: Boolean(esp32?.active),
                esp32CompileExpiresAt: esp32?.expiresAt ?? null,
                serverTaskAccess: Boolean(server?.active),
                serverTaskExpiresAt: server?.expiresAt ?? null,
              }
            : x,
        ),
      );
      setNotice(
        currentlyActive
          ? `Revoked ${label} from ${u.email}.`
          : `Granted one month of free ${label} to ${u.email}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not update ${label}.`);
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
            {stats
              ? `${stats.total} accounts · ${stats.blocked} blocked · ${stats.active7} active in 7 days`
              : '…'}
          </p>
        </div>
        <div className="users-tools">
          <input
            placeholder="Search name, email or phone"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setLoading(true);
              setError('');
            }}
            maxLength={120}
          />
          <button
            type="button"
            className="users-btn"
            onClick={() => {
              setLoading(true);
              setError('');
              void load();
            }}
            disabled={loading}
          >
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </header>

      <div className="users-daily-free">
        <div>
          <h3>Daily free credits</h3>
          <p className="users-muted">
            Every user gets this many AI credits each UTC day. Unused free credits do not carry
            over. Paid credits are used after the free ones run out.
            {dailyFreeSaved !== null && ` Currently ${dailyFreeSaved.toLocaleString()} per day.`}
          </p>
        </div>
        <div className="users-tools">
          <input
            type="number"
            min="0"
            max="1000000"
            aria-label="Daily free credits per user"
            value={dailyFree}
            onChange={(e) => setDailyFree(e.target.value)}
          />
          <button
            type="button"
            className="users-btn"
            onClick={() => void saveDailyFree()}
            disabled={dailyFreeBusy || dailyFree === String(dailyFreeSaved ?? '')}
          >
            {dailyFreeBusy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>

      {error && <p className="users-error">{error}</p>}
      {notice && <p className="users-muted">{notice}</p>}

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
              <th>Credits</th>
              <th>ESP32 · 30 days</th>
              <th>Grant</th>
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
                  <span
                    className={`users-role users-role--${u.role === 'admin' ? 'admin' : 'user'}`}
                  >
                    {u.role}
                  </span>
                </td>
                <td title={u.lastSeen ?? ''}>{timeAgo(u.lastSeen)}</td>
                <td>{u.recoveryConfirmed ? 'confirmed' : 'pending'}</td>
                <td>{u.credits.toLocaleString()}</td>
                <td>
                  <div className="users-entitlements">
                    <button
                      type="button"
                      className="users-btn"
                      title="ESP32 compilation — free admin grant, no payment"
                      onClick={() => void toggleEsp32Access(u)}
                      disabled={busyId === u.id}
                    >
                      ESP32 ·{' '}
                      {(entitlements[u.id]?.esp32_compile.active ?? u.esp32CompileAccess)
                        ? 'Revoke'
                        : 'Grant'}
                    </button>
                    <div className="users-muted">
                      {(() => {
                        const exp =
                          entitlements[u.id]?.esp32_compile.expiresAt ?? u.esp32CompileExpiresAt;
                        const active =
                          entitlements[u.id]?.esp32_compile.active ?? u.esp32CompileAccess;
                        return active && exp
                          ? `until ${new Date(exp).toLocaleDateString()}`
                          : 'locked';
                      })()}
                    </div>
                    <button
                      type="button"
                      className="users-btn"
                      title="Server-side task processing — free admin grant, no payment"
                      onClick={() => void toggleEntitlement(u, 'server_task')}
                      disabled={busyId === u.id}
                    >
                      Server ·{' '}
                      {(entitlements[u.id]?.server_task.active ?? Boolean(u.serverTaskAccess))
                        ? 'Revoke'
                        : 'Grant'}
                    </button>
                    <div className="users-muted">
                      {(() => {
                        const exp =
                          entitlements[u.id]?.server_task.expiresAt ?? u.serverTaskExpiresAt;
                        const active =
                          entitlements[u.id]?.server_task.active ?? Boolean(u.serverTaskAccess);
                        return active && exp
                          ? `until ${new Date(exp).toLocaleDateString()}`
                          : 'locked';
                      })()}
                    </div>
                  </div>
                </td>
                <td className="users-actions">
                  <input
                    className="credits-grant-input"
                    aria-label={`Credits to grant to ${u.email}`}
                    type="number"
                    min="1"
                    max="1000000"
                    value={grantAmounts[u.id] ?? ''}
                    onChange={(e) =>
                      setGrantAmounts((prev) => ({ ...prev, [u.id]: e.target.value }))
                    }
                  />
                  <button
                    type="button"
                    className="users-btn"
                    onClick={() => void grantCredits(u)}
                    disabled={busyId === u.id}
                  >
                    Grant
                  </button>
                </td>
                <td className="users-actions">
                  <button
                    type="button"
                    className="users-btn"
                    onClick={() => void reveal(u)}
                    disabled={busyId === u.id}
                  >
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
                <td colSpan={10} className="users-empty">
                  No users match that search.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="users-payments">
        <h3>Flutterwave payments</h3>
        <p className="users-muted">
          Verified payments are matched to the account email and exact pack price. Unmatched
          payments are not credited automatically.
        </p>
        <div className="users-table-wrap">
          <table className="users-table">
            <thead>
              <tr>
                <th>Payer</th>
                <th>Account</th>
                <th>Amount</th>
                <th>Credits</th>
                <th>Status</th>
                <th>Transaction</th>
                <th>Received</th>
              </tr>
            </thead>
            <tbody>
              {payments.map((p) => (
                <tr key={p.transactionId}>
                  <td>{p.email || '—'}</td>
                  <td>{p.name || 'Unmatched'}</td>
                  <td>₦{p.amountNgn.toLocaleString('en-NG')}</td>
                  <td>{p.credits.toLocaleString()}</td>
                  <td>{p.status}</td>
                  <td>{p.transactionId}</td>
                  <td>{timeAgo(p.createdAt)}</td>
                </tr>
              ))}
              {payments.length === 0 && (
                <tr>
                  <td colSpan={7} className="users-empty">
                    No verified payments recorded yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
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
