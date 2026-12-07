/**
 * Route guard: the editor and its tools require an account.
 *
 * Three states must be distinguished, or the gate becomes a brick:
 *
 *  - still asking the server  → render nothing (a redirect here would bounce
 *    a signed-in user away from /editor on first paint)
 *  - auth disabled on this host → allow through. powerx is self-hostable and
 *    ships with no AUTH_DATABASE_URL; refusing to load the editor because of a
 *    missing secret would be worse than the anonymous access we are gating.
 *  - auth enabled, no session  → redirect to /login, remembering where they
 *    were going so a sign-in returns them to the same circuit.
 *
 * A token that the server rejects (blocked account, deleted user, expired
 * session) lands in the third case: `authApi.me()` clears it on a 401.
 */

import { useEffect, useState, type ReactElement } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { authApi, setToken } from '../../lib/authApi';

type Gate = 'checking' | 'open' | 'signed-out' | 'signed-in';

export function RequireAuth({ children }: { children: ReactElement }) {
  const [gate, setGate] = useState<Gate>('checking');
  const location = useLocation();

  useEffect(() => {
    let alive = true;
    void (async () => {
      if (!localStorage.getItem('powerx.auth.token')) {
        // No local token: still confirm auth is actually on before redirecting,
        // so a host with auth disabled serves the editor as normal.
        try {
          const status = await authApi.status();
          if (!alive) return;
          setGate(status.enabled ? 'signed-out' : 'open');
        } catch {
          if (alive) setGate('open');
        }
        return;
      }
      try {
        const { user } = await authApi.me();
        if (!alive) return;
        if (user && user.recoveryCodeConfirmed) setGate('signed-in');
        else if (user) {
          // Signed in but never copied their recovery code. AuthPage picks the
          // pending code up from /me and puts them on that step.
          setGate('signed-out');
        } else {
          setToken(null);
          setGate('signed-out');
        }
      } catch (err) {
        if (!alive) return;
        // 401 means the token is dead; anything else is a network/server
        // problem we should not punish the user for.
        if ((err as { status?: number }).status === 401) {
          setToken(null);
          setGate('signed-out');
        } else {
          setGate('open');
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  if (gate === 'checking') return null;
  if (gate === 'open' || gate === 'signed-in') return children;
  return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
}

export default RequireAuth;