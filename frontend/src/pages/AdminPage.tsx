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
  type AdminModel,
  type ExecutionLocation,
  type CompilerSettings,
  type CompilerLocation,
  type KeyTestResult,
} from '../lib/aiApi';
import { authApi, type PublicUser } from '../lib/authApi';
import { UsersPanel } from '../components/admin/UsersPanel';
import './AdminPage.css';

type Notice = { kind: 'ok' | 'error'; text: string } | null;

/**
 * Common model ids, offered as autocomplete only — the field stays free-text
 * so any OpenAI-compatible name works. Grouped by the endpoint family that
 * usually serves it.
 */
const MODEL_SUGGESTIONS = [
  // OpenAI
  'gpt-4o-mini',
  'gpt-4o',
  'gpt-4.1-mini',
  'gpt-4.1',
  // Google
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.0-flash',
  // Anthropic (via an OpenAI-compatible gateway)
  'claude-sonnet-4-5',
  'claude-haiku-4-5',
  // Meta / open weights on common gateways
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
  'qwen2.5-coder-32b-instruct',
  'deepseek-chat',
];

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
          <a href="/admin/announcements">Announcements</a>
          <button
            type="button"
            className="admin-btn"
            disabled={busy}
            onClick={() => run(() => adminApi.config())}
          >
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
          <CompilerSettingsCard />
          <section className="admin-card">
            <h2>Endpoints</h2>
            <p className="admin-muted">
              Requests are spread round-robin over every enabled model and key pair. A key that
              returns 429, 5xx, 401 or 403, or drops the connection, is cooled down for a while and
              skipped.
            </p>
            {config.endpoints.length === 0 && <p className="admin-muted">No endpoints yet.</p>}
            {config.endpoints.map((ep) => (
              <EndpointCard key={ep.id} endpoint={ep} busy={busy} run={run} />
            ))}
            <AddEndpointForm busy={busy} run={run} />
          </section>
          <ModelsCard config={config} busy={busy} run={run} />
          <section className="admin-card">
            <h2>Context sources</h2>
            <p className="admin-muted">
              Registered on the server: {config.context_sources.join(', ') || 'none'}.
            </p>
          </section>
          <UsersPanelForAdmin />
        </>
      )}
    </div>
  );
}

/**
 * The users table is gated by its own account session (a JWT from /api/auth),
 * separate from this page's ADMIN_PASSWORD sign-in, so an operator can be
 * signed in here and still not be a role=admin account. Renders nothing until
 * such an account is present.
 */
