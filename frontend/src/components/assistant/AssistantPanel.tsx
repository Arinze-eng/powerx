/**
 * Editor assistant: a floating chat drawer. Each send runs a short agent loop:
 * the backend model replies (possibly with tool calls), the tool calls are run
 * here against the live editor, and their results go back as `tool` messages
 * until the model stops asking for tools.
 *
 * Act mode lets the model change the project and drive the simulator. It reads
 * the component reference first (read_component_skill); the server offers no
 * other tool until that read succeeds.
 * Suggest mode is text only; `File:` code blocks get an Apply button.
 * Both modes accept attached images when an enabled model can read them.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import {
  ApiError,
  assistantCapabilities,
  assistantBrowserComplete,
  BrowserCompletionUncertainError,
  type AssistantMode,
  type ChatMessage,
  type ContentPart,
  type ExecutionLocation,
} from '../../lib/aiApi';
import { copyText } from '../../lib/clipboard';
import { assistantJobsApi, assistantBrowserStepKind, isTerminalAssistantJob, validAssistantJobWorkspace, type AssistantJobView, type AssistantBrowserResult } from '../../lib/assistantJobsApi';
import { getToken } from '../../lib/authApi';
import { buildSavePayload } from '../../utils/projectPayload';
import { readLiveDraft, writeLiveDraft, clearLiveDraft, type AssistantLiveDraft } from '../../lib/assistantLiveDraft';
import { mayApplyLiveCheckpoint } from '../../lib/assistantLiveDecision';
import { ASSISTANT_WORKSPACE_EPOCH_KEY, currentAssistantWorkspaceEpoch, isAssistantWorkspaceEpochCurrent } from '../../lib/assistantWorkspaceEpoch';
import { beginBrowserAssistantTurn, endBrowserAssistantTurn, hasBrowserAssistantTurn } from '../../lib/browserAssistantTurn';
import { observeWireGeometryNormalization, isGeometrySyncContextSafe, canRebaseGeometry, type GeometrySyncContext } from '../../lib/wireGeometryNormalization';
import { browserSimulationBlock, runAssistantBrowserSimulation } from '../../lib/assistantBrowserSimulation';
import { runAssistantBrowserReadOnly } from '../../lib/assistantBrowserReadOnly';
import { BROWSER_SESSION_TOOLS, runAssistantBrowserSession, validSessionStep, type AssistantBrowserSessionStep } from '../../lib/assistantBrowserSession';
import { validBrowserStep } from '../../lib/assistantJobsApi';
import { applyFileOnlyCheckpoint } from '../../lib/assistantLiveFiles';
import { AUTH_CHANGED, OPEN_ASSISTANT_TASK, clearAssistantTaskSnapshot, setAssistantTaskSnapshot } from './assistantTaskStatus';
import { snapshotToWorkspacePayload } from '../../utils/simulationSnapshot';
import { useProjectStore } from '../../store/useProjectStore';
import { buildProjectContext } from './assistantContext';
import { applyProjectFile, executeAssistantTool } from './assistantTools';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { ComponentRegistry } from '../../services/ComponentRegistry';
import { newlyUnwiredPartIds } from './assistantWiring';
import {
  MAX_FIX_ROUNDS,
  designFeedback,
  getSpec,
  isMutatingTool,
  isDesignLocked,
  PROJECT_CHANGE_TOOLS,
  lockIntentFromText,
  resetDesignLoop,
  setDesignLocked,
  summarizeIssues,
} from './designLoop';
import { runElectricalCheck } from './electricalCheck';
import { useAssistantHistoryStore } from '../../store/useAssistantHistoryStore';
import {
  IMAGE_BUDGET_CHARS,
  MAX_IMAGES_PER_REQUEST,
  contentChars,
  imageChars,
  imageCount,
  imageToDataUrl,
  payloadFor,
  messageText,
} from './assistantContent';
import './AssistantPanel.css';

/**
 * Upper bound on model round-trips for one user message.
 *
 * Raised to 700 so a single instruction can carry a long build-then-debug
 * session (place parts, compile, read the errors, patch, recompile, simulate,
 * answer a serial prompt…) without the user having to re-send. The loop still
 * exits as soon as the model stops asking for tools, and the Stop button aborts
 * at any point, so a high ceiling costs nothing on an ordinary turn.
 */
const MAX_ROUNDS = 700;
const MAX_UNWIRED_CORRECTION_ROUNDS = 2;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

type UiItem =
  | { id: number; kind: 'user'; text: string; images: string[] }
  | { id: number; kind: 'assistant'; text: string; reasoning: string }
  | { id: number; kind: 'tool'; name: string; ok: boolean; summary: string }
  | { id: number; kind: 'error'; text: string }
  | { id: number; kind: 'notice'; text: string };

/** Fenced code block, with the `File: <path>` line directly above it if present. */
type Segment = { kind: 'text'; text: string } | { kind: 'code'; text: string; file: string | null };

