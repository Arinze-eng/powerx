/** The one operation permitted by an Intermediary browser lease. No generic tool dispatch. */
import { getApiBase } from './apiBase';
import type { AssistantBrowserResult } from './assistantJobsApi';
import { compileAuthHeaders } from './compileAuth';
import { getToken } from './authApi';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';
import { useCompileProgressStore } from '../store/useCompileProgressStore';
import { useEditorStore } from '../store/useEditorStore';
import { useProjectStore } from '../store/useProjectStore';
import { verifyHexChecksum } from '../utils/hexParser';
import { deviceFiles } from '../utils/projectOnlyFiles';
import { BOARD_KIND_FQBN, BOARD_SUPPORTS_ESPIDF, type BoardInstance } from '../types/board';
import { implicitBoardOptions } from '../types/boardOptions';
import { manifestFieldFor } from '../services/compilation';
import { isChipProgramFile } from '../services/romCompileService';
import type { WorkspacePayload } from '../utils/simulationSnapshot';

const AVR_KINDS = ['arduino-uno', 'arduino-nano', 'arduino-mega'] as const;
const PICO_KINDS = ['raspberry-pi-pico', 'pi-pico-w'] as const;
const MAX_SECONDS = 10;
const MAX_SERIAL_BYTES = 8_000;
const BUILD_TIMEOUT_MS = 35_000; // AVR remains bounded by the short lease.
const PICO_BUILD_TIMEOUT_MS = 20 * 60_000;
const PICO_CLEANUP_MS = 2_000;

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

// The dedicated endpoint must map this exact request to its own build/run;
// never fall back to the general start route, whose Actions mapping is unsafe
// under concurrency. A missing endpoint on an older server fails closed.
// The global compiler selection is forwarded unchanged, but either value uses
// the independent private Pi Actions lane, never server QEMU.
// Match assistantPiWorker's RP2040 raw-XIP checks without changing the worker.
function supportedPicoBin(image: string): boolean {
  if (!image.length || image.length > 2_796_204 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image)) return false;
  try {
    const raw = atob(image);
    if (raw.length < 264 || raw.length > 2_097_152 ||
        raw.slice(0, 8) === 'UF2\nWQ]\x9e' || raw.slice(0, 4) === '\x7fELF') return false;
    let crc = 0xffffffff;
    for (let i = 0; i < 252; i++) {
      crc = (crc ^ (raw.charCodeAt(i) << 24)) >>> 0;
      for (let bit = 0; bit < 8; bit++)
        crc = ((crc << 1) ^ (crc & 0x80000000 ? 0x04c11db7 : 0)) >>> 0;
    }
    const word = (offset: number) => (raw.charCodeAt(offset) | (raw.charCodeAt(offset + 1) << 8) |
      (raw.charCodeAt(offset + 2) << 16) | (raw.charCodeAt(offset + 3) << 24)) >>> 0;
    const sp = word(256), reset = word(260);
    return crc === word(252) && sp >= 0x20000000 && sp <= 0x20042000 &&
      !!(reset & 1) && (reset & ~1) >= 0x10000000 && (reset & ~1) < 0x10000000 + raw.length;
  } catch { return false; }
}

// No job ID means an interrupted start cannot be safely retried or cancelled.
class PicoBuildMayContinue extends Error {}

