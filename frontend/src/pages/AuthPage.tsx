/** /login — sign in, sign up, and recovery, against the shared account system. */

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { authApi, setToken, type PublicUser } from '../lib/authApi';
import './AuthPage.css';

type Tab = 'signin' | 'signup' | 'recover';

export function AuthPage() {
  const navigate = useNavigate();
  const location = useLocation();
  // /signup opens on the create-account tab, /login on sign in. Deep links to
  // either are shared from the landing page and the nav, so the entry point
  // should decide what the visitor sees first.
  const startsOn = location.pathname.replace(/\/+$/, '').endsWith('/signup') ? 'signup' : 'signin';
  // Where RequireAuth bounced them from. Defaults to the editor; never back to
  // /login itself, which would loop.
  const from = (location.state as { from?: string } | null)?.from || '/editor';
  const target = from.startsWith('/login') || from.startsWith('/signup') ? '/editor' : from;
  const [tab, setTab] = useState<Tab>(startsOn);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [recoveryCopied, setRecoveryCopied] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [codeEntry, setCodeEntry] = useState('');
  const [enabled, setEnabled] = useState(true);

  // Fields
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');

  useEffect(() => {
    void authApi
      .status()
      .then((s) => setEnabled(s.enabled))
      .catch(() => setEnabled(false));
    void authApi
      .me()
      .then((r) => {
        if (r.user) setUser(r.user);
        if (r.recoveryCode) {
          setRecoveryCode(r.recoveryCode);
          setRecoveryCopied(false);
          setConfirming(true);
        }
      })
      .catch(() => undefined);
  }, []);

  const finish = useCallback(
    (result: { token: string; user: PublicUser; recoveryCode: string | null }) => {
      setToken(result.token);
      setUser(result.user);
      setError('');
      setPassword('');
      setNewPassword('');
      if (result.recoveryCode) {
        setRecoveryCode(result.recoveryCode);
        setRecoveryCopied(false);
        setConfirming(true);
      } else {
        navigate(target, { replace: true });
      }
    },
    [navigate, target],
  );

  const run = async (fn: () => Promise<unknown>, okText = '') => {
    setBusy(true);
    setError('');
    try {
      await fn();
      if (okText) setNotice(okText);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  const doSignIn = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await authApi.signIn(email, password);
      finish(r);
    });
  };

  const doSignUp = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await authApi.signUp({ name, phone, email, password });
      finish(r);
    });
  };

  const doRecover = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await authApi.recover(email, code, newPassword);
      finish(r);
    });
  };

  const doConfirm = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await authApi.confirmRecovery(codeEntry);
      setConfirming(false);
      setRecoveryCode(null);
      setRecoveryCopied(false);
      setCodeEntry('');
      navigate(target, { replace: true });
    });
  };

  const copy = async () => {
    if (!recoveryCode) return;
    try {
      await navigator.clipboard.writeText(recoveryCode);
      setRecoveryCopied(true);
      setNotice('Recovery code copied.');
    } catch {
      setNotice('Select the code and copy it manually.');
    }
  };

  if (confirming && recoveryCode) {
    return (
      <div className="auth-page">
        <form className="auth-card" onSubmit={doConfirm}>
          <h1>Save your recovery code</h1>
          <p className="auth-muted">
            This is the only way back in if you forget your password. It is shown once. Copy it
            somewhere safe, then type it below to confirm you have it.
          </p>
          <div className="auth-code" onClick={copy} title="Click to copy">
            {recoveryCode}
          </div>
          <button type="button" className="auth-btn" onClick={copy}>
            {recoveryCopied ? 'Code copied' : 'Copy code'}
          </button>
          {!recoveryCopied && (
            <button
              type="button"
              className="auth-link"
              onClick={() => {
                setRecoveryCopied(true);
                setNotice('Code marked as copied.');
              }}
            >
              I copied it manually
            </button>
          )}
          <label className="auth-field">
            <span>Type the code back</span>
            <input
              value={codeEntry}
              onChange={(ev) => setCodeEntry(ev.target.value.toUpperCase())}
              placeholder="XXXX-XXXX-XXXX-XXXX"
              autoComplete="off"
              maxLength={64}
              required
            />
          </label>
          {error && <p className="auth-error">{error}</p>}
          {notice && <p className="auth-ok">{notice}</p>}
          <button
            type="submit"
            className="auth-btn auth-btn--primary"
            disabled={busy || !recoveryCopied || !codeEntry.trim()}
          >
            {busy ? 'Checking…' : 'Confirm and continue'}
          </button>
        </form>
      </div>
    );
  }

  if (user) {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <h1>Signed in</h1>
          <p className="auth-muted">
            {user.name} · {user.email}
            {user.role === 'admin' ? ' · admin' : ''}
          </p>
          <button
            type="button"
            className="auth-btn auth-btn--primary"
            onClick={() => navigate(target, { replace: true })}
          >
            Open the editor
          </button>
          {user.role === 'admin' && (
            <button type="button" className="auth-btn" onClick={() => navigate('/admin')}>
              Admin panel
            </button>
          )}
          <button
            type="button"
            className="auth-btn"
            onClick={() => {
              authApi.signOut();
              setUser(null);
            }}
          >
            Sign out
          </button>
          <Link to="/" className="auth-link">
            Back to the landing page
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="auth-page">
      <Link to="/" className="auth-brand">
        <span className="auth-brand__mark">⚡</span> Minis Electronics Compiler
      </Link>
      <form
        className="auth-card"
        onSubmit={tab === 'signin' ? doSignIn : tab === 'signup' ? doSignUp : doRecover}
      >
        <h1>
          {tab === 'signin'
            ? 'Sign in'
            : tab === 'signup'
              ? 'Create an account'
              : 'Recover your account'}
        </h1>
        <p className="auth-muted">
          {tab === 'signup'
            ? 'One account for the simulator. Your circuits still stay on your device.'
            : tab === 'recover'
              ? 'Use the 16-character code you were given at sign-up.'
              : 'Welcome back.'}
        </p>
        <div className="auth-tabs">
          {(['signin', 'signup', 'recover'] as Tab[]).map((t) => (
            <button
              key={t}
              type="button"
              className={tab === t ? 'is-on' : ''}
              onClick={() => {
                setTab(t);
                setError('');
              }}
            >
              {t === 'signin' ? 'Sign in' : t === 'signup' ? 'Sign up' : 'Recovery'}
            </button>
          ))}
        </div>

        {!enabled && (
          <p className="auth-error">
            Accounts are not configured on this server. Ask the operator to set AUTH_DATABASE_URL.
          </p>
        )}

        {tab === 'signup' && (
          <>
            <label className="auth-field">
              <span>Full name</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                minLength={2}
                maxLength={80}
                required
              />
            </label>
            <label className="auth-field">
              <span>Phone</span>
              <input
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                minLength={7}
                maxLength={20}
                required
              />
            </label>
          </>
        )}

        {tab !== 'recover' && (
          <label className="auth-field">
            <span>Email</span>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              maxLength={200}
              required
            />
          </label>
        )}
        {tab === 'recover' && (
          <>
            <label className="auth-field">
              <span>Email</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </label>
            <label className="auth-field">
              <span>Recovery code</span>
              <input
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase())}
                maxLength={64}
                required
              />
            </label>
            <label className="auth-field">
              <span>New password</span>
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                minLength={8}
                maxLength={200}
                required
              />
            </label>
          </>
        )}

        {tab !== 'recover' && (
          <label className="auth-field">
            <span>Password</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              minLength={tab === 'signup' ? 8 : 1}
              maxLength={200}
              required
              autoComplete={tab === 'signup' ? 'new-password' : 'current-password'}
            />
          </label>
        )}

        {error && <p className="auth-error">{error}</p>}
        {notice && <p className="auth-ok">{notice}</p>}

        <button type="submit" className="auth-btn auth-btn--primary" disabled={busy || !enabled}>
          {busy
            ? 'Please wait…'
            : tab === 'signin'
              ? 'Sign in'
              : tab === 'signup'
                ? 'Create account'
                : 'Reset password'}
        </button>

        {tab === 'signin' && (
          <p className="auth-muted auth-foot">
            Forgot your password? Use your{' '}
            <button type="button" className="auth-link" onClick={() => setTab('recover')}>
              recovery code
            </button>
            .
          </p>
        )}
      </form>
    </div>
  );
}

export default AuthPage;
