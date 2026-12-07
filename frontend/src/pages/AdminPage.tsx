/**
 * /admin — configure the editor assistant's OpenAI-compatible upstream.
 *
 * Sign-in is a single shared password (server env ADMIN_PASSWORD). Keys are
 * write-only here: the server returns only masked views, so a key can be
 * added, tested, disabled or removed, but never read back.
 */

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  adminApi,
  adminLogin,
  adminSignOut,
  ApiError,
  getAdminToken,
  type AdminConfig,
  type AdminEndpoint,
  type AdminKey,
  type KeyTestResult,
} from '../lib/aiApi';
import './AdminPage.css';

type Notice = { kind: 'ok' | 'error'; text: string } | null;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.';
}

export function AdminPage() {
  const [signedIn, setSignedIn] = useState<boolean>(() => getAdminToken() !== null);
  const [config, setConfig] = useState<AdminConfig | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);

  const applyConfig = useCallback((next: AdminConfig) => setConfig(next), []);

  const run = useCallback(
    async (fn: () => Promise<AdminConfig | void>, okText?: string) => {
      setBusy(true);
      setNotice(null);
      try {
        const next = await fn();
        if (next) applyConfig(next);
        if (okText) setNotice({ kind: 'ok', text: okText });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setSignedIn(false);
          setConfig(null);
          setNotice({ kind: 'error', text: 'Your session expired. Sign in again.' });
        } else {
          setNotice({ kind: 'error', text: errorText(err) });
        }
      } finally {
        setBusy(false);
      }
    },
    [applyConfig],
  );

  useEffect(() => {
    if (!signedIn) return;
    void run(() => adminApi.config());
  }, [signedIn, run]);

  if (!signedIn) {
    return (
      <LoginForm
        onSignedIn={() => {
          setNotice(null);
          setSignedIn(true);
        }}
      />
    );
  }

  return (
    <div className="admin-page">
      <header className="admin-header">
        <h1>Assistant admin</h1>
        <div className="admin-header-actions">
          <button type="button" className="admin-btn" disabled={busy} onClick={() => run(() => adminApi.config())}>
            Refresh
          </button>
          <button
            type="button"
            className="admin-btn"
            onClick={() => {
              adminSignOut();
              setConfig(null);
              setSignedIn(false);
            }}
          >
            Sign out
          </button>
        </div>
      </header>

      {notice && <div className={`admin-notice admin-notice--${notice.kind}`}>{notice.text}</div>}

      {!config ? (
        <p className="admin-muted">Loading…</p>
      ) : (
        <>
          <SettingsCard config={config} busy={busy} run={run} />
          <section className="admin-card">
            <h2>Endpoints</h2>
            <p className="admin-muted">
              Requests are spread round-robin over enabled keys. A key that returns 429, 5xx, 401 or 403, or
              drops the connection, is cooled down for a while and skipped.
            </p>
            {config.endpoints.length === 0 && <p className="admin-muted">No endpoints yet.</p>}
            {config.endpoints.map((ep) => (
              <EndpointCard key={ep.id} endpoint={ep} busy={busy} run={run} />
            ))}
            <AddEndpointForm busy={busy} run={run} />
          </section>
          <section className="admin-card">
            <h2>Context sources</h2>
            <p className="admin-muted">
              Registered on the server: {config.context_sources.join(', ') || 'none'}.
            </p>
          </section>
        </>
      )}
    </div>
  );
}

// ── login ──────────────────────────────────────────────────────────────────