async function compilePico(board: BoardInstance, files: { name: string; content: string }[],
  context: { projectId: string | null; exampleId: string | null; customWifiSsids: string[] | null; compileBackend: 'server' | 'github_actions' },
  signal: AbortSignal, mayContinue: () => boolean, owner: string): Promise<string | null> {
  let id: string | undefined;
  let complete = false;
  let startUncertain = false;
  const base = getApiBase();
  // compileAuthHeaders authorizes only same-origin compiler URLs. Reuse its
  // trusted start-route check for these private routes under the same base.
  const auth = () => compileAuthHeaders(`${base}/compile/start`);
  const request = async (path: string, body?: object, onData?: (data: any) => void) => {
    if (!mayContinue()) throw new Error('Workspace changed.');
    const url = `${base}/compile/${path}`;
    signal.throwIfAborted();
    if (body) startUncertain = true;
    const response = await abortable(fetch(url, { signal, credentials: 'include',
      headers: { ...(path.startsWith('intermediary/') ? auth() : compileAuthHeaders(url)), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) }), signal);
    if (!response.ok) { if (body) startUncertain = false; throw new Error('Compiler request failed.'); }
    const data = await abortable(response.json(), signal);
    onData?.(data); // Capture the ID/terminal state before checking the fence.
    if (!mayContinue()) throw new Error('Workspace changed.');
    return data;
  };
  const cancel = () => {
    // Do not dispatch a new action after an account switch, even with old credentials.
    if (!id || getToken() !== owner) return;
    const headers = auth();
    if (!headers.Authorization) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PICO_CLEANUP_MS);
    try {
      // Intentionally detached: bound the network request and handle both outcomes,
      // including fetch implementations that ignore the abort signal.
      void fetch(`${base}/compile/intermediary/${id}/cancel`, { method: 'POST',
        credentials: 'omit', headers, signal: controller.signal }).then(
        () => clearTimeout(timer), () => clearTimeout(timer));
    } catch { clearTimeout(timer); }
  };
  try {
    await request('intermediary/start', {
      files, board_fqbn: BOARD_KIND_FQBN[board.boardKind], board_kind: board.boardKind,
      project_id: context.projectId, example_id: context.exampleId, initiated_by: 'agent',
      board_options: board.boardOptions ? { ...board.boardOptions } : implicitBoardOptions(board.boardKind),
      spiffs_files: board.spiffsFiles?.length ? board.spiffsFiles.map(f => ({ name: f.name, content_b64: f.contentB64 })) : null,
      libraries: manifestFieldFor(board.libraries), language: 'arduino',
      compile_backend: context.compileBackend, custom_wifi_ssids: context.customWifiSsids,
      for_hardware: false,
    }, data => {
      if (typeof data?.job_id === 'string' && /^[a-zA-Z0-9_-]+$/.test(data.job_id)) {
        id = data.job_id;
        startUncertain = false;
      }
    });
    if (!id) throw new PicoBuildMayContinue();
    for (;;) {
      await delay(750, signal);
      const { job_id: resultJobId, state, result } = await request(`status/${id}`, undefined, data => {
        if (data?.job_id === id && ['done', 'error', 'cancelled'].includes(data.state)) complete = true;
      });
      // The server must echo the job ID for dedicated intermediary builds and
      // bind the result to this ID, not merely the latest matching workflow.
      if (resultJobId !== id) return null;
      if (state === 'done') {
        const image = result?.binary_content;
        if (result?.success !== true || result.binary_type !== 'bin' || typeof image !== 'string' ||
            !supportedPicoBin(image)) return null;
        return image;
      }
      if (state !== 'pending' && state !== 'running') return null;
    }
  } catch (error) {
    if (startUncertain || (id && !complete && (signal.aborted || !mayContinue()))) {
      if (id && !complete) cancel();
      throw new PicoBuildMayContinue();
    }
    throw error;
  }
}

// The dedicated ESP start endpoint enforces the admin's saved Actions selection;
// status remains on the ordinary owner-scoped API. There is no cancellation
// endpoint: aborting local polling does not stop a dispatched workflow.
async function compileEspActions(board: BoardInstance, files: { name: string; content: string }[],
  context: { projectId: string | null; exampleId: string | null; customWifiSsids: string[] | null },
  signal: AbortSignal, current: () => boolean, owner: string): Promise<AssistantBrowserResult> {
  const base = getApiBase();
  let dispatched = false;
  let complete = false;
  const request = async (path: string, body?: object) => {
    if (!current()) throw new Error('Workspace changed');
    const url = `${base}/compile/${path}`;
    // As with the Pico private route, derive auth from the trusted start URL;
    // status remains subject to its own exact-path check.
    const headers = compileAuthHeaders(path === 'intermediary/esp/start' ? `${base}/compile/start` : url);
    // ESP status is owner-scoped; do not send source or cookies to an
    // untrusted compile origin, or proceed without the original bearer token.
    if (getToken() !== owner || headers.Authorization !== `Bearer ${owner}`) throw new Error('Authentication unavailable');
    signal.throwIfAborted();
    if (body) dispatched = true; // A lost start response is uncertain.
    const response = await abortable(fetch(url, { method: body ? 'POST' : 'GET',
      credentials: 'omit', signal, headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) }), signal);
    if (!response.ok) throw new Error('Compiler request failed');
    const data = await abortable(response.json(), signal);
    if (!current()) throw new Error('Workspace changed');
    return data;
  };
  try {
    const data = await request('intermediary/esp/start', {
      files, board_fqbn: BOARD_KIND_FQBN[board.boardKind], board_kind: board.boardKind,
      project_id: context.projectId, example_id: context.exampleId, initiated_by: 'agent',
      board_options: board.boardOptions ? { ...board.boardOptions } : implicitBoardOptions(board.boardKind),
      spiffs_files: null, libraries: manifestFieldFor(board.libraries), language: 'arduino',
      compile_backend: 'github_actions', custom_wifi_ssids: context.customWifiSsids, for_hardware: false,
    });
    const id = data?.job_id;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid job ID');
    for (;;) {
      await delay(750, signal);
      const status = await request(`status/${id}`);
      // A normal status response does not echo the ID, but is looked up by
      // the unguessable job ID and owner. Require the Actions lane as well.
      if (status?.tier !== 'github_actions') throw new Error('Unconfirmed compiler lane');
      if (status.state === 'done' || status.state === 'error' || status.state === 'cancelled') complete = true;
      if (status.state === 'done') {
        if (status.result?.success !== true) return failure('ESP32 GitHub Actions compilation did not succeed. Simulation is unavailable and did not run.');
        return failure('Compile-only: ESP32 GitHub Actions compilation succeeded. Simulation is unavailable in this browser handoff and did not run; no serial output was observed.');
      }
      if (status.state !== 'pending' && status.state !== 'running')
        return failure('ESP32 GitHub Actions compilation failed or was cancelled. Simulation is unavailable and did not run.');
    }
  } catch {
    return failure((signal.aborted || !current() ? 'ESP32 compile-only handoff was interrupted.' :
      'ESP32 GitHub Actions compilation could not be confirmed.') +
      (dispatched && !complete ? ' A remote build may have started or may continue; it cannot be cancelled through this route.' : '') +
      ' Simulation is unavailable and did not run.');
  }
}