const FILE_LINE = /^\s*`?File:\s*([^\s`]+)`?\s*$/i;

// Match the complete persisted snapshot, not the smaller autosave dirty hash:
// a wire coordinate or other field the latter omits must never be overwritten.
function liveWorkspaceFingerprint(): string {
  return JSON.stringify({ ...buildSavePayload(), active_board_id: useSimulatorStore.getState().activeBoardId });
}

// The AVR's observed UART baud is runtime telemetry, not an edit to the checkpoint.
function withoutRuntimeBaud(fingerprint: string): string {
  const snapshot = JSON.parse(fingerprint) as { boards_json?: string };
  const boards = JSON.parse(snapshot.boards_json ?? '[]') as Record<string, unknown>[];
  return JSON.stringify({ ...snapshot, boards_json: JSON.stringify(boards.map(({ serialBaudRate: _baud, ...board }) => board)) });
}

function formatJobProgress(event: unknown): string {
  if (event && typeof event === 'object') {
    const { type, name, ok } = event as { type?: unknown; name?: unknown; ok?: unknown };
    if (type === 'tool_started' && name === 'compile') return 'Compiling the active sketch…';
    if (type === 'tool_result' && name === 'compile') return ok ? 'Compilation passed.' : 'Compilation did not pass.';
    if (type === 'tool_result' && typeof name === 'string') return `${name.replaceAll('_', ' ')}: ${ok ? 'done' : 'not completed'}`;
    if (type === 'wiring_check') return 'Checking missing component connections…';
    if (type === 'wiring_incomplete') return 'Some component connections need review.';
    if (type === 'assistant') return 'Assistant response received.';
  }
  return JSON.stringify(event) ?? 'Working…';
}

function browserSessionStepKey(step: AssistantBrowserSessionStep): string {
  return JSON.stringify([step.id, step.revision, step.name, step.args_digest ?? null, step.arguments]);
}

function SessionWriteConfirmCard({
  jobId,
  step,
  confirmed,
  declining,
  disabled,
  onConfirm,
  onDecline,
}: {
  jobId: string;
  step: AssistantBrowserSessionStep;
  confirmed: boolean;
  declining: boolean;
  disabled: boolean;
  onConfirm: (key: string) => void;
  onDecline: (jobId: string, step: AssistantBrowserSessionStep, key: string) => void;
}) {
  const key = browserSessionStepKey(step);
  return <div className="ai-browser-confirm" role="group" aria-label="Confirm browser session action">
    <strong>{step.name.replaceAll('_', ' ')}</strong>
    <p>{BROWSER_SESSION_TOOLS[step.name].effect}</p>
    <pre>{JSON.stringify(step.arguments, null, 2)}</pre>
    {confirmed ? <div>Confirmed for this step only. Waiting for the linked browser…</div> : declining ? <div>Declining this action…</div> : <div className="ai-browser-confirm__actions">
      <button type="button" className="ai-btn" disabled={disabled} onClick={() => onConfirm(key)}>Run this action</button>
      <button type="button" className="ai-btn" disabled={disabled} onClick={() => onDecline(jobId, step, key)}>Decline</button>
    </div>}
  </div>;
}

function parseSegments(text: string): Segment[] {
  const out: Segment[] = [];
  const re = /```[^\n]*\n([\s\S]*?)(?:```|$)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    let before = text.slice(last, m.index);
    let file: string | null = null;
    const lines = before.replace(/\s+$/, '').split('\n');
    const tail = lines[lines.length - 1] ?? '';
    const fm = FILE_LINE.exec(tail);
    if (fm) {
      file = fm[1];
      lines.pop();
      before = lines.join('\n');
    }
    if (before.trim()) out.push({ kind: 'text', text: before });
    out.push({ kind: 'code', text: m[1].replace(/\n$/, ''), file });
    last = re.lastIndex;
    if (m[0].length === 0) re.lastIndex++;
  }
  const rest = text.slice(last);
  if (rest.trim()) out.push({ kind: 'text', text: rest });
  return out;
}

/**
 * Caps on one request, mirroring backend/app/ai/limits.py. Long sessions must
 * be trimmed client-side: the backend rejects an oversized transcript
 * outright, and the upstream bills every token in it on every round.
 */
const TRIM_MAX_MESSAGES = 400;
const TRIM_MAX_CHARS = 600_000;

/**
 * Drop the oldest turns so the request fits the caps, without ever cutting
 * into the middle of a tool exchange.
 *
 * A turn starts at a `user` message. We walk back from the newest message
 * until a cap would be exceeded (messages, text, image count, image size), then
 * cut at the nearest user boundary, so every `tool` message keeps the
 * `assistant` message that requested it. The last message is always kept: it
 * is what the model is answering.
 */
function trimHistory(history: ChatMessage[]): ChatMessage[] {
  if (history.length === 0) return history;
  let chars = 0;
  let images = 0;
  let imageSize = 0;
  let start = history.length;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    const cost = contentChars(m.content) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
    const imgs = imageCount(m.content);
    const size = imageChars(m.content);
    const tooMany = start - i >= TRIM_MAX_MESSAGES;
    const overText = chars + cost > TRIM_MAX_CHARS;
    const overImages =
      images + imgs > MAX_IMAGES_PER_REQUEST || imageSize + size > IMAGE_BUDGET_CHARS;
    if (i + 1 < history.length && (tooMany || overText || overImages)) break;
    chars += cost;
    images += imgs;
    imageSize += size;
    start = i;
  }
  // Walk forward to the first user message so a tool exchange is never split.
  while (start < history.length - 1 && history[start].role !== 'user') start++;
  return start === 0 ? history : history.slice(start);
}

/** Answer any tool call left without a result, so the next request stays valid. */
function closeDanglingToolCalls(history: ChatMessage[], reason: string): void {
  const answered = new Set(
    history.filter((m) => m.role === 'tool').map((m) => m.tool_call_id ?? ''),
  );
  for (const m of history) {
    if (m.role !== 'assistant') continue;
    for (const c of m.tool_calls ?? []) {
      if (!answered.has(c.id)) {
        history.push({
          role: 'tool',
          tool_call_id: c.id,
          content: JSON.stringify({ error: reason }),
        });
        answered.add(c.id);
      }
    }
  }
}

const FENCE_MISMATCH_NOTICE = 'Live updates and automatic restore are paused because a new workspace was started in this browser. Server assistant jobs continue; load a result manually with confirmation.';

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 429) {
      const wait = err.retryAfter
        ? ` Try again in about ${err.retryAfter}s.`
        : ' Try again shortly.';
      return `${err.message || 'Too many requests.'}${wait}`;
    }
    if (err.status === 413) return err.message || 'This request is too large.';
    if (err.status === 503) return err.message || 'The assistant is unavailable right now.';
    return err.message;
  }
  if (err instanceof Error) return err.message || 'Something went wrong.';
  return 'Something went wrong.';
}

/** Longer strings (a whole file, the component reference) are not shown in the tool row. */
const SUMMARY_STRING_MAX = 200;

function summarize(data: Record<string, unknown>): string {
  if (typeof data.error === 'string') return data.error;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string' && v.length > SUMMARY_STRING_MAX) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      parts.push(`${k}: ${String(v)}`);
    }
  }
  return parts.slice(0, 4).join(', ') || 'done';
}

function itemsFromHistory(history: ChatMessage[]): UiItem[] {
  return history.flatMap<UiItem>((message, index) => {
    const text = messageText(message.content);
    if (message.role === 'user') {
      const images = Array.isArray(message.content)
        ? message.content
            .filter((part) => part.type === 'image_url')
            .map((part) => part.image_url.url)
        : [];
      return [{ id: index + 1, kind: 'user' as const, text, images }];
    }
    if (message.role === 'assistant') {
      return text || message.tool_calls?.length
        ? [{ id: index + 1, kind: 'assistant' as const, text, reasoning: '' }]
        : [];
    }
    let ok = true;
    try {
      const data = JSON.parse(text) as { error?: unknown; ok?: boolean };
      ok = !data?.error && data?.ok !== false;
    } catch { /* Plain tool results are not necessarily JSON. */ }
    return [{
      id: index + 1,
      kind: 'tool' as const,
      name: 'tool result',
      ok,
      summary: text.slice(0, SUMMARY_STRING_MAX) || 'done',
    }];
  });
}

// The history converter currently declares an older component shape. Validate
// its JSON-derived values against the simulator store before replacing state.
type SimulatorComponents = Parameters<ReturnType<typeof useSimulatorStore.getState>['loadProjectState']>[0]['components'];
function isSimulatorComponents(value: unknown): value is SimulatorComponents {
  return Array.isArray(value) && value.every((component) =>
    component && typeof component === 'object' &&
    typeof component.id === 'string' && typeof component.metadataId === 'string' &&
    typeof component.x === 'number' && Number.isFinite(component.x) &&
    typeof component.y === 'number' && Number.isFinite(component.y) &&
    component.properties && typeof component.properties === 'object' && !Array.isArray(component.properties),
  );
}

// Use the broad image wildcard: mobile photo pickers may report HEIC or an
// empty subtype, and imageToDataUrl converts decodable formats to JPEG.
const IMAGE_TYPES = 'image/*';

export function AssistantPanel() {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<AssistantMode>('suggest');
  const [input, setInput] = useState('');
  const [items, setItems] = useState<UiItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState<Record<string, string>>({});
  /** Last code block copied, and whether the copy worked. Cleared after a short delay. */
  const [copied, setCopied] = useState<{ key: string; ok: boolean } | null>(null);
  /** Whether an enabled model can read images. null while the answer is pending. */
  const [vision, setVision] = useState<boolean | null>(null);
  /** Images attached to the message being composed, as JPEG data URLs. */
  const [pending, setPending] = useState<string[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [executionLocation, setExecutionLocation] = useState<ExecutionLocation | null>(null);
  const [checkingJobs, setCheckingJobs] = useState(false);
  const [job, setJob] = useState<AssistantJobView | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);
  const [reconnectNeeded, setReconnectNeeded] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [reconnectVersion, setReconnectVersion] = useState(0);
  const [authVersion, setAuthVersion] = useState(0);
  const jobOwner = useRef<string | null>(null);
  const handledJob = useRef<string | null>(null);
  const submitLock = useRef(false);
  const liveDraft = useRef<AssistantLiveDraft | null>(null);
  const liveVersion = useRef<number | null>(null);
  const liveRevision = useRef<string | null>(null);
  const liveHistory = useRef<string | null>(null);
  const recoveringLive = useRef(false);
  // Only an applied checkpoint can authorize render-settle rebases.
  const geometryLoad = useRef<{ draft: AssistantLiveDraft; version: number; exampleId: string | null } | null>(null);
  const [liveNotice, setLiveNotice] = useState<string | null>(null);
  const [liveApplied, setLiveApplied] = useState(false);
  const [browserNotice, setBrowserNotice] = useState<string | null>(null);
  const [confirmedSessionStep, setConfirmedSessionStep] = useState<string | null>(null);
  const [decliningSessionStep, setDecliningSessionStep] = useState<string | null>(null);
  const confirmedSessionStepRef = useRef<string | null>(null);
  const decliningSessionStepRef = useRef<string | null>(null);
  const browserController = useRef<AbortController | null>(null);
  const browserCancelJob = useRef<string | null>(null);
  // Keep local state through polling. Never retry an uncertain claim or result,
  // and never repeat a claimed browser operation.
  const browserAttempt = useRef<{ key: string; lease?: string; result?: AssistantBrowserResult; done?: boolean; resultDeadline?: number } | null>(null);

  const history = useRef<ChatMessage[]>([]);
  const sharedHistory = useAssistantHistoryStore((state) => state.history);
  const setSharedHistory = useAssistantHistoryStore((state) => state.setHistory);
  const historyHydrated = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const nextId = useRef(1);
  const listRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => observeWireGeometryNormalization(() => {
    const loaded = geometryLoad.current;
    const draft = liveDraft.current;
    // Avoid serializing the workspace when no assistant load can be rebased.
    if (!loaded || !draft || loaded.draft !== draft || !isAssistantWorkspaceEpochCurrent(draft.workspaceEpoch)) return;
    const snapshot = (): GeometrySyncContext => {
      const project = useProjectStore.getState();
      const sim = useSimulatorStore.getState();
      return {
        draft: liveDraft.current, loaded: geometryLoad.current,
        owner: jobOwner.current, token: getToken(), version: project.workspaceVersion,
        liveVersion: liveVersion.current, projectId: project.currentProject?.id ?? null,
        originProjectId: draft.projectId, exampleId: project.currentExampleId,
        recovering: recoveringLive.current,
        running: sim.running || sim.boards.some((board) => board.running),
        expected: draft.expectedHash, fingerprint: liveWorkspaceFingerprint(),
      };
    };
    const before = snapshot();
    if (!isGeometrySyncContextSafe(before) || before.expected !== before.fingerprint) return;
    return (writtenWiresJson) => {
      const after = snapshot();
      // The actual store value must also equal the normalizer's exact output:
      // a synchronous store subscriber may have made another edit in between.
      if (canRebaseGeometry(before, after, JSON.stringify(useSimulatorStore.getState().wires), writtenWiresJson)) {
        draft.expectedHash = after.fingerprint;
        const owner = jobOwner.current;
        if (owner) void writeLiveDraft(owner, { ...draft }).catch(() => {
          if (liveDraft.current === draft && jobOwner.current === owner) {
            setLiveNotice('Live edits are visible, but browser storage is unavailable for automatic reconnection.');
          }
        });
      }
    };
  }), []);

  const syncHistory = useCallback(() => {
    setSharedHistory(history.current);
  }, [setSharedHistory]);

  useEffect(() => {
    if (!historyHydrated.current) {
      history.current = sharedHistory.map((message) => ({ ...message }));
      if (sharedHistory.length) setItems(itemsFromHistory(sharedHistory));
      nextId.current = sharedHistory.length + 1;
      historyHydrated.current = true;
      return;
    }
    if (JSON.stringify(history.current) !== JSON.stringify(sharedHistory)) {
      history.current = sharedHistory.map((message) => ({ ...message }));
      setItems(itemsFromHistory(sharedHistory));
      nextId.current = Math.max(nextId.current, sharedHistory.length + 1);
    }
  }, [sharedHistory]);

  const push = useCallback((item: DistributiveOmit<UiItem, 'id'>) => {
    const id = nextId.current++;
    setItems((prev) => [...prev, { ...item, id } as UiItem]);
  }, []);

  // Keep the newest message in view.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items, busy]);

  // Abort any in-flight request when the panel unmounts.
  useEffect(() => () => abortRef.current?.abort(), []);

  // The header menu can open the very same panel and refresh its owner-scoped
  // latest job, including after the user returns in another tab or device.
  useEffect(() => {
    const openTask = () => { setOpen(true); setReconnectVersion((n) => n + 1); };
    const authChanged = () => { abortRef.current?.abort(); browserController.current?.abort(); clearAssistantTaskSnapshot(); setAuthVersion((n) => n + 1); };
    const storageChanged = (event: StorageEvent) => {
      if (event.key === 'powerx.auth.token' || event.key === null) authChanged();
      const draft = liveDraft.current;
      if ((event.key === ASSISTANT_WORKSPACE_EPOCH_KEY || event.key === null) &&
          draft && !isAssistantWorkspaceEpochCurrent(draft.workspaceEpoch)) {
        browserController.current?.abort();
        setLiveNotice(FENCE_MISMATCH_NOTICE);
      }
    };
    window.addEventListener(OPEN_ASSISTANT_TASK, openTask);
    window.addEventListener(AUTH_CHANGED, authChanged);
    window.addEventListener('storage', storageChanged);
    return () => {
      window.removeEventListener(OPEN_ASSISTANT_TASK, openTask);
      window.removeEventListener(AUTH_CHANGED, authChanged);
      window.removeEventListener('storage', storageChanged);
      clearAssistantTaskSnapshot();
    };
  }, []);

  useEffect(() => {
    const ownerMatches = !!getToken() && getToken() === jobOwner.current;
    setAssistantTaskSnapshot({ status: ownerMatches ? (job?.status ?? null) : null,
      checking: checkingJobs, error: reconnectNeeded || !!jobError });
  }, [job?.job_id, job?.status, checkingJobs, reconnectNeeded, jobError, authVersion]);

  // Recovery and latest lookup share one generation. This prevents a slow
  // recovery of an older job from hiding a newer account-wide active job.
  useEffect(() => {
    const owner = getToken();
    const ctrl = new AbortController();
    let alive = true;
    if (!owner && !open) return;
    if (jobOwner.current !== owner) {
      // Never show a previous account's conversation after switching users.
      if (jobOwner.current !== null) {
        history.current = [];
        setSharedHistory([]);
        setItems([]);
        nextId.current = 1;
      }
      handledJob.current = null;
      liveDraft.current = null;
      browserAttempt.current = null;
      browserCancelJob.current = null;
      setBrowserNotice(null);
      setJob(null);
    }
    setCheckingJobs(true);
    void (async () => {
      try {
        const candidate = owner ? (liveDraft.current ?? await readLiveDraft(owner, { includeStale: true })) : null;
        const draft = candidate && isAssistantWorkspaceEpochCurrent(candidate.workspaceEpoch) ? candidate : null;
        if (!alive || getToken() !== owner) return;
        if (candidate && !draft) setLiveNotice(FENCE_MISMATCH_NOTICE);
        // Discover the owner's latest job even while the panel is closed, so
        // the hamburger menu works after a browser restart without local state.
        if (open) {
          const capabilities = await assistantCapabilities(ctrl.signal);
          if (!alive || getToken() !== owner) return;
          setVision(capabilities.vision);
          const location = capabilities.execution_location;
          if (location !== 'browser' && location !== 'server' && location !== 'intermediary') throw new Error('Unknown assistant execution location.');
          setExecutionLocation(location);
        }
        let latest: AssistantJobView | null = null;
        if (owner) {
          try { latest = (await assistantJobsApi.latest()).job; }
          catch (err) {
            // The optional jobs endpoint may not exist on an older install.
            if (!(err instanceof ApiError && err.status === 404 && !draft)) throw err;
          }
        }
        if (!alive || getToken() !== owner) return;
        let linked: AssistantJobView | null = null;
        if (draft) {
          // Keep the identity of the lookup: another path may link this same
          // draft while the request is in flight.
          const lookupIdentity = { requestId: draft.requestId, jobId: draft.jobId };
          // A lost POST response still has an owner-scoped request ID.
          try {
            linked = draft.jobId ? await assistantJobsApi.get(draft.jobId) : await assistantJobsApi.byRequest(draft.requestId);
          } catch (err) {
            if (!(err instanceof ApiError && err.status === 404)) throw err;
            // The submission was not accepted (or the saved job was deleted).
            // Do not leave the user stuck behind a stale local draft.
            if (isAssistantWorkspaceEpochCurrent(draft.workspaceEpoch)) {
              if (liveDraft.current === draft && draft.jobId === lookupIdentity.jobId) liveDraft.current = null;
              try { await clearLiveDraft(owner!, lookupIdentity); } catch { /* storage unavailable */ }
            }
          }
          if (!alive || getToken() !== owner) return;
          if (linked && !draft.jobId) {
            draft.jobId = linked.job_id;
            try { await writeLiveDraft(owner!, { ...draft }); }
            catch { setLiveNotice('Browser storage is unavailable; this job may need manual reconnection.'); }
            if (!alive || getToken() !== owner) return;
          }
        }
        if (draft && !isAssistantWorkspaceEpochCurrent(draft.workspaceEpoch)) setLiveNotice(FENCE_MISMATCH_NOTICE);
        const chosen = latest && latest.job_id !== linked?.job_id ? latest : (linked ?? latest);
        if (linked && chosen?.job_id === linked.job_id && draft && isAssistantWorkspaceEpochCurrent(draft.workspaceEpoch)) {
          const resumed = liveDraft.current !== draft;
          liveDraft.current = draft;
          if (resumed || liveVersion.current === null) {
            liveVersion.current = useProjectStore.getState().workspaceVersion;
            liveRevision.current = null;
            liveHistory.current = JSON.stringify(history.current);
            recoveringLive.current = resumed;
          }
        } else if (draft && linked && chosen && chosen.job_id !== draft.jobId) {
          liveDraft.current = null;
          setLiveNotice('A newer assistant job exists. The previous job was not automatically loaded.');
        }
        jobOwner.current = owner;
        setJob(chosen && chosen.job_id !== handledJob.current ? chosen : null);
        setJobError(null);
        setReconnectNeeded(false);
      } catch (err) {
        if (!alive || ctrl.signal.aborted) return;
        setJobError(`Could not check assistant jobs: ${errorMessage(err)}`);
        // An eager background lookup must not disable browser-mode chat. When
        // the user opens the panel we retry and fail closed if recovery fails.
        setReconnectNeeded(open);
      } finally {
        if (alive) setCheckingJobs(false);
      }
    })();
    return () => { alive = false; ctrl.abort(); };
  }, [open, reconnectVersion, authVersion, setSharedHistory]);

  const jobId = job?.job_id;
  const jobStatus = job?.status;
  const polledStatus = useRef(jobStatus);
  useEffect(() => { polledStatus.current = jobStatus; }, [jobStatus]);

  // A timer and observation are local to this mount; stopping them does not
  // cancel the server job. Poll errors retain the job and offer retry.
  useEffect(() => {
    if (!jobId || reconnectNeeded || (!liveDraft.current && isTerminalAssistantJob(polledStatus.current ?? ''))) return;
    let alive = true;
    let timer: number | undefined;
    let browserBusy = false;
    let activeBrowserKey: string | null = null;
    let activeWorkspaceMatches: (() => boolean) | null = null;
    const id = jobId;
    const poll = async () => {
      const owner = jobOwner.current;
      const ownerMatches = () => alive && jobOwner.current === owner && getToken() === owner;
      if (!ownerMatches()) { browserController.current?.abort(); return; }
      try {
        let current = await assistantJobsApi.get(id);
        if (!ownerMatches()) { browserController.current?.abort(); return; }
        const draft = liveDraft.current;
        const projectStart = useProjectStore.getState();
        const beforeVersion = projectStart.workspaceVersion;
        const linked = () => !!owner && !!draft && draft.jobId === id && liveDraft.current === draft &&
          ownerMatches() && isAssistantWorkspaceEpochCurrent(draft.workspaceEpoch);
        const mayApply = () => {
          if (!draft || !linked()) return false;
          const project = useProjectStore.getState();
          const sim = useSimulatorStore.getState();
          const fingerprint = buildSavePayload();
          const pristine = !window.location.search && !project.currentProject && !project.currentExampleId &&
            sim.boards.length === 0 && sim.components.length === 0 && sim.wires.length === 0 &&
            !fingerprint.code && !(fingerprint.files ?? []).length;
          return mayApplyLiveCheckpoint({
            originProjectId: draft.projectId,
            currentProjectId: project.currentProject?.id ?? null,
            expectedHash: draft.expectedHash,
            submissionHash: draft.submissionHash,
            currentHash: liveWorkspaceFingerprint(),
            workspaceVersionMatches: beforeVersion === project.workspaceVersion && project.workspaceVersion === liveVersion.current &&
              project.currentExampleId === projectStart.currentExampleId,
            isReload: recoveringLive.current,
            pristineEmptyEditor: pristine,
            simulationRunning: sim.running || sim.boards.some((board) => board.running),
          });
        };
        const applyCheckpoint = (checkpoint: AssistantJobView, revision: string) => {
          if (!draft || !validAssistantJobWorkspace(checkpoint.workspace)) return false;
          const payload = snapshotToWorkspacePayload(checkpoint.workspace);
          if (!isSimulatorComponents(payload.components)) return false;
          if (liveRevision.current !== revision) {
            if (!applyFileOnlyCheckpoint(checkpoint.workspace)) {
              useSimulatorStore.getState().loadProjectState({ ...payload, components: payload.components });
            }
            const project = useProjectStore.getState();
            geometryLoad.current = { draft, version: project.workspaceVersion, exampleId: project.currentExampleId };
            liveVersion.current = project.workspaceVersion;
          }
          draft.expectedHash = liveWorkspaceFingerprint();
          liveRevision.current = revision;
          recoveringLive.current = false;
          setLiveApplied(true);
          setLiveNotice(null);
          window.dispatchEvent(new Event('powerx-assistant-workspace-restored'));
          if (liveHistory.current === JSON.stringify(history.current)) {
            const restored = checkpoint.messages.map((message) => ({ ...message }));
            if (isTerminalAssistantJob(checkpoint.status) && checkpoint.status !== 'completed') closeDanglingToolCalls(restored, 'Job did not finish; this tool call was not completed.');
            history.current = restored;
            liveHistory.current = JSON.stringify(restored);
            setSharedHistory(restored);
            setItems(itemsFromHistory(restored));
            nextId.current = restored.length + 1;
          }
          if (owner) void writeLiveDraft(owner, { ...draft }).catch(() => {
            if (linked()) setLiveNotice('Live edits are visible, but browser storage is unavailable for automatic reconnection.');
          });
          return true;
        };
        // Poll independently while the browser operation is running. A changed
        // server step/status fences the old lease and aborts its operation.
        const currentKey = current.status === 'waiting_browser' && current.browser_step &&
          current.workspace_revision === current.browser_step.revision
          ? JSON.stringify([id, current.browser_step]) : null;
        if (browserBusy && (currentKey !== activeBrowserKey || !linked())) {
          activeBrowserKey = null;
          browserController.current?.abort();
        } else if (browserBusy && activeWorkspaceMatches && !activeWorkspaceMatches()) {
          browserController.current?.abort();
        }
        const browserStep = async () => {
          if (browserCancelJob.current === id) return;
          // Older handoff responses had no location. A waiting_browser view with
          // a valid step is the legacy handoff signal; never override an explicit
          // server location with deployment-wide capabilities.
          const step = current.browser_step;
          if (current.execution_location === 'server' ||
              (current.execution_location === undefined && !step)) {
            setBrowserNotice('Browser execution is not enabled for this job.'); return;
          }
          if (!owner || !draft || !linked()) {
            setBrowserNotice('This browser is not linked to the job’s original workspace. Return to the linked editor, or cancel this job and submit again.');
            return;
          }
          if (!step || !validBrowserStep(step) || step.revision !== current.workspace_revision) {
            setBrowserNotice('Waiting for the matching browser checkpoint…');
            return;
          }
          const sessionStep = step.kind === 'session_v1' && validSessionStep(step) ? step : null;
          const sessionKey = sessionStep ? browserSessionStepKey(sessionStep) : null;
          if (sessionStep?.class === 'write' && sessionKey !== confirmedSessionStepRef.current) {
            setBrowserNotice('Confirm or decline this browser session action.');
            return;
          }
          if (sessionKey && sessionKey === decliningSessionStepRef.current) return;
          const key = JSON.stringify([id, step.id, step.revision]);
          const stepCurrent = () => ownerMatches() && activeBrowserKey === JSON.stringify([id, step]) && browserCancelJob.current !== id && linked();
          let attempt = browserAttempt.current;
          if (attempt?.key !== key) attempt = null;
          if (attempt?.done) return;
          if (!attempt?.result) {
            const blocked = browserSimulationBlock();
            if (blocked) { setBrowserNotice(blocked); return; }
            if (hasBrowserAssistantTurn() || browserController.current) {
              setBrowserNotice('Waiting for the editor’s current operation to finish.');
              return;
            }
            const explainBlocked = () => setBrowserNotice('The editor no longer matches the linked workspace. Save your work first, then return to the original workspace and revision; or cancel this job and submit again.');
            if (!mayApply()) { explainBlocked(); return; }
            const checkpoint = current.workspace ? current : await assistantJobsApi.checkpoint(id);
            if (!stepCurrent()) return;
            if (checkpoint.status !== 'waiting_browser' || checkpoint.workspace_revision !== step.revision ||
                checkpoint.browser_step?.id !== step.id || checkpoint.browser_step.revision !== step.revision ||
                JSON.stringify(checkpoint.browser_step) !== JSON.stringify(step)) {
              setBrowserNotice('Waiting for the matching browser checkpoint…');
              return;
            }
            const snapshot = validAssistantJobWorkspace(checkpoint.workspace) ? snapshotToWorkspacePayload(checkpoint.workspace) : null;
            if (!snapshot || !isSimulatorComponents(snapshot.components)) {
              setBrowserNotice(step.kind === 'esp_compile_v1' ? 'The browser checkpoint is invalid. No ESP GitHub Actions compile was started.' : 'The browser checkpoint is invalid. No browser operation was started.');
              return;
            }
            const stepKind = assistantBrowserStepKind(step, checkpoint.workspace);
            if (stepKind === 'invalid') {
              setBrowserNotice('The browser checkpoint has no unambiguous active board. No browser operation was started.');
              return;
            }
            const espStep = stepKind === 'esp' || stepKind === 'mismatch';
            if (!mayApply()) { explainBlocked(); return; }
            if (browserCancelJob.current === id || browserController.current || hasBrowserAssistantTurn() || browserSimulationBlock()) return;
            const beforeClaim = liveWorkspaceFingerprint();
            // A durable marker prevents a reload/other tab from replaying an uncertain claim.
            // The server lease remains the authoritative cross-tab exclusion (storage is not atomic).
            const marker = `powerx.assistant.browser-attempt.${key}`;
            const markerValue = `${Date.now()}-${Math.random()}`;
            // A marker left by a claim that never confirmed (network error, tab
            // closed, reload) must not block the step forever. The server lease
            // is the real exclusion; the marker only protects the immediate
            // retry window.
            const MARKER_TTL_MS = 90_000;
            try {
              const existing = localStorage.getItem(marker);
              if (existing) {
                const stamped = Number(existing.split('-')[0]);
                const fresh = Number.isFinite(stamped) && Date.now() - stamped < MARKER_TTL_MS;
                if (fresh) {
                  browserAttempt.current = { key, done: true };
                  setBrowserNotice('This browser step was already attempted. Waiting for the server.');
                  return;
                }
                // Stale marker: the earlier attempt is over. Fall through and retry.
                localStorage.removeItem(marker);
              }
              localStorage.setItem(marker, markerValue);
            } catch {
              setBrowserNotice('Browser storage is unavailable; this step cannot be claimed safely.');
              return;
            }
            const controller = new AbortController();
            browserController.current = controller;
            // Dispatch is the earliest possible server claim time. Start all
            // monotonic deadlines here rather than extending them by response latency
            // or letting wall-clock changes extend the lease.
            const started = performance.now();
            let leaseTimer = window.setTimeout(() => controller.abort(), 8_000);
            // A lost claim response is uncertain: never claim the same step again locally.
            browserAttempt.current = { key, done: true };
            try {
              setBrowserNotice(espStep ? 'Requesting the ESP GitHub Actions compile-only step…' : 'Requesting the browser step…');
              const lease = await assistantJobsApi.claimBrowserStep(id, step, owner, controller.signal);
              window.clearTimeout(leaseTimer);
              const leaseDeadline = started + lease.lease_seconds * 1000;
              const operationDeadline = leaseDeadline - 10_000;
              const resultDeadline = leaseDeadline - 4_000;
              leaseTimer = window.setTimeout(() => controller.abort(), Math.max(0, operationDeadline - performance.now()));
              if (!stepCurrent()) return;
              attempt = { key, lease: lease.lease_token, resultDeadline };
              browserAttempt.current = attempt;
              try {
                if (controller.signal.aborted || performance.now() >= operationDeadline || !stepCurrent() || !mayApply() ||
                    liveWorkspaceFingerprint() !== beforeClaim || hasBrowserAssistantTurn() || browserSimulationBlock()) {
                  attempt.result = { ok: false, error: espStep ? 'The linked editor changed or was busy before the ESP GitHub Actions compile could start.' : 'The linked editor changed or was busy before the simulation could start.' };
                } else if (!applyCheckpoint(checkpoint, step.revision)) {
                  attempt.result = { ok: false, error: 'The matching checkpoint could not be loaded.' };
                } else {
                  const version = liveVersion.current;
                  const matches = () => linked() && liveRevision.current === step.revision &&
                    useProjectStore.getState().workspaceVersion === version &&
                    (useProjectStore.getState().currentProject?.id ?? null) === draft.projectId &&
                    useProjectStore.getState().currentExampleId === projectStart.currentExampleId &&
                    useSimulatorStore.getState().activeBoardId === checkpoint.workspace?.active_board_id &&
                    (step.kind === 'readonly_v1' || step.kind === 'session_v1' ? liveWorkspaceFingerprint() === draft.expectedHash :
                      withoutRuntimeBaud(liveWorkspaceFingerprint()) === withoutRuntimeBaud(draft.expectedHash));
                  activeWorkspaceMatches = matches;
                  if (step.kind === 'readonly_v1') {
                    setBrowserNotice('Reading the linked workspace in this browser…');
                    attempt.result = await runAssistantBrowserReadOnly(step, matches, controller.signal);
                    if (!matches() || controller.signal.aborted) attempt.result = { ok: false, error: 'The read-only browser source changed or the operation was interrupted.' };
                  } else if (step.kind === 'session_v1') {
                    setBrowserNotice(sessionStep?.class === 'write'
                      ? `Running confirmed ${sessionStep.name.replaceAll('_', ' ')} action…`
                      : 'Reading the linked browser session…');
                    attempt.result = await runAssistantBrowserSession(step, matches, controller.signal,
                      sessionStep?.class !== 'write' || sessionKey === confirmedSessionStepRef.current);
                    if (!matches() || controller.signal.aborted) attempt.result = { ok: false, error: 'The linked browser source changed or the operation was interrupted.' };
                  } else if (espStep) {
                    setBrowserNotice('Running ESP GitHub Actions compile only…');
                    // This executor also supports AVR/Pico simulation. A mismatched
                    // checkpoint must never turn a compile-only step into a run.
                    attempt.result = stepKind === 'esp'
                      ? await runAssistantBrowserSimulation(step.seconds, owner, snapshot, matches, controller.signal, operationDeadline)
                      : { ok: false, error: 'The ESP GitHub Actions compile-only step does not match the active board.' };
                  } else {
                    setBrowserNotice('Building and observing serial in this browser…');
                    // The build can use 35s. Reserve 2s for setup/cleanup and
                    // shorten observation rather than run beyond the lease.
                    const seconds = Math.min(step.seconds, Math.max(0, (operationDeadline - performance.now() - 37_000) / 1000));
                    attempt.result = seconds > 0
                      ? await runAssistantBrowserSimulation(seconds, owner, snapshot, matches, controller.signal, operationDeadline)
                      : { ok: false, error: 'The browser step timed out before the simulation could start.' };
                  }
                  // Never forward a stale or late success, including from an
                  // executor that did not promptly honor its AbortSignal.
                  if (!matches() || controller.signal.aborted || performance.now() >= operationDeadline) {
                    attempt.result = { ok: false, error: 'The linked browser operation changed or was interrupted.' };
                  }
                  // Rebase only the observed runtime baud; do not accept user edits.
                  if (step.kind !== 'readonly_v1' && step.kind !== 'session_v1' && matches() && !controller.signal.aborted) {
                    draft.expectedHash = liveWorkspaceFingerprint();
                    void writeLiveDraft(owner, { ...draft }).catch(() => {});
                  }
                }
              } catch {
                attempt.result = { ok: false, error: espStep ? 'The browser could not run the ESP GitHub Actions compile.' : 'The browser could not run the linked simulation.' };
              }
            } catch (err) {
              if (!ownerMatches()) return;
              if (err instanceof ApiError && err.status === 409) {
                browserAttempt.current = { key, done: true };
                setBrowserNotice('This browser step was already claimed or is no longer current. Waiting for the server…');
              } else if (err instanceof ApiError && (err.status === 403 || err.status === 422)) {
                // These responses are returned before a claim is committed.
                // Don't erase a marker subsequently written by another tab.
                try { if (localStorage.getItem(marker) === markerValue) localStorage.removeItem(marker); } catch { /* stay conservative */ }
                setBrowserNotice(espStep ? 'The server rejected the claim. No ESP GitHub Actions compile was started.' : 'The server rejected the browser claim before it was made. No simulation was started.');
              } else {
                setBrowserNotice(espStep ? 'Could not confirm the claim. No ESP GitHub Actions compile was started; it will not be retried while the server resolves its status.' : 'Could not confirm the browser claim. No simulation was started; it will not be retried while the server resolves its status.');
              }
              return;
            } finally {
              activeWorkspaceMatches = null;
              window.clearTimeout(leaseTimer);
              if (browserController.current === controller) browserController.current = null;
            }
          }
          if (!attempt?.lease || !attempt.result || attempt.done || !stepCurrent()) return;
          // Do not replay a result when delivery is uncertain.
          attempt.done = true;
          // A fresh controller permits an interrupted operation to report its
          // failure even though the operation controller has been aborted.
          // The marker remains durable even if this delivery is uncertain.
          const delivery = new AbortController();
          browserController.current = delivery;
          const remaining = (attempt.resultDeadline ?? 0) - performance.now();
          if (remaining <= 0) {
            // The lease may still be live even though the local delivery budget
            // ran out. A dropped result leaves the server waiting for the full
            // lease, so make one short best-effort attempt instead of giving up.
            const graceTimer = window.setTimeout(() => delivery.abort(), 5_000);
            try {
              await assistantJobsApi.submitBrowserResult(id, step.id, attempt.lease, attempt.result, owner, delivery.signal);
              attempt.done = true;
              if (ownerMatches()) setBrowserNotice(attempt.result.ok ? 'Browser result sent. The server job is resuming.' :
                `${attempt.result.error} The server job is resuming.`);
            } catch {
              setBrowserNotice('Could not report the browser result. Waiting for the server to release the step.');
            } finally {
              window.clearTimeout(graceTimer);
              if (browserController.current === delivery) browserController.current = null;
            }
            return;
          }
          const deliveryTimer = window.setTimeout(() => delivery.abort(), remaining);
          try {
            await assistantJobsApi.submitBrowserResult(id, step.id, attempt.lease, attempt.result, owner, delivery.signal);
            attempt.done = true;
            if (ownerMatches()) setBrowserNotice(attempt.result.ok ? 'Browser result sent. The server job is resuming.' :
              `${attempt.result.error} The server job is resuming.`);
          } catch (err) {
            if (!ownerMatches()) return;
            if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
              attempt.done = true;
              setBrowserNotice('The server did not accept this browser result. Waiting for current job status.');
            } else {
              setBrowserNotice('Could not confirm the browser result. Waiting for current job status without retrying.');
            }
          } finally {
            window.clearTimeout(deliveryTimer);
            if (browserController.current === delivery) browserController.current = null;
          }
        };
        if (draft && !isAssistantWorkspaceEpochCurrent(draft.workspaceEpoch)) setLiveNotice(FENCE_MISMATCH_NOTICE);
        if (!browserBusy && current.status !== 'waiting_browser' && linked() && current.workspace_revision &&
            (liveRevision.current !== current.workspace_revision || isTerminalAssistantJob(current.status))) {
          const revision = current.workspace_revision;
          const checkpoint = current.workspace ? current : await assistantJobsApi.checkpoint(id);
          if (!ownerMatches()) return;
          // Use the full checkpoint's status if the worker advanced between reads.
          if (checkpoint.workspace_revision) current = checkpoint;
          if (current.status !== 'waiting_browser' && linked()) {
            if (!mayApply()) {
              setLiveNotice('Live updates paused to protect your current edits, project, or running simulation. Your server result is safe; load it manually when ready.');
              recoveringLive.current = false;
            } else if (!applyCheckpoint(checkpoint, checkpoint.workspace_revision ?? revision)) {
              setLiveNotice('The server checkpoint is invalid; your editor was not changed.');
            }
          }
        }
        if (!ownerMatches()) return;
        setJob((previous) => !previous || previous.job_id !== id ||
          (isTerminalAssistantJob(previous.status) && !isTerminalAssistantJob(current.status)) ? previous : current);
        setJobError(null);
        if (current.status === 'waiting_browser' && !browserBusy) {
          browserBusy = true;
          activeBrowserKey = currentKey;
          void browserStep().catch((err) => {
            if (ownerMatches()) setBrowserNotice(`Browser step failed: ${errorMessage(err)}`);
          }).finally(() => { browserBusy = false; activeBrowserKey = null; activeWorkspaceMatches = null; });
        } else if (current.status !== 'waiting_browser' && ownerMatches() && !browserBusy) {
          setBrowserNotice(null); browserAttempt.current = null;
        }
        if (!ownerMatches()) return;
        if (!isTerminalAssistantJob(current.status) || browserBusy) timer = window.setTimeout(poll, liveDraft.current ? 1500 : 5000);
        else window.dispatchEvent(new Event('credits-balance-update'));
      } catch (err) {
        if (ownerMatches()) {
          setJobError(`Could not check job status: ${errorMessage(err)}`);
          setReconnectNeeded(true);
        }
      }
    };
    void poll();
    return () => { alive = false; browserController.current?.abort(); if (timer !== undefined) window.clearTimeout(timer); };
  // Keep the simulation alive when opening/closing the drawer or when polling
  // updates the status for the same job. This panel stays mounted in EditorPage.
  }, [jobId, authVersion, reconnectNeeded, setSharedHistory]);

  const loadJob = useCallback(() => {
    if (!job || !isTerminalAssistantJob(job.status) || checkingJobs || reconnectNeeded || getToken() !== jobOwner.current) return;
    if (!validAssistantJobWorkspace(job.workspace) || !Array.isArray(job.messages) ||
        !job.messages.every((message) => message && ['user', 'assistant', 'tool'].includes(message.role) &&
          (message.content == null || typeof message.content === 'string' || (Array.isArray(message.content) && message.content.every((part) => part && (part.type === 'text' ? typeof part.text === 'string' : part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string')))) &&
          (message.tool_calls == null || (Array.isArray(message.tool_calls) && message.tool_calls.every((call) => call && typeof call.id === 'string' && call.function && typeof call.function.name === 'string' && typeof call.function.arguments === 'string'))))) {
      setJobError('The job returned an invalid workspace or conversation. Nothing was loaded.');
      return;
    }
    const partial = job.status !== 'completed';
    if (!window.confirm(`${partial ? 'Load the last committed partial result? The job did not complete and an interrupted operation may have an uncertain outcome.' : 'Load the completed assistant result?'} This replaces the current workspace and conversation, including any newer or unsaved edits.`)) return;
    try {
      const payload = snapshotToWorkspacePayload(job.workspace);
      if (!isSimulatorComponents(payload.components)) {
        throw new Error('The job returned invalid components. Nothing was loaded.');
      }
      useProjectStore.getState().clearCurrentProject();
      useSimulatorStore.getState().loadProjectState({ ...payload, components: payload.components });
      history.current = job.messages.map((message) => ({ ...message }));
      if (partial) closeDanglingToolCalls(history.current, 'Job did not finish; this tool call was not completed.');
      setSharedHistory(history.current);
      setItems(itemsFromHistory(history.current));
      nextId.current = history.current.length + 1;
      handledJob.current = job.job_id;
      liveDraft.current = null;
      liveRevision.current = null;
      if (jobOwner.current) void clearLiveDraft(jobOwner.current, { jobId: job.job_id }).catch(() => {});
      setJob(null);
      setJobError(null);
    } catch (err) {
      setJobError(`Could not load assistant result: ${errorMessage(err)}`);
    }
  }, [job, setSharedHistory, checkingJobs, reconnectNeeded]);

  const cancelJob = useCallback(async () => {
    if (!job || canceling || checkingJobs || reconnectNeeded || isTerminalAssistantJob(job.status) || getToken() !== jobOwner.current) return;
    const owner = jobOwner.current;
    const id = job.job_id;
    browserCancelJob.current = id;
    browserController.current?.abort();
    setCanceling(true);
    try {
      await assistantJobsApi.cancel(id);
      const updated = await assistantJobsApi.get(id);
      if (getToken() === owner && jobOwner.current === owner) {
        setJob((previous) => !previous || previous.job_id !== id || isTerminalAssistantJob(previous.status) ? previous : updated);
      }
    } catch (err) {
      if (browserCancelJob.current === id) browserCancelJob.current = null;
      setJobError(`Could not cancel job: ${errorMessage(err)}`);
    } finally { setCanceling(false); }
  }, [job, canceling, checkingJobs, reconnectNeeded]);

  const confirmSessionStep = useCallback((key: string) => {
    confirmedSessionStepRef.current = key;
    setConfirmedSessionStep(key);
    setBrowserNotice('Action confirmed for this step. The linked browser will claim and run it.');
  }, []);

  const declineSessionStep = useCallback(async (jobId: string, step: AssistantBrowserSessionStep, key: string) => {
    const owner = jobOwner.current;
    if (!owner || decliningSessionStepRef.current) return;
    decliningSessionStepRef.current = key;
    setDecliningSessionStep(key);
    try {
      await assistantJobsApi.declineBrowserStep(jobId, step, owner);
      setBrowserNotice('Action declined. The server job is resuming.');
    } catch (err) {
      decliningSessionStepRef.current = null;
      setDecliningSessionStep(null);
      setJobError(`Could not decline browser action: ${errorMessage(err)}`);
    }
  }, []);

  const runTurn = useCallback(
    async (text: string, images: string[]) => {
      const turnMode = mode;
      const ownerAtSend = getToken();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const ensureCurrent = () => {
        ctrl.signal.throwIfAborted();
        if (getToken() !== ownerAtSend) throw new Error('Account changed.');
      };
      try {
      let turnExecutionLocation: ExecutionLocation;
      try {
        // The admin can change deployment mode in another tab while this panel
        // remains open. Re-read the durable setting before choosing the
        // browser-only completion endpoint; otherwise the backend correctly
        // rejects the stale tab and the user sees a task-start failure.
        const capabilityController = new AbortController();
        const stopCapability = () => capabilityController.abort(ctrl.signal.reason);
        ctrl.signal.addEventListener('abort', stopCapability, { once: true });
        let timer: ReturnType<typeof setTimeout> | undefined;
        let capabilities;
        try {
          capabilities = await Promise.race([
            assistantCapabilities(capabilityController.signal),
            new Promise<never>((_, reject) => {
              const stop = () => reject(ctrl.signal.reason ?? new DOMException('Stopped', 'AbortError'));
              if (ctrl.signal.aborted) stop();
              else ctrl.signal.addEventListener('abort', stop, { once: true, signal: capabilityController.signal });
              timer = setTimeout(() => { reject(new Error('Capability request timed out.')); capabilityController.abort(); }, 20_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
          ctrl.signal.removeEventListener('abort', stopCapability);
          capabilityController.abort();
        }
        ensureCurrent();
        if (capabilities.execution_location !== 'browser' && capabilities.execution_location !== 'server' && capabilities.execution_location !== 'intermediary') {
          throw new Error('Unknown assistant execution location.');
        }
        turnExecutionLocation = capabilities.execution_location;
        if (turnExecutionLocation !== executionLocation) setExecutionLocation(turnExecutionLocation);
      } catch (err) {
        if (getToken() === ownerAtSend) {
          setInput((cur) => cur ? `${text}${text ? '\n' : ''}${cur}` : text);
          setPending((cur) => [...images, ...cur]);
        }
        if (!ctrl.signal.aborted && getToken() === ownerAtSend) {
          setJobError(`Could not verify assistant execution mode: ${errorMessage(err)}`);
          setReconnectNeeded(true);
        }
        abortRef.current = null;
        submitLock.current = false;
        setBusy(false);
        return;
      }
      const snapshot = history.current.length;
      const initialPartIds = new Set(
        useSimulatorStore.getState().components.map((part) => part.id),
      );
      let unwiredCorrectionRounds = 0;
      // Design loop: a successful hardware change this turn, the feedback rounds
      // used so far, and whether the last feedback round was answered with no change.
      let changed = false;
      let taskEffectsOccurred = false;
      let fixRounds = 0;
      let awaitingChange = false;
      if (turnMode === 'act') {
        const intent = lockIntentFromText(text);
        if (intent === 'lock') {
          setDesignLocked(true);
          push({
            kind: 'notice',
            text: 'Design locked. Parts, values and wires will not change until you ask to unlock.',
          });
        } else if (intent === 'unlock') {
          setDesignLocked(false);
          push({ kind: 'notice', text: 'Design unlocked.' });
        }
      }
      const content: ChatMessage['content'] = images.length
        ? ([
            ...(text ? [{ type: 'text' as const, text }] : []),
            ...images.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
          ] satisfies ContentPart[])
        : text;
      history.current.push({ role: 'user', content });
      syncHistory();
      push({ kind: 'user', text, images });
      setBusy(true);
      if (turnExecutionLocation !== 'browser') {
        // Use the owner verified by the latest-job check, not a newly read
        // token that may belong to an account switched during submission.
        const owner = jobOwner.current;
        try {
          const workspace = { ...buildSavePayload(), active_board_id: useSimulatorStore.getState().activeBoardId };
          const requestId = crypto.randomUUID();
          // Freeze all parts of the request before the first asynchronous draft write.
          const request = structuredClone({
            request_id: requestId,
            mode: turnMode,
            design_locked: isDesignLocked(),
            messages: payloadFor(turnMode, trimHistory(history.current)),
            context: { ...buildProjectContext(), browser_session_tools_v1: true } as unknown as Record<string, unknown>,
            workspace,
          });
          const baseline = liveWorkspaceFingerprint();
          // A blocked localStorage read is not a legacy null epoch. Submit the
          // server job anyway, but never create a recoverable/live link without
          // a reliably read workspace fence.
          let epoch: string | null;
          let hasEpoch = true;
          try { epoch = currentAssistantWorkspaceEpoch(); }
          catch { epoch = null; hasEpoch = false; }
          const draft: AssistantLiveDraft = { requestId, jobId: null,
            projectId: useProjectStore.getState().currentProject?.id ?? null,
            expectedHash: baseline, submissionHash: baseline, workspaceEpoch: epoch };
          liveDraft.current = hasEpoch ? draft : null;
          if (!hasEpoch) setLiveNotice('Browser workspace storage is unavailable. The server job can run, but live updates and automatic recovery are disabled; load the result manually.');
          liveVersion.current = useProjectStore.getState().workspaceVersion;
          liveRevision.current = null;
          liveHistory.current = JSON.stringify(history.current);
          recoveringLive.current = false;
          setLiveApplied(false);
          if (owner && hasEpoch) {
            try { await writeLiveDraft(owner, draft); }
            catch { ensureCurrent(); setLiveNotice('Browser storage is unavailable; the job can still run, but may need manual reconnection.'); }
          }
          ensureCurrent();
          const result = await assistantJobsApi.start(request, owner);
          ensureCurrent();
          if (!result.job_id || getToken() !== owner) throw new Error('Job submission could not be verified.');
          draft.jobId = result.job_id;
          if (owner && hasEpoch) {
            try { await writeLiveDraft(owner, { ...draft }); }
            catch { ensureCurrent(); setLiveNotice('Live sync works now, but browser storage is unavailable for automatic reconnection.'); }
          }
          ensureCurrent();
          setJob({ job_id: result.job_id, status: result.status, workspace: null, messages: [], events: [], error: null });
          // Even a terminal start response needs the full view before loading.
          if (isTerminalAssistantJob(result.status)) {
            const full = await assistantJobsApi.get(result.job_id);
            ensureCurrent();
            if (getToken() !== owner) throw new Error('Account changed.');
            setJob(full);
          }
          setJobError(null);
        } catch (err) {
          // The POST may have reached the server even if its response was lost.
          // Require a fresh latest check before any further submission.
          if (getToken() === ownerAtSend && !ctrl.signal.aborted) {
            setJobError(`Could not confirm job submission: ${errorMessage(err)}. Reconnect before sending again.`);
            setReconnectNeeded(true);
          }
        } finally {
          abortRef.current = null;
          submitLock.current = false;
          setBusy(false);
        }
        return;
      }
      beginBrowserAssistantTurn();
      abortRef.current = ctrl;

      try {
        for (let round = 0; round < MAX_ROUNDS; round++) {
          ensureCurrent();
          const reply = await assistantBrowserComplete(
            turnMode,
            payloadFor(turnMode, trimHistory(history.current)),
            buildProjectContext() as unknown as Record<string, unknown>,
            ctrl.signal,
          );
          ensureCurrent();
          const msg = reply.message;
          const reasoning = msg.reasoning ?? '';
          const calls = turnMode === 'suggest' ? [] : (msg.tool_calls ?? []);
          const text = msg.content ?? '';

          if (!calls.length && turnMode === 'act') {
            const sim = useSimulatorStore.getState();
            const wireableIds = new Set(
              sim.components
                .filter(
                  (part) =>
                    (ComponentRegistry.getInstance().getById(part.metadataId)?.pinCount ?? 0) > 0,
                )
                .map((part) => part.id),
            );
            const unconnectedIds = newlyUnwiredPartIds(
              initialPartIds,
              sim.components.map((part) => part.id),
              wireableIds,
              sim.wires,
            );
            if (unconnectedIds.length && unwiredCorrectionRounds < MAX_UNWIRED_CORRECTION_ROUNDS) {
              history.current.push({ role: 'assistant', content: msg.content ?? null });
              syncHistory();
              const shownIds = unconnectedIds.slice(0, 40).map((id) => id.slice(0, 128)).join(', ');
              const moreIds = unconnectedIds.length > 40 ? ` (${unconnectedIds.length - 40} more; inspect audit_wiring pages)` : '';
              const feedback =
                `Wiring completeness check: ${unconnectedIds.length} newly placed wireable component(s), including ${shownIds}${moreIds}, ` +
                `have no wires attached. Do not finish yet. Inspect their pins and the circuit intent, add the ` +
                `required connections with add_wire, then call audit_wiring. If a part is intentionally ` +
                `unconnected, explain why explicitly instead of claiming the circuit is fully wired.`;
              history.current.push({ role: 'user', content: feedback });
              syncHistory();
              unwiredCorrectionRounds++;
              push({
                kind: 'notice',
                text: `Checking wiring for ${unconnectedIds.length} unconnected component(s)…`,
              });
              continue;
            }
            if (unconnectedIds.length) {
              push({
                kind: 'notice',
                text: `Wiring check: ${unconnectedIds.length} component(s), including ${unconnectedIds.slice(0, 40).map((id) => id.slice(0, 128)).join(', ')}, still have no wires. The circuit may be incomplete; review the connections.`,
              });
            }

            ensureCurrent();
            const wiringAudit = await executeAssistantTool('audit_wiring', '{}');
            ensureCurrent();
            const blockers = Array.isArray(wiringAudit.data.blockers)
              ? wiringAudit.data.blockers
              : [];
            const auditSummary = wiringAudit.data.summary as { blocking_issues?: unknown } | undefined;
            const blockingCount = typeof auditSummary?.blocking_issues === 'number'
              ? auditSummary.blocking_issues : blockers.length;
            if (blockingCount && unwiredCorrectionRounds < MAX_UNWIRED_CORRECTION_ROUNDS) {
              history.current.push({ role: 'assistant', content: msg.content ?? null });
              syncHistory();
              const blockerText = blockers
                .slice(0, 12)
                .map((blocker) => {
                  if (!blocker || typeof blocker !== 'object') return String(blocker).slice(0, 128);
                  const item = blocker as Record<string, unknown>;
                  return `${String(item.kind ?? 'wiring_blocker').slice(0, 128)}: ${
                    item.component_id ? `${String(item.component_id).slice(0, 128)}.` : ''
                  }${String(item.pin ?? item.reason ?? '').slice(0, 128)}`;
                })
                .join('; ');
              const feedback =
                `Wiring audit found ${blockingCount} blocking issue(s); this page shows ${blockers.length}: ${blockerText}. ` +
                `Do not finish yet. Inspect the live parts and pins, resolve every invalid endpoint, ` +
                `duplicate wire, missing required pin, and power/ground return-path gap with add_wire ` +
                `or remove_wire as appropriate, then call audit_wiring again. Leave unused GPIOs, NC ` +
                `pins, and documented optional/spare pins unconnected when the circuit does not use them.`;
              history.current.push({ role: 'user', content: feedback });
              syncHistory();
              unwiredCorrectionRounds++;
              push({ kind: 'notice', text: `Resolving ${blockingCount} wiring blocker(s)…` });
              continue;
            }
            if (blockingCount) {
              push({
                kind: 'notice',
                text: `Wiring audit still reports ${blockingCount} blocker(s); review the circuit before relying on it.`,
              });
            }
          }

          if (!calls.length && turnMode === 'act' && (changed || getSpec().length > 0)) {
            ensureCurrent();
            const report = await runElectricalCheck();
            ensureCurrent();
            const wasChanged = changed;
            changed = false;
            const feedback = designFeedback(report, fixRounds, MAX_FIX_ROUNDS);
            if (!feedback) {
              if (report.solved && wasChanged) {
                push({ kind: 'notice', text: 'Modeled electrical checks found no errors or warnings in the analyzed snapshot. This does not establish physical safety; startup spikes and other hazards may not be covered.' });
              }
            } else {
              const issues = summarizeIssues(report);
              if (report.design_locked) {
                push({
                  kind: 'notice',
                  text: `Electrical check found ${issues.length} issue(s), but the design is locked, so nothing was changed: ${issues.join(' | ')}`,
                });
              } else if (awaitingChange && !wasChanged) {
                push({
                  kind: 'notice',
                  text: `Stopped: no change after the electrical check. Open issues: ${issues.join(' | ')}`,
                });
              } else if (fixRounds >= MAX_FIX_ROUNDS) {
                push({
                  kind: 'notice',
                  text: `Still open after ${MAX_FIX_ROUNDS} fix rounds: ${issues.join(' | ')}`,
                });
              } else {
                if (text.trim() || msg.reasoning?.trim()) {
                  push({ kind: 'assistant', text, reasoning: msg.reasoning ?? '' });
                }
                history.current.push({ role: 'assistant', content: msg.content ?? null });
                history.current.push({ role: 'user', content: feedback });
                syncHistory();
                fixRounds++;
                awaitingChange = true;
                push({
                  kind: 'notice',
                  text: `Electrical check: ${issues.length} open issue(s). Asking the assistant to fix them (round ${fixRounds} of ${MAX_FIX_ROUNDS}).`,
                });
                continue;
              }
            }
          }

          history.current.push({
            role: 'assistant',
            content: msg.content ?? null,
            ...(calls.length ? { tool_calls: calls } : {}),
          });
          syncHistory();
          // The reasoning is shown to the user but never sent back in the history.
          if (text.trim() || reasoning.trim()) push({ kind: 'assistant', text, reasoning });
          if (!calls.length) break;

          for (const call of calls) {
            ensureCurrent();
            const outcome = await executeAssistantTool(call.function.name, call.function.arguments);
            // An in-flight tool may already have changed the workspace; cancellation
            // only prevents subsequent work, it cannot undo that change.
            ensureCurrent();
            if (outcome.ok && isMutatingTool(call.function.name)) changed = true;
            if (
              outcome.ok &&
              (isMutatingTool(call.function.name) ||
                PROJECT_CHANGE_TOOLS.has(call.function.name) ||
                call.function.name === 'write_file')
            )
              taskEffectsOccurred = true;
            history.current.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify(outcome.data),
            });
            syncHistory();
            push({
              kind: 'tool',
              name: call.function.name,
              ok: outcome.ok,
              summary: summarize(outcome.data),
            });
          }

          if (round === MAX_ROUNDS - 1) {
            push({
              kind: 'notice',
              text: `Stopped after ${MAX_ROUNDS} steps. Send a message to continue.`,
            });
          }
        }
      } catch (err) {
        if (getToken() !== ownerAtSend) return;
        const stopped = ctrl.signal.aborted || (err instanceof Error && err.name === 'AbortError');
        closeDanglingToolCalls(history.current, stopped ? 'Stopped by the user.' : 'Interrupted.');
        syncHistory();
        if (stopped) {
          push({ kind: 'notice', text: 'Stopped. An in-flight model request may still complete and be billed, and an in-flight tool may already have changed the project. Sending again starts a new request.' });
        } else {
          // If nothing changed, restore the input; otherwise keep the transcript because earlier tool actions already happened.
          if (!(err instanceof BrowserCompletionUncertainError) && !taskEffectsOccurred && history.current.length > snapshot && history.current[snapshot]?.role === 'user') {
            history.current.length = snapshot;
            syncHistory();
            setInput((cur) => (cur ? cur : text));
            setPending((cur) => (cur.length ? cur : images));
            setItems((prev) => {
              // Remove the echoed user bubble for the failed turn.
              const idx = [...prev].reverse().findIndex((i) => i.kind === 'user');
              if (idx === -1) return prev;
              const real = prev.length - 1 - idx;
              return prev.filter((_, i) => i !== real);
            });
          }
          if (taskEffectsOccurred) push({ kind: 'notice', text: 'Some task changes were already applied and remain on the canvas or in files. The conversation was kept; check the project before retrying.' });
          push({ kind: 'error', text: errorMessage(err) });
        }
      } finally {
        abortRef.current = null;
        endBrowserAssistantTurn();
        submitLock.current = false;
        setBusy(false);
      }
      } catch (err) {
        if (getToken() === ownerAtSend && !ctrl.signal.aborted) {
          setJobError(`Could not start assistant turn: ${errorMessage(err)}`);
        }
      } finally {
        if (abortRef.current === ctrl) abortRef.current = null;
        submitLock.current = false;
        setBusy(false);
      }
    },
    [mode, push, syncHistory, executionLocation],
  );

  const send = useCallback(() => {
    const text = input.trim();
    if (executionLocation === null || (!text && pending.length === 0) || busy || checkingJobs || reconnectNeeded || job || submitLock.current) return;
    if (executionLocation !== 'browser' && getToken() !== jobOwner.current) {
      setJobError('Your account changed. Reconnect to check your assistant jobs.');
      setReconnectNeeded(true);
      return;
    }
    submitLock.current = true;
    setBusy(true);
    const images = pending;
    setInput('');
    setPending([]);
    setAttachError(null);
    void runTurn(text, images);
  }, [input, pending, busy, checkingJobs, reconnectNeeded, job, runTurn, executionLocation]);

  const clearChat = useCallback(() => {
    abortRef.current?.abort();
    history.current = [];
    useAssistantHistoryStore.getState().clearHistory();
    resetDesignLoop();
    setItems([]);
    setApplied({});
    setPending([]);
    setAttachError(null);
  }, []);

  /** Convert and queue files, respecting the per-message cap. Shared by the
   * file picker and clipboard paste so the two cannot drift. */
  const addImages = async (files: File[]) => {
    if (files.length === 0) return;
    const room = MAX_IMAGES_PER_REQUEST - pending.length;
    if (room <= 0) {
      setAttachError(`Up to ${MAX_IMAGES_PER_REQUEST} images per message.`);
      return;
    }
    setAttachError(
      files.length > room
        ? `Only ${room} more image${room === 1 ? '' : 's'} fit in one message.`
        : null,
    );
    try {
      const urls: string[] = [];
      for (const file of files.slice(0, room)) urls.push(await imageToDataUrl(file));
      setPending((cur) => [...cur, ...urls].slice(0, MAX_IMAGES_PER_REQUEST));
    } catch (err) {
      setAttachError(errorMessage(err));
    }
  };

  const onFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    await addImages(files);
  };

  // Paste a screenshot straight into the composer. Only intercept when the
  // clipboard actually holds an image and attach is allowed, so pasting text
  // behaves exactly as before.
  const onPaste = async (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const files = items
      .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
      .map((it) => it.getAsFile())
      .filter((f): f is File => f !== null);
    if (files.length === 0) return;
    e.preventDefault();
    if (!canAttach) {
      setAttachError(
        vision === true
          ? 'This model cannot read images yet.'
          : 'Images need a model that can read them.',
      );
      return;
    }
    await addImages(files);
  };

  const removePending = (index: number) => {
    setPending((cur) => cur.filter((_, i) => i !== index));
    setAttachError(null);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  const applyBlock = (file: string, content: string, key: string) => {
    const outcome = applyProjectFile(file, content);
    setApplied((prev) => ({
      ...prev,
      [key]: outcome.ok ? 'applied' : outcome.data.error ? String(outcome.data.error) : 'failed',
    }));
  };

  const copyBlock = async (content: string, key: string) => {
    const ok = await copyText(content);
    setCopied({ key, ok });
    window.setTimeout(() => setCopied((prev) => (prev?.key === key ? null : prev)), 1600);
  };

  const blocked = executionLocation === null || busy || checkingJobs || reconnectNeeded || !!job;
  const canAttach = vision === true && !blocked && pending.length < MAX_IMAGES_PER_REQUEST;
  const attachTitle =
    vision === null
      ? 'Checking image support…'
      : vision
        ? `Attach an image (up to ${MAX_IMAGES_PER_REQUEST})`
        : 'Images need a model that can read them. Ask the admin to enable one.';

  const rendered = useMemo(
    () =>
      items.map((item) => {
        if (item.kind === 'user') {
          return (
            <div key={item.id} className="ai-msg ai-msg--user">
              {item.images.length > 0 && (
                <div className="ai-msg__images">
                  {item.images.map((src, i) => (
                    <img key={i} src={src} alt={`Attached image ${i + 1}`} />
                  ))}
                </div>
              )}
              {item.text && <span>{item.text}</span>}
            </div>
          );
        }
        if (item.kind === 'assistant') {
          return (
            <div key={item.id} className="ai-msg ai-msg--assistant">
              {item.reasoning.trim() && (
                <details className="ai-thinking">
                  <summary>Thinking</summary>
                  <div className="ai-thinking__body">{item.reasoning}</div>
                </details>
              )}
              {parseSegments(item.text).map((seg, i) =>
                seg.kind === 'text' ? (
                  <div key={i} className="ai-text">
                    {seg.text}
                  </div>
                ) : (
                  <div key={i} className="ai-code">
                    <div className="ai-code__bar">
                      <span>{seg.file ?? 'code'}</span>
                      <span className="ai-code__actions">
                        <button
                          type="button"
                          className="ai-btn ai-btn--small"
                          aria-label="Copy code"
                          onClick={() => void copyBlock(seg.text, `${item.id}-${i}`)}
                        >
                          {copied?.key === `${item.id}-${i}`
                            ? copied.ok
                              ? 'Copied'
                              : 'Copy failed'
                            : 'Copy'}
                        </button>
                        {seg.file && (
                          <button
                            type="button"
                            className="ai-btn ai-btn--small"
                            disabled={blocked || applied[`${item.id}-${i}`] === 'applied'}
                            onClick={() =>
                              applyBlock(seg.file as string, seg.text, `${item.id}-${i}`)
                            }
                          >
                            {applied[`${item.id}-${i}`] === 'applied' ? 'Applied' : 'Apply'}
                          </button>
                        )}
                      </span>
                    </div>
                    <pre>
                      <code>{seg.text}</code>
                    </pre>
                    {applied[`${item.id}-${i}`] && applied[`${item.id}-${i}`] !== 'applied' && (
                      <div className="ai-note ai-note--error">{applied[`${item.id}-${i}`]}</div>
                    )}
                  </div>
                ),
              )}
            </div>
          );
        }
        if (item.kind === 'tool') {
          return (
            <div key={item.id} className={`ai-tool ${item.ok ? '' : 'ai-tool--fail'}`}>
              <span className="ai-tool__mark">{item.ok ? '✓' : '✕'}</span>
              <code>{item.name}</code>
              <span className="ai-tool__summary">{item.summary}</span>
            </div>
          );
        }
        if (item.kind === 'error') {
          return (
            <div key={item.id} className="ai-note ai-note--error">
              {item.text}
            </div>
          );
        }
        return (
          <div key={item.id} className="ai-note">
            {item.text}
          </div>
        );
      }),
    [items, blocked, applied, copied],
  );

  return (
    <div
      className="ai-root"
      onKeyDown={(e) => e.stopPropagation()}
      onKeyUp={(e) => e.stopPropagation()}
    >
      {!open && (
        <button
          type="button"
          className="ai-fab"
          onClick={() => { setCheckingJobs(true); setOpen(true); }}
          aria-label="Open assistant"
        >
          AI
        </button>
      )}
      {open && (
        <section className="ai-drawer" aria-label="Assistant">
          <header className="ai-header">
            <span className="ai-title">Assistant</span>
            <div className="ai-modes" role="group" aria-label="Mode for the next message">
              <button
                type="button"
                className={mode === 'act' ? 'is-on' : ''}
                onClick={() => setMode('act')}
                title={executionLocation === 'server' ? 'Offline snapshot edits and Uno, Nano, or Mega compile checks' : 'Tools can edit the project and run the simulator'}
              >
                Act
              </button>
              <button
                type="button"
                className={mode === 'suggest' ? 'is-on' : ''}
                onClick={() => setMode('suggest')}
                title="Text only. Apply file suggestions yourself"
              >
                Suggest
              </button>
            </div>
            <button
              type="button"
              className="ai-icon"
              onClick={clearChat}
              disabled={blocked}
              title="Clear chat; the current project remains in assistant context"
            >
              Clear
            </button>
            <button
              type="button"
              className="ai-icon"
              onClick={() => setOpen(false)}
              aria-label="Close assistant"
            >
              ×
            </button>
          </header>

          <div className="ai-list" ref={listRef}>
            {items.length === 0 && (
              <div className="ai-empty">
                {mode === 'act'
                  ? executionLocation === 'server'
                    ? 'Act mode: I can edit an offline workspace snapshot. I can check compilation for Arduino Uno, Nano, and Mega. Live simulation and some editor tools are unavailable.'
                    : executionLocation === 'intermediary'
                      ? 'Act mode: I can edit a server snapshot, ask this browser to observe supported simulator serial output, or request an ESP GitHub Actions compile-only check.'
                      : 'Act mode: I can read and edit files, place parts and wires, compile and run the simulation.'
                  : 'Suggest mode: I answer in text. File suggestions get an Apply button.'}
              </div>
            )}
            {rendered}
            {executionLocation === 'intermediary' && <div className="ai-note">The server runs the job and pauses for supported browser simulator checks or ESP GitHub Actions compile-only checks. Keep the linked editor tab visible; this drawer can be closed.</div>}
            {executionLocation === 'server' && <div className="ai-note">Server jobs keep working after you close the browser. Committed edits appear in this editor while it is safe to sync; your newer edits are never overwritten automatically.</div>}
            {liveNotice && <div className="ai-note ai-note--error" role="alert">{liveNotice}</div>}
            {checkingJobs && <div className="ai-note">Checking assistant jobs…</div>}
            {job && (
              <div className="ai-note" role="status">
                Server job: {job.status === 'waiting_browser' ? (job.browser_step?.kind === 'esp_compile_v1' ? 'Waiting for ESP GitHub Actions compile-only step' : 'Waiting for browser step') : job.status}
                {job.status === 'waiting_browser' && <div>{browserNotice ?? 'Checking the linked editor and checkpoint…'}</div>}
                {job.status === 'waiting_browser' && job.browser_step?.kind === 'session_v1' && validSessionStep(job.browser_step) && job.browser_step.class === 'write' && <SessionWriteConfirmCard
                  jobId={job.job_id}
                  step={job.browser_step}
                  confirmed={confirmedSessionStep === browserSessionStepKey(job.browser_step)}
                  declining={decliningSessionStep === browserSessionStepKey(job.browser_step)}
                  disabled={canceling || checkingJobs || reconnectNeeded}
                  onConfirm={confirmSessionStep}
                  onDecline={declineSessionStep}
                />}
                {Array.isArray(job.events) && job.events.length > 0 && (
                  <div>Latest progress: {typeof job.events[job.events.length - 1] === 'string'
                    ? job.events[job.events.length - 1] as string
                    : formatJobProgress(job.events[job.events.length - 1])}</div>
                )}
                {job.error != null && <div className="ai-note ai-note--error">{typeof job.error === 'string' ? job.error : JSON.stringify(job.error)}</div>}
                {isTerminalAssistantJob(job.status) && <button type="button" className="ai-btn" disabled={checkingJobs || reconnectNeeded} onClick={loadJob}>{liveApplied ? 'Reload result' : job.status === 'completed' ? 'Load result' : 'Load partial result'}</button>}
                {isTerminalAssistantJob(job.status) && <button type="button" className="ai-btn" disabled={checkingJobs || reconnectNeeded} onClick={() => { handledJob.current = job.job_id; liveDraft.current = null; liveRevision.current = null; if (jobOwner.current) void clearLiveDraft(jobOwner.current, { jobId: job.job_id }).catch(() => {}); setJob(null); }}>Dismiss result</button>}
                {!isTerminalAssistantJob(job.status) && <button type="button" className="ai-btn" disabled={canceling || checkingJobs || reconnectNeeded} onClick={() => void cancelJob()}>{canceling ? 'Canceling…' : 'Cancel job'}</button>}
              </div>
            )}
            {jobError && <div className="ai-note ai-note--error" role="alert">{jobError}</div>}
            {reconnectNeeded && <button type="button" className="ai-btn" onClick={() => { setCheckingJobs(true); setReconnectVersion((n) => n + 1); }}>Reconnect</button>}
            {busy && <div className="ai-note">Working…</div>}
          </div>

          <div className="ai-compose-wrap">
            {(pending.length > 0 || attachError) && (
              <div className="ai-pending">
                {pending.map((src, i) => (
                  <div key={i} className="ai-thumb">
                    <img src={src} alt={`Image ${i + 1} to send`} />
                    <button
                      type="button"
                      className="ai-thumb__remove"
                      aria-label={`Remove image ${i + 1}`}
                      onClick={() => removePending(i)}
                      disabled={busy}
                    >
                      ×
                    </button>
                  </div>
                ))}
                {attachError && <div className="ai-note ai-note--error">{attachError}</div>}
              </div>
            )}
            <div className="ai-compose">
              <input
                ref={fileRef}
                type="file"
                accept={IMAGE_TYPES}
                multiple
                hidden
                onChange={onFiles}
                aria-hidden="true"
                tabIndex={-1}
              />
              <button
                type="button"
                className="ai-btn ai-attach"
                onClick={() => fileRef.current?.click()}
                disabled={!canAttach}
                title={attachTitle}
                aria-label="Attach image"
              >
                Image
              </button>
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
                placeholder={
                  vision === true
                    ? 'Ask a question — paste or attach an image…'
                    : mode === 'act'
                      ? 'Ask me to change the project…'
                      : 'Ask a question…'
                }
                rows={2}
                maxLength={4000}
              />
              {busy ? (
                executionLocation !== 'browser' ? (
                  <button type="button" className="ai-btn" disabled>Submitting…</button>
                ) : (
                  <button type="button" className="ai-btn" onClick={() => abortRef.current?.abort()}>
                    Stop
                  </button>
                )
              ) : (
                <button
                  type="button"
                  className="ai-btn ai-btn--primary"
                  onClick={send}
                  disabled={blocked || (!input.trim() && pending.length === 0)}
                >
                  Send
                </button>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

export default AssistantPanel;
