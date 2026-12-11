/** The one operation permitted by an Intermediary browser lease. No generic tool dispatch. */
import { getApiBase } from './apiBase';
import type { AssistantBrowserResult } from './assistantJobsApi';
import { compileAuthHeaders } from './compileAuth';
import { getToken } from './authApi';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';
import { useCompileProgressStore } from '../store/useCompileProgressStore';
import { useEditorStore } from '../store/useEditorStore';
import { useProjectStore } from '../store/useProjectStore';
import { verifyHexChecksum } from '../utils/hexParser';
import { deviceFiles } from '../utils/projectOnlyFiles';
import { BOARD_KIND_FQBN, type BoardInstance } from '../types/board';
import { implicitBoardOptions } from '../types/boardOptions';
import { manifestFieldFor } from '../services/compilation';
import { isChipProgramFile } from '../services/romCompileService';
import type { WorkspacePayload } from '../utils/simulationSnapshot';

const AVR_KINDS = ['arduino-uno', 'arduino-nano', 'arduino-mega'] as const;
const MAX_SECONDS = 10;
const MAX_SERIAL_BYTES = 8_000;
const BUILD_TIMEOUT_MS = 35_000; // Leave room for observation and result within the 60s lease.

const failure = (error: string): AssistantBrowserResult => ({ ok: false, error });
const running = (sim: ReturnType<typeof useSimulatorStore.getState>) => sim.running || sim.boards.some(b => b.running);

export function browserSimulationBlock(): string | null {
  if (document.visibilityState === 'hidden') return 'Show the linked editor tab to let the browser simulator run.';
  if (running(useSimulatorStore.getState())) return 'Stop your running simulation to let the assistant continue.';
  return null;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}


// Fetch implementations (including test doubles) can ignore the abort signal.
// Do not let a stuck request or response body hold the browser lease forever.
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const stop = () => { signal.removeEventListener('abort', stop); reject(signal.reason); };
    signal.addEventListener('abort', stop, { once: true });
    promise.then(value => { signal.removeEventListener('abort', stop); resolve(value); },
      error => { signal.removeEventListener('abort', stop); reject(error); });
    if (signal.aborted) stop();
  });
}

function buildSettings(board: BoardInstance): string {
  return JSON.stringify({ kind: board.boardKind, group: board.activeFileGroupId,
    language: board.languageMode ?? 'arduino', options: board.boardOptions ?? null,
    spiffs: board.spiffsFiles ?? null, libraries: board.libraries ?? null });
}

function sketchFiles(files: { name: string; content: string }[]) {
  return deviceFiles(files.filter(f => !isChipProgramFile(f.name)))
    .map(({ name, content }) => ({ name, content }));
}

/** The existing AVR HEX loader only addresses the low 64 KiB. Refuse an
 * image it would silently misload rather than report serial from wrong code. */
function supportedAvrHex(value: string, kind: typeof AVR_KINDS[number]): boolean {
  if (value.length > 256_000) return false;
  let hasData = false;
  let ended = false;
  for (const line of value.trim().split(/\r?\n/)) {
    if (ended || !/^:(?:[0-9a-f]{2}){5,}$/i.test(line) || !verifyHexChecksum(line)) return false;
    const count = Number.parseInt(line.slice(1, 3), 16);
    const address = Number.parseInt(line.slice(3, 7), 16);
    const type = Number.parseInt(line.slice(7, 9), 16);
    if (line.length !== 11 + 2 * count) return false;
    if (type === 0) {
      if (address + count > (kind === 'arduino-mega' ? 0x10000 : 0x8000)) return false;
      if (count) hasData = true;
    } else if (type === 1 && count === 0) ended = true;
    else if ((type === 2 || type === 4) && count === 2 && line.slice(9, 13) === '0000') continue;
    else if ((type === 3 || type === 5) && count === 4) continue;
    else return false;
  }
  return hasData && ended;
}

async function compileAvr(boardKind: typeof AVR_KINDS[number], files: { name: string; content: string }[],
  board: BoardInstance, context: { projectId: string | null; exampleId: string | null; customWifiSsids: string[] | null },
  signal: AbortSignal, mayContinue: () => boolean): Promise<string | null> {
  // The standard compiler endpoints, but deliberately not the toolbar Run command:
  // it can queue delayed auto-run, switch execution lanes, and run custom chips.
  const compile = async (path: string, body?: object) => {
    if (!mayContinue()) throw new Error('Workspace changed.');
    const url = `${getApiBase()}/compile/${path}`;
    signal.throwIfAborted();
    const response = await abortable(fetch(url, { signal, credentials: 'include',
      headers: { ...compileAuthHeaders(url), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) }), signal);
    if (!response.ok) throw new Error('Compiler request failed.');
    const data = await abortable(response.json(), signal);
    if (!mayContinue()) throw new Error('Workspace changed.');
    return data;
  };
  const { job_id: id } = await compile('start', {
    files, board_fqbn: BOARD_KIND_FQBN[boardKind], board_kind: boardKind, initiated_by: 'agent',
    // Match compileCode's three-state manifest and board option translation.
    board_options: board.boardOptions ? { ...board.boardOptions } : implicitBoardOptions(boardKind),
    spiffs_files: board.spiffsFiles?.length ? board.spiffsFiles.map(f => ({ name: f.name, content_b64: f.contentB64 })) : null,
    libraries: manifestFieldFor(board.libraries), language: null,
    project_id: context.projectId, example_id: context.exampleId, custom_wifi_ssids: context.customWifiSsids,
    compile_backend: 'server', for_hardware: false,
  });
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  for (;;) {
    await delay(750, signal);
    const { state, result } = await compile(`status/${id}`);
    if (state === 'done') return result?.success === true && typeof result.hex_content === 'string' &&
      supportedAvrHex(result.hex_content, boardKind) ? result.hex_content : null;
    if (state !== 'pending' && state !== 'running') return null;
  }
}

