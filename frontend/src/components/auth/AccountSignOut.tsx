/**
 * Who you are signed in as, and sign-out.
 *
 * Two places show it:
 *  - AccountChip: the floating pill at the top-right of the editor (desktop).
 *    It is not rendered on mobile, where it covered the header hamburger.
 *  - AccountNavItem: a row inside the header's mobile hamburger menu. The
 *    CSS only shows it on narrow screens.
 *
 * Both render nothing when the host has auth disabled or no session, so
 * self-hosted anonymous builds keep their original chrome.
 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { authApi } from '../../lib/authApi';
import './RequireAuth.css';

export interface SignedInAccount {
  name: string;
  email: string;
}

export function useSignedInAccount(): SignedInAccount | null {
  const [user, setUser] = useState<SignedInAccount | null>(null);

  useEffect(() => {
    let alive = true;
    void Promise.all([
      authApi.status().catch(() => ({ enabled: false })),
      authApi.me().catch(() => ({ user: null })),
    ]).then(([status, me]) => {
      if (!alive) return;
      if (status.enabled && me.user) setUser({ name: me.user.name, email: me.user.email });
    });
    return () => {
      alive = false;
    };
  }, []);

  return user;
}

function useSignOut(): () => void {
  const navigate = useNavigate();
  return () => {
    authApi.signOut();
    navigate('/login');
  };
}

export function AccountChip() {
  const account = useSignedInAccount();
  const signOut = useSignOut();
  if (!account) return null;
  return (
    <div className="account-chip" title={`${account.email} — click to sign out`}>
      <span className="account-chip__name">{account.name.split(' ')[0]}</span>
      <button type="button" className="account-chip__out" onClick={signOut}>
        Sign out
      </button>
    </div>
  );
}

export function AccountNavItem() {
  const { t } = useTranslation();
  const account = useSignedInAccount();
  const signOut = useSignOut();
  if (!account) return null;
  return (
    <div className="header-nav-account">
      <span className="header-nav-account__name" title={account.email}>
        {account.name}
      </span>
      <button type="button" className="header-nav-account__out" onClick={signOut}>
        {t('header.auth.signOut', 'Sign out')}
      </button>
    </div>
  );
}