function LoginForm({ onSignedIn }: { onSignedIn: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await adminLogin(password);
      setPassword('');
      onSignedIn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="admin-page admin-page--login">
      <form className="admin-card admin-login" onSubmit={submit}>
        <h1>Assistant admin</h1>
        <label className="admin-field">
          <span>Admin password</span>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        {error && <div className="admin-notice admin-notice--error">{error}</div>}
        <button type="submit" className="admin-btn admin-btn--primary" disabled={busy || !password}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}

// ── settings ───────────────────────────────────────────────────────────────

type Run = (fn: () => Promise<AdminConfig | void>, okText?: string) => Promise<void>;

function SettingsCard({ config, busy, run }: { config: AdminConfig; busy: boolean; run: Run }) {
  const [model, setModel] = useState(config.settings.model);
  const [prompt, setPrompt] = useState(config.settings.system_prompt);
  const [rate, setRate] = useState(String(config.settings.rate_limit_per_minute));

  useEffect(() => {
    setModel(config.settings.model);
    setPrompt(config.settings.system_prompt);
    setRate(String(config.settings.rate_limit_per_minute));
  }, [config.settings]);

  const save = (e: FormEvent) => {
    e.preventDefault();
    const limit = Number(rate);
    void run(
      () =>
        adminApi.updateSettings({
          model: model.trim(),
          system_prompt: prompt,
          rate_limit_per_minute: limit,
        }),
      'Settings saved.',
    );
  };

  return (
    <form className="admin-card" onSubmit={save}>
      <h2>Model</h2>
      <label className="admin-field">
        <span>Model id (shared by every endpoint)</span>
        <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="gpt-4o-mini" maxLength={200} />
      </label>
      <label className="admin-field">
        <span>System prompt</span>
        <textarea rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={8000} />
      </label>
      <label className="admin-field">
        <span>Rate limit per IP (requests per minute)</span>
        <input
          type="number"
          min={1}
          max={10000}
          value={rate}
          onChange={(e) => setRate(e.target.value)}
          style={{ maxWidth: 160 }}
        />
      </label>
      <div className="admin-row">
        <button type="submit" className="admin-btn admin-btn--primary" disabled={busy}>
          Save settings
        </button>
      </div>
    </form>
  );
}

// ── endpoints and keys ─────────────────────────────────────────────────────

function EndpointCard({ endpoint, busy, run }: { endpoint: AdminEndpoint; busy: boolean; run: Run }) {
  return (
    <div className={`admin-endpoint${endpoint.enabled ? '' : ' admin-endpoint--off'}`}>
      <div className="admin-row admin-row--between">
        <div>
          <strong>{endpoint.name}</strong>
          <div className="admin-mono">{endpoint.base_url}</div>
        </div>
        <div className="admin-row">
          <label className="admin-toggle">
            <input
              type="checkbox"
              checked={endpoint.enabled}
              disabled={busy}
              onChange={(e) => run(() => adminApi.patchEndpoint(endpoint.id, { enabled: e.target.checked }))}
            />
            enabled
          </label>
          <button
            type="button"
            className="admin-btn admin-btn--danger"
            disabled={busy}
            onClick={() => {
              if (window.confirm(`Delete endpoint "${endpoint.name}" and its keys?`)) {
                void run(() => adminApi.deleteEndpoint(endpoint.id), 'Endpoint deleted.');
              }
            }}
          >
            Delete
          </button>
        </div>
      </div>

      {endpoint.keys.length > 0 && (
        <table className="admin-keys">
          <thead>
            <tr>
              <th>Label</th>
              <th>Key</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {endpoint.keys.map((key) => (
              <KeyRow key={key.id} keyView={key} busy={busy} run={run} />
            ))}
          </tbody>
        </table>
      )}

      <AddKeyForm endpointId={endpoint.id} busy={busy} run={run} />
    </div>
  );
}

function KeyRow({ keyView, busy, run }: { keyView: AdminKey; busy: boolean; run: Run }) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<KeyTestResult | null>(null);

  const test = async () => {
    setTesting(true);
    setResult(null);
    try {
      setResult(await adminApi.testKey(keyView.id));
    } catch (err) {
      setResult({ ok: false, status: 0, detail: errorText(err) });
    } finally {
      setTesting(false);
    }
  };

  let status = keyView.enabled ? 'ready' : 'disabled';
  if (keyView.enabled && keyView.cooldown_s > 0) {
    status = `cooling down ${Math.ceil(keyView.cooldown_s)}s${keyView.last_error ? ` (${keyView.last_error})` : ''}`;
  }

  return (
    <tr>
      <td>{keyView.label || <span className="admin-muted">unlabelled</span>}</td>
      <td className="admin-mono">{keyView.masked}</td>
      <td>
        <span className={`admin-status admin-status--${keyView.enabled && keyView.cooldown_s <= 0 ? 'ok' : 'warn'}`}>
          {status}
        </span>
        {result && (
          <div className={result.ok ? 'admin-ok-text' : 'admin-error-text'}>
            {result.ok ? 'Key accepted.' : `Failed${result.status ? ` (${result.status})` : ''}: ${result.detail}`}
          </div>
        )}
      </td>
      <td className="admin-row admin-row--end">
        <label className="admin-toggle">
          <input
            type="checkbox"
            checked={keyView.enabled}
            disabled={busy}
            onChange={(e) => run(() => adminApi.patchKey(keyView.id, { enabled: e.target.checked }))}
          />
          on
        </label>
        <button type="button" className="admin-btn" disabled={busy || testing} onClick={test}>
          {testing ? 'Testing…' : 'Test'}
        </button>
        <button
          type="button"
          className="admin-btn admin-btn--danger"
          disabled={busy}
          onClick={() => {
            if (window.confirm('Remove this key?')) void run(() => adminApi.deleteKey(keyView.id), 'Key removed.');
          }}
        >
          Remove
        </button>
      </td>
    </tr>
  );
}

function AddKeyForm({ endpointId, busy, run }: { endpointId: number; busy: boolean; run: Run }) {
  const [key, setKey] = useState('');
  const [label, setLabel] = useState('');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const secret = key.trim();
    void run(async () => {
      const next = await adminApi.createKey(endpointId, secret, label.trim());
      setKey('');
      setLabel('');
      return next;
    }, 'Key added.');
  };

  return (
    <form className="admin-row admin-add-key" onSubmit={submit}>
      <input
        type="password"
        autoComplete="off"
        placeholder="API key"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        required
        minLength={8}
      />
      <input placeholder="Label (optional)" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} />
      <button type="submit" className="admin-btn" disabled={busy || key.trim().length < 8}>
        Add key
      </button>
    </form>
  );
}

function AddEndpointForm({ busy, run }: { busy: boolean; run: Run }) {
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const next = await adminApi.createEndpoint(name.trim(), baseUrl.trim());
      setName('');
      setBaseUrl('');
      return next;
    }, 'Endpoint added.');
  };

  return (
    <form className="admin-add-endpoint" onSubmit={submit}>
      <h3>Add endpoint</h3>
      <div className="admin-row">
        <input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} />
        <input
          placeholder="https://api.example.com/v1"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          required
          minLength={8}
          maxLength={300}
          className="admin-grow"
        />
        <button type="submit" className="admin-btn" disabled={busy || !name.trim() || baseUrl.trim().length < 8}>
          Add endpoint
        </button>
      </div>
    </form>
  );
}

export default AdminPage;