function UsersPanelForAdmin() {
  const [viewer, setViewer] = useState<PublicUser | null>(null);

  useEffect(() => {
    void authApi
      .me()
      .then((r) => {
        if (r.user?.role === 'admin') setViewer(r.user);
      })
      .catch(() => undefined);
  }, []);

  if (!viewer) {
    return (
      <section className="admin-card">
        <h2>Users</h2>
        <p className="admin-muted">
          Sign in at <a href="/login">/login</a> with a role=admin account to list, block and reveal
          user recovery codes.
        </p>
      </section>
    );
  }
  return <UsersPanel viewer={viewer} />;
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
        <p><a href="/admin/announcements">Manage announcements with an administrator account</a></p>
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

// The compiler selector is separate from assistant execution and has its own
// request/error state, so a compiler-settings outage cannot alter AI settings.
function CompilerSettingsCard() {
  const [settings, setSettings] = useState<CompilerSettings | null>(null);
  const [selection, setSelection] = useState<CompilerLocation>('server');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    void adminApi
      .compilerSettings()
      .then((value) => {
        if (active) {
          setSettings(value);
          setSelection(value.compiler_location);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (active) setError(errorText(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadAttempt]);

  // The API keeps the legacy browser field for the hosted Actions runner.
  const actionsSelectable = settings?.browser_available === true;

  const saveLocation = async (value: CompilerLocation) => {
    setSaving(true);
    setError(null);
    try {
      const next = await adminApi.updateCompilerSettings(value);
      setSettings(next);
      setSelection(next.compiler_location);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!settings || saving || loading) return;
    if (selection === 'server' || (selection === 'browser' && actionsSelectable)) {
      void saveLocation(selection);
    }
  };

  return (
    <form className="admin-card" onSubmit={save}>
      <h2>ESP32 compiler location</h2>
      <p className="admin-muted">
        Independent of PowerX task execution. Server is the default and keeps the server toolchain.{' '}
        {actionsSelectable
          ? 'ESP32 GitHub Actions is configured. Builds run on GitHub, not inside the browser.'
          : 'ESP32 GitHub Actions is not configured for this deployment.'}
      </p>
      {settings?.raspberry_pi_actions_configured !== undefined && (
        <p className="admin-muted">
          Raspberry Pi uses its own GitHub Actions workflow, independent of this setting.{' '}
          {settings.raspberry_pi_actions_configured
            ? 'Builder settings are present; a successful build is not verified here.'
            : 'The builder is not configured for this deployment.'}
        </p>
      )}
      {error && (
        <div className="admin-notice admin-notice--error" role="alert">
          {error}
        </div>
      )}
      {loading ? (
        <p className="admin-muted">Loading compiler settings…</p>
      ) : settings ? (
        <>
          {settings.compiler_location === 'browser' && !actionsSelectable && (
            <p className="admin-notice admin-notice--error" role="alert">
              GitHub Actions is selected but not configured. Configure the private builder, or select
              Server and save to use the local toolchain.
            </p>
          )}
          <label className="admin-field">
            <span>Compiler location</span>
            <select
              value={selection}
              disabled={saving}
              onChange={(e) => setSelection(e.target.value as CompilerLocation)}
            >
              <option value="server">Server</option>
              <option value="browser" disabled={!actionsSelectable}>
                {actionsSelectable ? 'GitHub Actions' : 'GitHub Actions (not configured)'}
              </option>
            </select>
          </label>
          <button
            type="submit"
            className="admin-btn admin-btn--primary"
            disabled={saving || (selection === 'browser' && !actionsSelectable)}
          >
            {saving ? 'Saving…' : 'Save compiler setting'}
          </button>
        </>
      ) : (
        <>
          <p className="admin-muted">
            The current compiler setting could not be read. Retry, or explicitly restore the server
            setting.
          </p>
          <button
            type="button"
            className="admin-btn"
            disabled={saving}
            onClick={() => {
              setLoading(true);
              setError(null);
              setLoadAttempt((attempt) => attempt + 1);
            }}
          >
            Retry loading compiler settings
          </button>
          <button
            type="button"
            className="admin-btn admin-btn--primary"
            disabled={saving}
            onClick={() => void saveLocation('server')}
          >
            {saving ? 'Saving…' : 'Restore server compiler setting'}
          </button>
        </>
      )}
    </form>
  );
}

// ── settings ───────────────────────────────────────────────────────────────

type Run = (fn: () => Promise<AdminConfig | void>, okText?: string) => Promise<void>;

function SettingsCard({ config, busy, run }: { config: AdminConfig; busy: boolean; run: Run }) {
  const [model, setModel] = useState(config.settings.model);
  const [prompt, setPrompt] = useState(config.settings.system_prompt);
  const [rate, setRate] = useState(String(config.settings.rate_limit_per_minute));
  const [executionLocation, setExecutionLocation] = useState<ExecutionLocation>(
    config.settings.execution_location,
  );
  const [testPrompt, setTestPrompt] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<KeyTestResult | null>(null);

  useEffect(() => {
    setModel(config.settings.model);
    setPrompt(config.settings.system_prompt);
    setRate(String(config.settings.rate_limit_per_minute));
    setExecutionLocation(config.settings.execution_location);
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
          execution_location: executionLocation,
        }),
      'Settings saved.',
    );
  };

  const testModel = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await adminApi.testModel(testPrompt.trim() || undefined));
    } catch (err) {
      setTestResult({ ok: false, status: 0, detail: errorText(err) });
    } finally {
      setTesting(false);
    }
  };

  const dirty = model.trim() !== config.settings.model;
  const hasModelList = config.models.length > 0;

  return (
    <form className="admin-card" onSubmit={save}>
      {!hasModelList && (
        <>
          <h2>Legacy model</h2>
          <label className="admin-field">
            <span>Model id (fallback, used only while the Models list is empty)</span>
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="gpt-4o-mini, gemini-2.5-flash, llama-3.3-70b…"
              maxLength={200}
              list="admin-model-suggestions"
            />
            <datalist id="admin-model-suggestions">
              {MODEL_SUGGESTIONS.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </label>
          {dirty && <p className="admin-muted">Unsaved model change — save before testing.</p>}
        </>
      )}
      <label className="admin-field">
        <span>System prompt</span>
        <textarea
          rows={5}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          maxLength={8000}
        />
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
      <label className="admin-field">
        <span>PowerX task execution</span>
        <select
          value={executionLocation}
          onChange={(e) => setExecutionLocation(e.target.value as ExecutionLocation)}
        >
          <option value="browser">Browser</option>
          <option value="server">Server</option>
          <option value="intermediary">Intermediary (Server + Browser)</option>
        </select>
      </label>
      <p className="admin-muted">
        Intermediary runs jobs on the server and uses the connected browser for live Arduino Uno, Nano, and Mega simulation. ESP simulation is not available in this mode.
        Simulation requests can wait for the browser to reconnect. Changes apply to new jobs only;
        existing jobs keep their original mode. Model requests go through the server in all modes.
      </p>
      <div className="admin-row">
        <button type="submit" className="admin-btn admin-btn--primary" disabled={busy}>
          Save settings
        </button>
      </div>

      <div className="admin-test">
        <h3>Test the model</h3>
        <p className="admin-muted">
          {hasModelList
            ? 'Sends one real request through every enabled model and each usable key, the same routes the editor assistant takes. Leave the prompt blank for a smoke test.'
            : 'Sends one real request through the saved model id and the first usable key, the same path the editor assistant takes. Leave the prompt blank for a smoke test.'}
        </p>
        <div className="admin-row">
          <input
            placeholder="Prompt (optional, e.g. 'Blink an LED on pin 13')"
            value={testPrompt}
            onChange={(e) => setTestPrompt(e.target.value)}
            maxLength={2000}
            className="admin-grow"
          />
          <button
            type="button"
            className="admin-btn admin-btn--primary"
            onClick={testModel}
            disabled={busy || testing || dirty || (!hasModelList && !config.settings.model.trim())}
            title={dirty ? 'Save the model id first' : undefined}
          >
            {testing ? 'Testing…' : 'Test model'}
          </button>
        </div>
        {testResult && <TestResultView result={testResult} />}
      </div>
    </form>
  );
}