export async function runAssistantBrowserSimulation(seconds: number, owner: string,
  checkpoint: WorkspacePayload, checkpointStillCurrent: () => boolean, signal: AbortSignal,
  operationDeadline?: number): Promise<AssistantBrowserResult> {
  if (signal.aborted || !Number.isFinite(seconds) || seconds <= 0) return failure('Browser simulation was interrupted or requested for an invalid duration.');
  const deadline = Date.now() + 48_000; // reserve time for lease result delivery
  const sim = useSimulatorStore.getState();
  // Resolve the board from the checkpoint first: it is the server-authoritative
  // copy the assistant handed off. The live store is only a fallback, because a
  // tab that has not instantiated the board yet still has a valid checkpoint.
  const checkpointBoard = checkpoint.boards.find(b => b.id === checkpoint.activeBoardId);
  const liveBoard = sim.boards.find(b => b.id === sim.activeBoardId);
  const board = checkpointBoard ?? liveBoard;
  const avrKind = AVR_KINDS.find(k => k === board?.boardKind);
  const picoKind = PICO_KINDS.find(k => k === board?.boardKind);
  const espKind = board && BOARD_SUPPORTS_ESPIDF.has(board.boardKind) ? board.boardKind : undefined;
  // The caller supplies a performance.now()-relative absolute deadline. The
  // legacy five-argument form retains a short limit; AVR ignores argument six.
  if ((picoKind || espKind) && operationDeadline !== undefined && !Number.isFinite(operationDeadline))
    return failure('The browser operation deadline is invalid.');
  const picoDeadline = picoKind || espKind ? (operationDeadline ?? performance.now() + 48_000) : 0;
  const kind = avrKind ?? picoKind ?? espKind;
  if (!board || !kind) {
    return failure('This board cannot be safely handed off for browser serial observation. ESP32 normally uses server QEMU and Raspberry Pi may select a Linux guest; use the editor Run button for its configured route.');
  }
  if (board.languageMode && board.languageMode !== 'arduino') {
    return failure('Browser serial observation currently supports Arduino sketches only; use Run for this language.');
  }
  // compileCode consults an overlay prebuilt provider before the backend. We
  // cannot safely invoke an unbounded, uncancellable provider under a lease.
  if ((picoKind || espKind) && (window as { __velxio_prebuilt_firmware__?: unknown }).__velxio_prebuilt_firmware__) {
    return failure('This editor uses a prebuilt firmware provider that cannot be safely handed off; use Run.');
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
  const picoBackend = () => (window as { __velxio_compile_backend__?: unknown }).__velxio_compile_backend__ ?? 'server';
  const selectedBackend = picoBackend();
  if (picoKind && selectedBackend !== 'server' && selectedBackend !== 'github_actions') return failure('The configured compiler route cannot be reproduced; use Run.');
  if (espKind) {
    // This workflow does not honor pinned/installed project libraries, Arduino
    // SPIFFS, or custom WiFi handling. Fail closed rather than certify a
    // materially different project. The Actions result is compile-only.
    if (!files.some(file => /\.ino$/i.test(file.name))) return failure('No ESP32 Arduino sketch was found. Simulation is unavailable.');
    if (savedBoard.spiffsFiles?.length || savedBoard.libraries?.length || context.customWifiSsids?.length)
      return failure('ESP32 GitHub Actions cannot reproduce this project’s SPIFFS, library, or custom WiFi configuration. Simulation is unavailable.');
    const currentEsp = () => {
      try {
        const live = useSimulatorStore.getState();
        const active = live.boards.find(b => b.id === live.activeBoardId);
        return !signal.aborted && performance.now() < picoDeadline && getToken() === owner &&
          checkpointStillCurrent() && !running(live) &&
          !live.components.some(part => part.metadataId === 'custom-chip') &&
          !(window as { __velxio_prebuilt_firmware__?: unknown }).__velxio_prebuilt_firmware__ &&
          JSON.stringify(compileContext()) === contextSnapshot && active?.id === id &&
          buildSettings(active) === expectedSettings &&
          JSON.stringify(sketchFiles(useEditorStore.getState().getGroupFiles(active.activeFileGroupId))) === expectedFiles &&
          useCompileProgressStore.getState().entries[id]?.outcome !== null;
      } catch { return false; }
    };
    if (!currentEsp()) return failure('The linked simulator is no longer idle or the workspace changed.');
    const build = new AbortController();
    const stop = () => build.abort();
    signal.addEventListener('abort', stop, { once: true });
    // The ESP build runs on GitHub Actions, not in this tab. Aborting local
    // polling does not cancel a dispatched workflow, so hiding the tab must
    // not discard a result the remote build is still producing. Keep polling
    // while hidden; only the outer lease/step signal may stop it.
    const budget = Math.min(PICO_BUILD_TIMEOUT_MS, picoDeadline - performance.now() - PICO_CLEANUP_MS);
    if (budget <= 0) {
      signal.removeEventListener('abort', stop);
      return failure('The browser step timed out before the ESP32 compile-only handoff. Simulation is unavailable.');
    }
    const timer = setTimeout(stop, budget);
    const fence = setInterval(() => { if (!currentEsp()) stop(); }, 250);
    try { return await compileEspActions(savedBoard, files, context, build.signal, currentEsp, owner); }
    finally {
      clearTimeout(timer); clearInterval(fence);
      signal.removeEventListener('abort', stop);
    }
  }
  if (!files.some(file => /\.ino$/i.test(file.name)) ||
      (!(runtime instanceof AVRSimulator) && !(runtime instanceof RP2040Simulator)) ||
      (avrKind ? !(runtime instanceof AVRSimulator) : !(runtime instanceof RP2040Simulator)))
    return failure(picoKind ? 'No runnable Pico Arduino sketch or RP2040 runtime was found.' : 'No runnable AVR sketch was found.');
  const current = () => {
    try {
    const live = useSimulatorStore.getState();
    const active = live.boards.find(b => b.id === live.activeBoardId);
    return !signal.aborted && (picoKind ? performance.now() < picoDeadline : Date.now() < deadline) && getToken() === owner && document.visibilityState !== 'hidden' &&
      checkpointStillCurrent() && (!picoKind || (picoBackend() === selectedBackend && !(window as { __velxio_prebuilt_firmware__?: unknown }).__velxio_prebuilt_firmware__)) && JSON.stringify(compileContext()) === contextSnapshot && getBoardSimulator(id) === runtime && active?.id === id &&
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
  const buildBudget = picoKind
    ? Math.min(PICO_BUILD_TIMEOUT_MS, picoDeadline - performance.now() - Math.min(MAX_SECONDS, seconds) * 1000 - PICO_CLEANUP_MS)
    : BUILD_TIMEOUT_MS;
  if (buildBudget <= 0) {
    signal.removeEventListener('abort', stopBuild);
    return failure('The browser step timed out before there was enough time to build and observe.');
  }
  const buildTimer = setTimeout(stopBuild, buildBudget);
  // A fetch or solver can hang and ignore abort. Check the fences while waiting,
  // rather than waiting twenty minutes to notice an owner or revision change.
  const fenceTimer = picoKind ? setInterval(() => { if (!idle()) stopBuild(); }, 250) : undefined;
  const stopHiddenBuild = () => { if (document.visibilityState === 'hidden') stopBuild(); };
  if (picoKind) document.addEventListener('visibilitychange', stopHiddenBuild);
  let hex: string | null;
  try {
    if (picoKind) {
      // Run uses this same preflight. Never accept its interactive Run-anyway
      // path on the user's behalf; a null result is Run's no-subject/solver
      // outcome, not a claim that the circuit was verified.
      const verification = await abortable(import('../simulation/verify/verifyFromStore').then(m => {
        build.signal.throwIfAborted();
        return m.verifyCircuitFromStore();
      }), build.signal);
      if (!idle()) return failure('Browser simulation was interrupted before starting.');
      if (verification?.errors.length) return failure('Circuit verification found errors. Review them and use Run in the editor.');
    }
    hex = avrKind ? await compileAvr(avrKind, files, savedBoard, context, build.signal, idle) :
      await compilePico(savedBoard, files, { ...context, compileBackend: selectedBackend as 'server' | 'github_actions' }, build.signal, idle, owner);
  } catch (error) {
    if (error instanceof PicoBuildMayContinue) return failure((signal.aborted || !idle() ?
      'Browser simulation was interrupted before starting.' : build.signal.aborted ?
      'The browser step timed out waiting for a simulator build.' : 'The browser build could not be confirmed.') +
      ' A remote build may have started or may continue.');
    return failure(signal.aborted || !idle() ? 'Browser simulation was interrupted before starting.' :
      build.signal.aborted ? 'The browser step timed out waiting for a simulator build.' : 'The server compiler could not build the sketch for browser simulation.');
  } finally {
    signal.removeEventListener('abort', stopBuild);
    clearTimeout(buildTimer);
    if (fenceTimer !== undefined) clearInterval(fenceTimer);
    if (picoKind) document.removeEventListener('visibilitychange', stopHiddenBuild);
  }
  if (!hex) return failure(picoKind ? 'Compilation did not produce a supported Pico simulator BIN; check the compiler and use Run.' : 'Compilation did not produce AVR simulator firmware.');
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
  const picoBytes: number[] = [];
  const capture = (chunk: string, uart?: number) => {
    // This callback only receives bytes emitted by this AVR runtime's USART0
    // (never the accumulated monitor buffer or hardware serial input).
    if (owned && !observe.signal.aborted && !serialTruncated && (!picoKind || !uart)) {
      if (picoKind) {
        // RP2040 emits byte-valued characters, not decoded UTF-8. UART1 is
        // forwarded to the store but is not the board's serial monitor.
        for (let i = 0; i < chunk.length; i++) {
          if (picoBytes.length === MAX_SERIAL_BYTES) { serialTruncated = true; break; }
          picoBytes.push(chunk.charCodeAt(i) & 255);
        }
      } else {
      // Preserve a contiguous UTF-8 prefix and never split a code point.
      for (const character of chunk) {
        const bytes = encoder.encode(character).length;
        if (serialBytes + bytes > MAX_SERIAL_BYTES) { serialTruncated = true; break; }
        serial += character;
        serialBytes += bytes;
      }
      }
    }
    if (picoKind) (previous as ((chunk: string, uart?: number) => void) | null)?.(chunk, uart);
    else previous?.(chunk);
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
    else if (runtime.getCurrentCycles() > startCycles) {
      // Streaming decode deliberately drops a trailing incomplete UTF-8 code
      // point rather than inventing a replacement when the byte cap splits it.
      if (picoKind) {
        const decoded = new TextDecoder().decode(new Uint8Array(picoBytes), { stream: serialTruncated });
        // Invalid UTF-8 expands to U+FFFD, so the decoded result also needs a
        // byte cap. Keep a contiguous prefix without splitting code points.
        for (const character of decoded) {
          const bytes = encoder.encode(character).length;
          if (serialBytes + bytes > MAX_SERIAL_BYTES) { serialTruncated = true; break; }
          serial += character;
          serialBytes += bytes;
        }
      }
      outcome = { ok: true, serial, serial_truncated: serialTruncated,
        ...(picoKind ? { error: 'The circuit used the live simulator state; manual inputs were not controlled or verified during this observation.' } : {}) } as AssistantBrowserResult;
    } else outcome = failure(picoKind ? 'The RP2040 runtime did not advance during the observation window.' : 'The AVR runtime did not advance during the observation window.');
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
