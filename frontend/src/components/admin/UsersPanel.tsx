/**
 * Admin → Users. Backed by the same account table the existing system uses, so
 * this is a view over real production users, not a parallel list.
 *
 * Controls: search, block/unblock, last-seen, and reveal recovery code. A reveal
 * writes a row to `recovery_reveals`, so the audit trail records every look.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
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
  const [bulkBusy, setBulkBusy] = useState(false);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [reveals, setReveals] = useState<
    { at: string | null; admin: string | null; user: string | null }[]
  >([]);
  const [payments, setPayments] = useState<AdminPayment[]>([]);
  const [grantAmounts, setGrantAmounts] = useState<Record<string, string>>({});
  const loadSequence = useRef(0);
  const entitlementRevisions = useRef<Record<string, number>>({});
  const [notice, setNotice] = useState('');
  const [dailyFree, setDailyFree] = useState<string>('');
  const [dailyFreeSaved, setDailyFreeSaved] = useState<number | null>(null);
  const [dailyFreeBusy, setDailyFreeBusy] = useState(false);

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    const revisions = { ...entitlementRevisions.current };
    try {
      // Payment history is independent of the access state. Do not leave the
      // table stale after a successful bulk action just because payments fail.
      void creditsApi.adminPayments().then((result) => {
        if (sequence === loadSequence.current) setPayments(result.payments);
      }).catch(() => {
        if (sequence === loadSequence.current) setPayments([]);
      });
      const r = await authApi.adminUsers(search.trim());
      if (sequence !== loadSequence.current) return;
      setUsers((prev) => r.users.map((user) => {
        // A grant/revoke completed while this list request was in flight.
        // Keep that newer response, but let subsequent refreshes update it.
        const local = prev.find((item) => item.id === user.id);
        if (local && revisions[user.id] !== entitlementRevisions.current[user.id]) {
          return { ...user, esp32CompileAccess: local.esp32CompileAccess,
            esp32CompileExpiresAt: local.esp32CompileExpiresAt };
        }
        return user;
      }));
      setStats(r.stats);
      return true;
    } catch (err) {
      if (sequence === loadSequence.current) setError(err instanceof AuthError ? err.message : 'Could not load users.');
      return false;
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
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
    setNotice('');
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
    setNotice('');
    setBusyId(u.id);
    setError('');
    try {
      const r = await authApi.adminSetBlocked(u.id, !u.blocked);
      setUsers((prev) => prev.map((x) => (x.id === r.id ? { ...x, blocked: r.blocked } : x)));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update that user.');
    } finally {
      setBusyId(null);
    }
  };

  const reveal = async (u: AdminUser) => {
    setNotice('');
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
    setNotice('');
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
    const currentlyActive = u.esp32CompileAccess;
    if (currentlyActive && !window.confirm(`Revoke ESP32 access for ${u.email}, including any paid plan?`)) return;
    setBusyId(u.id);
    setError('');
    setNotice('');
    try {
      const result = currentlyActive
        ? await creditsApi.adminRevokeEntitlement(u.id, 'esp32_compile')
        : await creditsApi.adminGrantEntitlement(u.id, 'esp32_compile', 'Manual admin free grant: esp32_compile');
      const esp32 = result.entitlements?.esp32_compile;
      if (!esp32 || typeof esp32.active !== 'boolean' || esp32.active === currentlyActive) {
        throw new Error('Could not verify ESP32 compile access. Refresh to check its current state.');
      }
      entitlementRevisions.current[u.id] = (entitlementRevisions.current[u.id] ?? 0) + 1;
      setUsers((prev) => prev.map((x) => x.id === u.id ? { ...x,
        esp32CompileAccess: esp32.active, esp32CompileExpiresAt: esp32.expiresAt ?? null,
      } : x));
      setNotice(currentlyActive ? `Revoked ESP32 compile access from ${u.email}.`
        : `ESP32 compile access is active for ${u.email}. Check the expiry shown for its duration.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update ESP32 compile access.');
    } finally {
      setBusyId(null);
    }
  };

  const setAllEsp32 = async (grant: boolean) => {
    const message = grant
      ? 'Allow ESP32 compilation for existing accounts and lift bulk suspensions? New or expired bulk allowances last 30 days; repeating an active allowance does not extend it. Existing paid time is preserved and continues running. Blocked accounts still cannot compile. Future signups are not included.'
      : 'Suspend ESP32 compilation for all existing accounts, including paid users? Paid time is preserved but continues running. Suspension also blocks later purchases until lifted by an admin. Future signups are not included.';
    if (!window.confirm(message)) return;
    setBulkBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await creditsApi.adminSetAllEsp32(grant);
      // Invalidate any list response that started before the bulk change.
      ++loadSequence.current;
      const summary = `${grant ? 'Bulk allowance' : 'Bulk suspension'} applied. Updated ${result.changed.toLocaleString()} account ${result.changed === 1 ? 'record' : 'records'}.`;
      const refreshed = await load();
      setNotice(refreshed === false ? `${summary} Could not refresh the user list; try Refresh.` : summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update ESP32 access.');
    } finally {
      setBulkBusy(false);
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
              ++loadSequence.current;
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

      <div className="users-daily-free">
        <div>
          <h3>ESP32 compile access</h3>
          <p className="users-muted">Allow all lifts bulk suspensions and gives existing accounts a 30-day allowance without shortening paid time; repeating it does not extend an active allowance. Suspend all blocks every existing account, including paid users and later purchases, until an admin acts. Paid time keeps running. Individual grant or revoke clears that user’s bulk override. Future signups are not included.</p>
        </div>
        <div className="users-tools">
          <button type="button" className="users-btn" disabled={bulkBusy || busyId !== null} onClick={() => void setAllEsp32(true)}>Allow all (30 days)</button>
          <button type="button" className="users-btn users-btn--block" disabled={bulkBusy || busyId !== null} onClick={() => void setAllEsp32(false)}>Suspend all</button>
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
              <th>Access</th>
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
                      disabled={u.blocked || bulkBusy || busyId === u.id}
                    >
                      ESP32 ·{' '}
                      {u.esp32CompileAccess
                        ? 'Revoke'
                        : 'Grant'}
                    </button>
                    <div className="users-muted">
                      {(() => {
                        const exp = u.esp32CompileExpiresAt;
                        return u.blocked ? 'Unavailable (blocked)' : u.esp32CompileAccess
                          ? exp ? `until ${new Date(exp).toLocaleDateString()}` : 'active'
                          : 'locked';
                      })()}
                    </div>
                    <div className="users-muted" title="Server mode is available to all signed-in, unblocked users; AI usage may still use credits.">
                      Server · {u.blocked ? 'Unavailable (blocked)' : 'Included for all'}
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
                    disabled={bulkBusy || busyId === u.id}
                  >
                    Grant
                  </button>
                </td>
                <td className="users-actions">
                  <button
                    type="button"
                    className="users-btn"
                    onClick={() => void reveal(u)}
                    disabled={bulkBusy || busyId === u.id}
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