export async function runAssistantBrowserSimulation(seconds: number, owner: string,
  checkpoint: WorkspacePayload, checkpointStillCurrent: () => boolean, signal: AbortSignal): Promise<AssistantBrowserResult> {
  if (signal.aborted || !Number.isFinite(seconds) || seconds <= 0) return failure('Browser simulation was interrupted or requested for an invalid duration.');
  const deadline = Date.now() + 48_000; // reserve time for lease result delivery
  const sim = useSimulatorStore.getState();
  const board = sim.boards.find(b => b.id === sim.activeBoardId);
  const kind = AVR_KINDS.find(k => k === board?.boardKind);
  if (!board || !kind || (board.languageMode && board.languageMode !== 'arduino')) {
    return failure('Browser serial observation supports an active Arduino Uno, Nano, or Mega sketch only.');
  }
  if (sim.components.some(part => part.metadataId === 'custom-chip') ||
      checkpoint.components.some(part => 'metadataId' in part && part.metadataId === 'custom-chip')) {
    return failure('Browser serial observation does not run programmable custom chips.');
  }
  const id = board.id;
  const target = checkpoint.boards.find(b => b.id === checkpoint.activeBoardId);
  if (!target || target.id !== id || target.boardKind !== kind || target.activeFileGroupId !== board.activeFileGroupId) {
    return failure('The active simulator board does not match the browser checkpoint.');
  }
  const runtime = getBoardSimulator(id);
  if ((target.libraries != null && (!Array.isArray(target.libraries) || target.libraries.some(v => typeof v !== 'string'))) ||
      (target.boardOptions != null && (typeof target.boardOptions !== 'object' || Array.isArray(target.boardOptions))) ||
      (target.spiffsFiles != null && (!Array.isArray(target.spiffsFiles) || target.spiffsFiles.some(f => !f || typeof f.name !== 'string' || typeof f.contentB64 !== 'string'))))
    return failure('The saved board configuration cannot be reproduced.');
  const expectedSettings = buildSettings(target);
  const expected = sketchFiles(checkpoint.fileGroups[target.activeFileGroupId] ?? []);
  const expectedFiles = JSON.stringify(expected);
  const files = sketchFiles(useEditorStore.getState().getGroupFiles(board.activeFileGroupId));
  if (buildSettings(board) !== expectedSettings || JSON.stringify(files) !== expectedFiles) return failure('The active sketch or board configuration does not match the browser checkpoint.');
  // Take a detached copy; neither a live edit nor a checkpoint mutation can
  // silently alter the request after validation.
  const savedBoard = JSON.parse(JSON.stringify(target)) as BoardInstance;
  const compileContext = () => {
    const project = useProjectStore.getState();
    return { projectId: project.currentProject?.id ?? null, exampleId: project.currentExampleId ?? null,
      customWifiSsids: (window as { __velxio_custom_wifi_ssids__?: () => string[] | null })
        .__velxio_custom_wifi_ssids__?.() ?? null };
  };
  let context: ReturnType<typeof compileContext>;
  let contextSnapshot: string;
  try {
    contextSnapshot = JSON.stringify(compileContext());
    context = JSON.parse(contextSnapshot);
  } catch { return failure('The compiler context cannot be reproduced.'); }
  if (!files.some(file => /\.ino$/i.test(file.name)) || !(runtime instanceof AVRSimulator)) return failure('No runnable AVR sketch was found.');
  const current = () => {
    try {
    const live = useSimulatorStore.getState();
    const active = live.boards.find(b => b.id === live.activeBoardId);
    return !signal.aborted && Date.now() < deadline && getToken() === owner && document.visibilityState !== 'hidden' &&
      checkpointStillCurrent() && JSON.stringify(compileContext()) === contextSnapshot && getBoardSimulator(id) === runtime && active?.id === id &&
      !live.components.some(part => part.metadataId === 'custom-chip') &&
      buildSettings(active) === expectedSettings &&
      JSON.stringify(sketchFiles(useEditorStore.getState().getGroupFiles(active.activeFileGroupId))) === expectedFiles;
    } catch { return false; }
  };
  const idle = () => current() && !running(useSimulatorStore.getState()) && !runtime.isRunning() &&
    useCompileProgressStore.getState().entries[id]?.outcome !== null;
  if (!idle()) return failure('The linked simulator is no longer idle or the workspace changed.');

  const build = new AbortController();
  const stopBuild = () => build.abort();
  signal.addEventListener('abort', stopBuild, { once: true });
  if (signal.aborted) stopBuild();
  const buildTimer = setTimeout(stopBuild, BUILD_TIMEOUT_MS);
  let hex: string | null;
  try {
    hex = await compileAvr(kind, files, savedBoard, context, build.signal, idle);
  } catch {
    return failure(signal.aborted || !idle() ? 'Browser simulation was interrupted before starting.' :
      build.signal.aborted ? 'The browser step timed out waiting for a simulator build.' : 'The server compiler could not build the sketch for browser simulation.');
  } finally {
    signal.removeEventListener('abort', stopBuild);
    clearTimeout(buildTimer);
  }
  if (!hex) return failure('Compilation did not produce AVR simulator firmware.');
  if (!idle()) return failure('The linked simulator is no longer idle or the workspace changed.');

  const observe = new AbortController();
  const stopObservation = () => observe.abort();
  signal.addEventListener('abort', stopObservation, { once: true });
  document.addEventListener('visibilitychange', stopObservation);
  if (signal.aborted || !current()) stopObservation();
  let owned = false;
  let started = false;
  let serial = '';
  let serialBytes = 0;
  let serialTruncated = false;
  const encoder = new TextEncoder();
  const previous = runtime.onSerialData;
  const capture = (chunk: string) => {
    // This callback only receives bytes emitted by this AVR runtime's USART0
    // (never the accumulated monitor buffer or hardware serial input).
    if (owned && !observe.signal.aborted && !serialTruncated) {
      // Preserve a contiguous UTF-8 prefix and never split a code point.
      for (const character of chunk) {
        const bytes = encoder.encode(character).length;
        if (serialBytes + bytes > MAX_SERIAL_BYTES) { serialTruncated = true; break; }
        serial += character;
        serialBytes += bytes;
      }
    }
    previous?.(chunk);
  };
  const unsubscribe = useSimulatorStore.subscribe((state, prior) => {
    const wasRunning = prior.boards.some(b => b.id === id && b.running);
    const isRunning = state.boards.some(b => b.id === id && b.running);
    if (owned && wasRunning && (!isRunning || state.boards.find(b => b.id === id)?.compiledProgram !== hex)) {
      // The user stopped, reset, or replaced the firmware. Even if they
      // start the same board again immediately, it is no longer our run.
      owned = false;
      stopObservation();
    }
    if (state.boards.some(b => b.id !== id && b.running)) stopObservation();
  });
  let outcome = failure('The browser simulation did not start.');
  try {
    if (observe.signal.aborted || !idle()) return outcome;
    sim.compileBoardProgram(id, hex, { sourceFiles: files, buildSettings: savedBoard });
    if (!idle() || useSimulatorStore.getState().boards.find(b => b.id === id)?.compiledProgram !== hex) return outcome;
    runtime.onSerialData = capture;
    owned = true;
    started = true; // Cleanup is also required if a subscriber throws during start.
    sim.startBoard(id);
    if (!runtime.isRunning()) return outcome;
    const startCycles = runtime.getCurrentCycles();
    const until = performance.now() + Math.min(MAX_SECONDS, seconds) * 1000;
    while (performance.now() < until) {
      await delay(Math.min(100, until - performance.now()), observe.signal);
      if (!current() || !owned || !runtime.isRunning() || runtime.onSerialData !== capture)
        return failure('Browser serial observation was interrupted.');
    }
    if (!current() || observe.signal.aborted || !owned || !runtime.isRunning() || runtime.onSerialData !== capture)
      outcome = failure('Browser serial observation was interrupted.');
    else if (runtime.getCurrentCycles() > startCycles) outcome = { ok: true, serial, serial_truncated: serialTruncated } as AssistantBrowserResult;
    else outcome = failure('The AVR runtime did not advance during the observation window.');
  } catch {
    outcome = failure('Browser serial observation was interrupted.');
  } finally {
    unsubscribe();
    document.removeEventListener('visibilitychange', stopObservation);
    signal.removeEventListener('abort', stopObservation);
    if (runtime.onSerialData === capture) runtime.onSerialData = previous;
    const shouldStop = started && owned;
    owned = false;
    if (shouldStop) {
      try {
        if (getBoardSimulator(id) === runtime) useSimulatorStore.getState().stopBoard(id);
        else runtime.stop(); // Only the captured (detached) runtime, never its replacement.
      }
      catch { outcome = failure('Could not stop the assistant’s simulator session normally.'); runtime.stop(); }
    }
  }
  return outcome;
}