/** Shared rendering for a test result: the badge, latency, reply and per-key rows. */
function TestResultView({ result }: { result: KeyTestResult }) {
  return (
    <div className={`admin-test-result${result.ok ? ' is-ok' : ' is-fail'}`}>
      <div className="admin-test-head">
        <span className={`admin-status admin-status--${result.ok ? 'ok' : 'warn'}`}>
          {result.ok ? 'PASS' : `FAIL${result.status ? ` ${result.status}` : ''}`}
        </span>
        {result.model && <span className="admin-mono">{result.model}</span>}
        {typeof result.latency_ms === 'number' && result.latency_ms > 0 && (
          <span className="admin-muted">{result.latency_ms} ms</span>
        )}
      </div>
      <div>{result.detail}</div>
      {result.reply && <pre className="admin-test-reply">{result.reply}</pre>}
      {result.keys && result.keys.length > 0 && (
        <ul className="admin-test-keys">
          {result.keys.map((k, i) => (
            <li key={i} className={k.ok ? 'admin-ok-text' : 'admin-error-text'}>
              {k.ok ? '✓' : '✕'} {k.endpoint || 'key'} — {k.detail ?? (k.ok ? 'ok' : 'failed')}
              {typeof k.latency_ms === 'number' && k.latency_ms > 0 ? ` (${k.latency_ms} ms)` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── models ─────────────────────────────────────────────────────────────────

const ENDPOINT_ANY = '';

function ModelsCard({ config, busy, run }: { config: AdminConfig; busy: boolean; run: Run }) {
  return (
    <section className="admin-card">
      <h2>Models</h2>
      <p className="admin-muted">
        The assistant rotates over every enabled model and key pair the endpoints allow. Select a
        specific endpoint to give it its own model; a model set to any endpoint is offered on all of
        them. Vision lets a model read attached images; without one, the image button is off.
        Reasoning asks the model to think before answering, and the thinking appears in chat as a
        collapsible block.
      </p>
      {config.models.length === 0 && (
        <p className="admin-muted">
          No models yet.{' '}
          {config.legacy_model.model_id
            ? `The legacy model id in Settings (${config.legacy_model.model_id}) is used until one is added.`
            : 'Add one below, or set a model id in Settings.'}
        </p>
      )}
      {config.models.length > 0 && (
        <table className="admin-keys">
          <thead>
            <tr>
              <th>Model</th>
              <th>Endpoint</th>
              <th>Vision</th>
              <th>Reasoning</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {config.models.map((model) => (
              <ModelRow
                key={model.id}
                model={model}
                endpoints={config.endpoints}
                busy={busy}
                run={run}
              />
            ))}
          </tbody>
        </table>
      )}
      <AddModelForm endpoints={config.endpoints} busy={busy} run={run} />
    </section>
  );
}

function ModelRow({
  model,
  endpoints,
  busy,
  run,
}: {
  model: AdminModel;
  endpoints: AdminEndpoint[];
  busy: boolean;
  run: Run;
}) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<KeyTestResult | null>(null);
  const endpoint =
    model.endpoint_id === null ? null : (endpoints.find((e) => e.id === model.endpoint_id) ?? null);
  const endpointOff = endpoint !== null && !endpoint.enabled;

  const test = async () => {
    setTesting(true);
    setResult(null);
    try {
      setResult(await adminApi.testModelRow(model.id));
    } catch (err) {
      setResult({ ok: false, status: 0, detail: errorText(err) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <>
      <tr className={model.enabled ? undefined : 'admin-endpoint--off'}>
        <td className="admin-mono">{model.model_id}</td>
        <td>
          <select
            value={model.endpoint_id === null ? ENDPOINT_ANY : String(model.endpoint_id)}
            disabled={busy}
            onChange={(e) =>
              run(() =>
                adminApi.patchModel(model.id, {
                  endpoint_id: e.target.value === ENDPOINT_ANY ? null : Number(e.target.value),
                }),
              )
            }
            aria-label={`Endpoint for ${model.model_id}`}
          >
            <option value={ENDPOINT_ANY}>Any endpoint</option>
            {endpoints.map((ep) => (
              <option key={ep.id} value={String(ep.id)}>
                {ep.name}
                {ep.enabled ? '' : ' (off)'}
              </option>
            ))}
          </select>
        </td>
        <td>
          <input
            type="checkbox"
            checked={model.vision}
            disabled={busy}
            aria-label={`Vision for ${model.model_id}`}
            onChange={(e) => run(() => adminApi.patchModel(model.id, { vision: e.target.checked }))}
          />
        </td>
        <td>
          <input
            type="checkbox"
            checked={model.reasoning}
            disabled={busy}
            aria-label={`Reasoning for ${model.model_id}`}
            onChange={(e) =>
              run(() => adminApi.patchModel(model.id, { reasoning: e.target.checked }))
            }
          />
        </td>
        <td>
          <label className="admin-toggle">
            <input
              type="checkbox"
              checked={model.enabled}
              disabled={busy}
              onChange={(e) =>
                run(() => adminApi.patchModel(model.id, { enabled: e.target.checked }))
              }
            />
            {model.enabled ? (endpointOff ? 'endpoint off' : 'enabled') : 'disabled'}
          </label>
        </td>
        <td className="admin-row admin-row--end">
          <button type="button" className="admin-btn" disabled={busy || testing} onClick={test}>
            {testing ? 'Testing…' : 'Test'}
          </button>
          <button
            type="button"
            className="admin-btn admin-btn--danger"
            disabled={busy}
            onClick={() => {
              if (window.confirm(`Remove model "${model.model_id}"?`)) {
                void run(() => adminApi.deleteModel(model.id), 'Model removed.');
              }
            }}
          >
            Remove
          </button>
        </td>
      </tr>
      {result && (
        <tr>
          <td colSpan={6}>
            <TestResultView result={result} />
          </td>
        </tr>
      )}
    </>
  );
}

function AddModelForm({
  endpoints,
  busy,
  run,
}: {
  endpoints: AdminEndpoint[];
  busy: boolean;
  run: Run;
}) {
  const [modelId, setModelId] = useState('');
  const [endpoint, setEndpoint] = useState(() =>
    endpoints.length > 0 ? String(endpoints[0].id) : ENDPOINT_ANY,
  );
  const [models, setModels] = useState<string[]>([]);
  const [customModel, setCustomModel] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [discoveryKey, setDiscoveryKey] = useState('');
  const [vision, setVision] = useState(false);
  const [reasoning, setReasoning] = useState(false);
  const selectedEndpoint = endpoints.find((ep) => String(ep.id) === endpoint);
  const hasEnabledKey = selectedEndpoint?.keys.some((key) => key.enabled) ?? false;

  const discoverModels = async (endpointId: number) => {
    setLoadingModels(true);
    setDiscoveryError(null);
    setModels([]);
    setModelId('');
    setCustomModel(false);
    try {
      const result = await adminApi.listEndpointModels(endpointId);
      setModels(result.models);
      if (result.models.length === 0)
        setDiscoveryError('No models were returned; enter a model ID manually.');
    } catch (err) {
      setDiscoveryError(
        `${errorText(err)} Enter a model ID manually if this provider does not support discovery.`,
      );
    } finally {
      setLoadingModels(false);
    }
  };

  const loadModels = () => {
    if (endpoint !== ENDPOINT_ANY && hasEnabledKey) {
      void discoverModels(Number(endpoint));
    }
  };

  const saveKeyAndLoadModels = () => {
    const key = discoveryKey.trim();
    if (endpoint === ENDPOINT_ANY || key.length < 8) return;
    const endpointId = Number(endpoint);
    void run(async () => {
      setLoadingModels(true);
      setDiscoveryError(null);
      setModels([]);
      setModelId('');
      setCustomModel(false);
      try {
        const next = await adminApi.createKey(endpointId, key, 'Model discovery');
        setDiscoveryKey('');
        await discoverModels(endpointId);
        return next;
      } finally {
        setLoadingModels(false);
      }
    }, 'API key saved for this endpoint.');
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const next = await adminApi.createModel({
        model_id: modelId.trim(),
        endpoint_id: endpoint === ENDPOINT_ANY ? null : Number(endpoint),
        vision,
        reasoning,
        enabled: true,
      });
      setModelId('');
      setModels([]);
      setCustomModel(false);
      setVision(false);
      setReasoning(false);
      return next;
    }, 'Model added.');
  };

  return (
    <form className="admin-add-endpoint" onSubmit={submit}>
      <h3>Add model</h3>
      <div className="admin-row">
        <select
          value={endpoint}
          disabled={busy || loadingModels}
          onChange={(e) => {
            setEndpoint(e.target.value);
            setModels([]);
            setModelId('');
            setDiscoveryKey('');
            setCustomModel(false);
            setDiscoveryError(null);
          }}
          aria-label="Endpoint for the new model"
        >
          <option value={ENDPOINT_ANY}>Any endpoint</option>
          {endpoints.map((ep) => (
            <option key={ep.id} value={String(ep.id)}>
              {ep.name}
            </option>
          ))}
        </select>
        {endpoint !== ENDPOINT_ANY && !hasEnabledKey && (
          <>
            <p className="admin-muted admin-model-discovery-note">
              This endpoint requires an API key to list its models. Save the key here; it will be
              stored securely and used for requests to this endpoint.
            </p>
            <input
              type="password"
              autoComplete="off"
              placeholder={`API key for ${selectedEndpoint?.name ?? 'this endpoint'}`}
              value={discoveryKey}
              onChange={(e) => setDiscoveryKey(e.target.value)}
              minLength={8}
              aria-label={`API key for ${selectedEndpoint?.name ?? 'selected endpoint'}`}
            />
            <button
              type="button"
              className="admin-btn"
              onClick={saveKeyAndLoadModels}
              disabled={busy || loadingModels || discoveryKey.trim().length < 8}
            >
              {loadingModels ? 'Saving and loading…' : 'Save key & load models'}
            </button>
          </>
        )}
        {endpoint !== ENDPOINT_ANY && hasEnabledKey && (
          <button
            type="button"
            className="admin-btn"
            onClick={loadModels}
            disabled={busy || loadingModels}
          >
            {loadingModels ? 'Loading…' : 'Load models'}
          </button>
        )}
        {models.length > 0 && !customModel ? (
          <select
            value={modelId}
            onChange={(e) => {
              if (e.target.value === '__custom_model_id__') {
                setCustomModel(true);
                setModelId('');
              } else {
                setModelId(e.target.value);
              }
            }}
            required
            aria-label="Select an available model"
            className="admin-grow"
          >
            <option value="">Select a model…</option>
            {models.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
            <option value="__custom_model_id__">Enter a model ID manually…</option>
          </select>
        ) : (
          <input
            placeholder="Model ID, e.g. gpt-4o-mini"
            value={modelId}
            onChange={(e) => setModelId(e.target.value)}
            required
            maxLength={200}
            className="admin-grow"
            list="admin-model-options"
            aria-label="Model ID"
          />
        )}
        {customModel && (
          <button
            type="button"
            className="admin-btn"
            onClick={() => {
              setCustomModel(false);
              setModelId('');
            }}
          >
            Choose from list
          </button>
        )}
      </div>
      <datalist id="admin-model-options">
        {MODEL_SUGGESTIONS.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
      {discoveryError && <p className="admin-muted">{discoveryError}</p>}
      <div className="admin-row">
        <label className="admin-toggle">
          <input type="checkbox" checked={vision} onChange={(e) => setVision(e.target.checked)} />
          vision (accepts images)
        </label>
        <label className="admin-toggle">
          <input
            type="checkbox"
            checked={reasoning}
            onChange={(e) => setReasoning(e.target.checked)}
          />
          reasoning (sends reasoning_effort: high)
        </label>
        <button type="submit" className="admin-btn" disabled={busy || !modelId.trim()}>
          Add model
        </button>
      </div>
    </form>
  );
}

// ── endpoints and keys ─────────────────────────────────────────────────────

function EndpointCard({
  endpoint,
  busy,
  run,
}: {
  endpoint: AdminEndpoint;
  busy: boolean;
  run: Run;
}) {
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
              onChange={(e) =>
                run(() => adminApi.patchEndpoint(endpoint.id, { enabled: e.target.checked }))
              }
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
        <span
          className={`admin-status admin-status--${keyView.enabled && keyView.cooldown_s <= 0 ? 'ok' : 'warn'}`}
        >
          {status}
        </span>
        {result && (
          <div className={result.ok ? 'admin-ok-text' : 'admin-error-text'}>
            {result.ok
              ? `Key accepted${result.latency_ms ? ` (${result.latency_ms} ms)` : ''}${result.reply ? `: "${result.reply.trim().slice(0, 80)}"` : ''}`
              : `Failed${result.status ? ` (${result.status})` : ''}: ${result.detail}`}
          </div>
        )}
      </td>
      <td className="admin-row admin-row--end">
        <label className="admin-toggle">
          <input
            type="checkbox"
            checked={keyView.enabled}
            disabled={busy}
            onChange={(e) =>
              run(() => adminApi.patchKey(keyView.id, { enabled: e.target.checked }))
            }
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
            if (window.confirm('Remove this key?'))
              void run(() => adminApi.deleteKey(keyView.id), 'Key removed.');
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
      <input
        placeholder="Label (optional)"
        value={label}
        onChange={(e) => setLabel(e.target.value)}
        maxLength={80}
      />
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
        <input
          placeholder="Name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          maxLength={80}
        />
        <input
          placeholder="https://api.example.com/v1"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          required
          minLength={8}
          maxLength={300}
          className="admin-grow"
        />
        <button
          type="submit"
          className="admin-btn"
          disabled={busy || !name.trim() || baseUrl.trim().length < 8}
        >
          Add endpoint
        </button>
      </div>
    </form>
  );
}

export default AdminPage;
