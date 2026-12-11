/**
 * Executes the assistant's tool calls against the live editor. The names and
 * argument shapes mirror backend/app/ai/tools.py. Every canvas change goes
 * through the recorded (undoable) store actions, the same ones the UI uses,
 * so the user can Ctrl+Z whatever the assistant did.
 */

import { useEditorStore } from '../../store/useEditorStore';
import { useElectricalStore } from '../../store/useElectricalStore';
import { readLiveMeasurements } from '../../simulation/spice/liveMeasurements';
import { measurementTopology } from '../../simulation/spice/measurementTopology';
import { getBoardBridge, useSimulatorStore } from '../../store/useSimulatorStore';
import { useCompileProgressStore } from '../../store/useCompileProgressStore';
import { hasEditorCommand, runEditorCommand } from '../../lib/editorCommands';
import { ComponentRegistry } from '../../services/ComponentRegistry';
import { createComponentFromMetadata } from '../DynamicComponent';
import { calculatePinPosition } from '../../utils/pinPositionCalculator';
import { readPinInfo } from '../../utils/readPinInfo';
import { boardPinPosition } from '../../utils/boardGeometry';
import { collectComponentObstacles, routeAroundObstacles } from '../../utils/wireAutoRoute';
import { autoWireColor } from '../../utils/wireUtils';
import { generateUUID } from '../../utils/uuid';
import { BOARD_KIND_LABELS, isKnownBoardKind, isPiBoardKind, type BoardKind } from '../../types/board';
import type { ComponentMetadata, PartRatings } from '../../types/component-metadata';
import { listProBoards } from '../../lib/proBoardRegistry';
import type { Wire } from '../../types/wire';
import { compileErrorsSince } from './assistantContext';
import { assistantSkill } from '../../lib/aiApi';
import {
  installLibrary,
  searchLibraries,
  type ArduinoLibrary,
} from '../../services/libraryService';
import {
  fetchMpyPackage,
  searchMpyPackages,
  writeFilesIntoGroup,
  type MpyPackage,
} from '../../services/micropythonLibs';
import { trackInstallLibrary } from '../../utils/analytics';
import { auditWiring as buildWiringAudit, inferPinContract, pageWiringAudit } from './assistantWiring';
import {
  LOCKED_MESSAGE,
  isDesignLocked,
  isMutatingTool,
  parseSpec,
  setSpecTargets,
  getSpec,
} from './designLoop';
import { runElectricalCheck } from './electricalCheck';
import { runAssistantMeasurement } from './assistantMeasurements';

/** Canvas offset of a part's pins from its stored x/y (matches the canvas). */
const PART_PIN_OFFSET = 6;
const COMPILE_TIMEOUT_MS = 180_000;
const COMPILE_START_TIMEOUT_MS = 15_000;
const READ_FILE_CAP = 12_000;
const SERIAL_CAP = 8_000;

export interface ToolOutcome {
  ok: boolean;
  data: Record<string, unknown>;
}

function fail(error: string): ToolOutcome {
  return { ok: false, data: { error } };
}

function ok(data: Record<string, unknown>): ToolOutcome {
  return { ok: true, data };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll a condition on the store until it holds or the time runs out. */
async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
  return true;
}

// ── files ──────────────────────────────────────────────────────────────────

function cleanPath(path: string): string | null {
  const p = path.trim().replace(/\\/g, '/');
  if (!p || p.startsWith('/') || p.split('/').some((seg) => seg === '..' || seg === ''))
    return null;
  return p;
}

/** Create or replace a project file. Shared by write_file and the Apply button. */
export function applyProjectFile(path: string, content: string): ToolOutcome {
  const clean = cleanPath(path);
  if (!clean) return fail(`"${path}" is not a valid project file path.`);
  const editor = useEditorStore.getState();
  const existing = editor.files.find((f) => f.name === clean);
  if (existing) {
    editor.setFileContent(existing.id, content);
    return ok({ path: clean, action: 'updated', bytes: content.length });
  }
  const id = editor.createFile(clean);
  useEditorStore.getState().setFileContent(id, content);
  return ok({ path: clean, action: 'created', bytes: content.length });
}

function readProjectFile(path: string): ToolOutcome {
  const file = useEditorStore.getState().files.find((f) => f.name === path.trim());
  if (!file) {
    const names = useEditorStore.getState().files.map((f) => f.name);
    return fail(`No file named "${path}". Files: ${names.join(', ') || '(none)'}`);
  }
  const truncated = file.content.length > READ_FILE_CAP;
  return ok({
    path: file.name,
    content: truncated ? file.content.slice(0, READ_FILE_CAP) : file.content,
    truncated,
  });
}

// ── libraries ──────────────────────────────────────────────────────────────

const LIBRARY_RESULT_CAP = 15;
const NO_LIBRARY_MANAGER =
  'This board does not use the library manager. Raspberry Pi and ESP-IDF boards take no libraries from here.';

/** The board the editor is working on, as list_boards reports it. */
function activeBoardOf() {
  const sim = useSimulatorStore.getState();
  return sim.boards.find((b) => b.id === sim.activeBoardId) ?? sim.boards[0] ?? null;
}

/** Which library system a board uses, or null when the manager does not apply. */
function libraryKindOf(board: { boardKind: string; languageMode: string }): 'arduino' | 'micropython' | null {
  if (isPiBoardKind(board.boardKind)) return null;
  if (board.languageMode === 'micropython') return 'micropython';
  if (board.languageMode === 'espidf') return null;
  return 'arduino';
}

/** Same comparison the Library Manager uses: case, spaces and underscores ignored. */
function sameLibrary(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/[\s_]+/g, '').toLowerCase();
  return norm(a) === norm(b);
}

async function searchLibraryIndex(args: Record<string, unknown>): Promise<ToolOutcome> {
  const query = String(args.query ?? '').trim();
  if (!query) return fail('Pass a search query, such as a sensor or display name.');
  const board = activeBoardOf();
  if (!board) return fail('No board is placed. Add one with add_board first.');
  const kind = libraryKindOf(board);
  if (!kind) return fail(NO_LIBRARY_MANAGER);
  if (kind === 'micropython') {
    const packages: MpyPackage[] = await searchMpyPackages(query);
    return ok({
      board_id: board.id,
      language: 'micropython',
      total: packages.length,
      results: packages.slice(0, LIBRARY_RESULT_CAP).map((p) => ({
        name: p.name,
        version: p.version,
        summary: p.description,
      })),
    });
  }
  const libs: ArduinoLibrary[] = await searchLibraries(query);
  return ok({
    board_id: board.id,
    language: 'arduino',
    total: libs.length,
    results: libs.slice(0, LIBRARY_RESULT_CAP).map((l) => ({
      name: l.name,
      version: l.latest?.version ?? l.version ?? null,
      summary: l.sentence ?? l.latest?.sentence ?? null,
      author: l.author ?? l.latest?.author ?? null,
    })),
  });
}

function listProjectLibraries(): ToolOutcome {
  const board = activeBoardOf();
  if (!board) return fail('No board is placed. Add one with add_board first.');
  const kind = libraryKindOf(board);
  if (!kind) return fail(NO_LIBRARY_MANAGER);
  if (kind === 'micropython') {
    const files = useEditorStore
      .getState()
      .getGroupFiles(board.activeFileGroupId)
      .map((f) => f.name)
      .filter((name) => name.endsWith('.py'));
    return ok({
      board_id: board.id,
      language: 'micropython',
      python_files: files,
      note: 'MicroPython libraries are .py files in the board\'s files. Read them with read_file.',
    });
  }
  return ok({ board_id: board.id, language: 'arduino', libraries: board.libraries ?? [] });
}

/**
 * Install a library and declare it on the active board. The same two steps the
 * Library Manager takes, so the compile scope (board.libraries) matches what the
 * user would get from the modal.
 */
async function installProjectLibrary(args: Record<string, unknown>): Promise<ToolOutcome> {
  const name = String(args.name ?? '').trim();
  if (!name) return fail('Pass the exact library name from search_libraries.');
  const version = args.version === undefined ? undefined : String(args.version).trim();
  if (version !== undefined && !version) return fail('The version is empty. Omit it to get the latest.');
  const board = activeBoardOf();
  if (!board) return fail('No board is placed. Add one with add_board first.');
  const kind = libraryKindOf(board);
  if (!kind) return fail(NO_LIBRARY_MANAGER);

  if (kind === 'micropython') {
    if (version) return fail('MicroPython packages have no versions here. Install without a version.');
    const files = await fetchMpyPackage(name);
    const written = writeFilesIntoGroup(board.activeFileGroupId, files);
    trackInstallLibrary(`mpy:${name}`);
    return ok({ board_id: board.id, language: 'micropython', installed: name, files: written });
  }

  const result = await installLibrary(name, version);
  if (!result.success) return fail(result.error || `Failed to install "${name}".`);
  trackInstallLibrary(name);

  // Re-read the board: the install awaited the network.
  const sim = useSimulatorStore.getState();
  const current = sim.boards.find((b) => b.id === board.id) ?? board;
  const declared = current.libraries ?? [];
  const alreadyDeclared = declared.some((l) => sameLibrary(l, name));
  const libraries = alreadyDeclared ? declared : [...declared, name];
  if (!alreadyDeclared) sim.updateBoard(board.id, { libraries });
  return ok({
    board_id: board.id,
    language: 'arduino',
    installed: name,
    requested_version: result.requested_version ?? version ?? null,
    fallback: result.fallback ?? false,
    already_declared: alreadyDeclared,
    libraries,
  });
}

// ── parts and wires ────────────────────────────────────────────────────────

function findPart(componentId: string) {
  return useSimulatorStore.getState().components.find((c) => c.id === componentId);
}

function pinInfoOf(componentId: string): Array<{ name: string; description?: string }> {
  return (
    readPinInfo<{ name: string; description?: string }>(document.getElementById(componentId)) ?? []
  );
}

function pinNamesOf(componentId: string): string[] {
  return pinInfoOf(componentId).map((p) => p.name);
}

/** Store the actual pin name, not an alias accepted only by the geometry
 * calculator: the wiring audit and simulation consume the saved endpoint. */
function canonicalPinName(componentId: string, name: string): string | null {
  const pins = pinInfoOf(componentId);
  if (!pins.length || pins.some((pin) => pin.name === name)) return name;
  // Ground labels on the same board identify ground pads. GPIO aliases are
  // only safe when the element explicitly supplies the GPIO mapping. In
  // particular, D13 and GP13 can be different physical Pico pins; never
  // infer their equivalence from a shared number or a drawing fallback.
  if (name === 'GND' && pins.some((pin) => pin.name === 'GND.1')) return 'GND.1';
  const gp = name.match(/^GP(\d+)$/);
  if (gp) {
    const described = pins.find((pin) => pin.description === `GPIO${Number(gp[1])}`);
    if (described) return described.name;
  }
  return null;
}

function pinPosition(componentId: string, pinName: string): { x: number; y: number } | null {
  const s = useSimulatorStore.getState();
  const board = s.boards.find((b) => b.id === componentId);
  if (board) return boardPinPosition(board, pinName);
  const part = s.components.find((c) => c.id === componentId);
  if (!part) return null;
  const rotation = Number(part.properties?.rotation) || 0;
  return calculatePinPosition(
    componentId,
    pinName,
    part.x + PART_PIN_OFFSET,
    part.y + PART_PIN_OFFSET,
    rotation,
  );
}

/** A part mounts a frame after it is added, so pins can take a moment to exist. */
async function resolvePin(
  componentId: string,
  pinName: string,
): Promise<{ x: number; y: number } | null> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const pos = pinPosition(componentId, pinName);
    if (pos) return pos;
    await sleep(100);
  }
  return null;
}

const LIST_PARTS_CAP = 60;

/** Categories the assistant may filter by (mirrors ComponentCategory). */
const PART_CATEGORIES = [
  'boards',
  'sensors',
  'displays',
  'input',
  'output',
  'motors',
  'communication',
  'connectivity',
  'passive',
  'logic',
  'analog',
  'electromech',
  'other',
] as const;

/** Accept the arg loosely so a near-miss category is still useful. */
function normaliseCategoryArg(raw: unknown): string | null {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!value) return null;
  const exact = PART_CATEGORIES.find((c) => c === value);
  if (exact) return exact;
  // Common aliases the model reaches for when talking about power designs.
  const aliases: Record<string, string> = {
    power: 'analog',
    semiconductor: 'analog',
    transistor: 'analog',
    mechanical: 'electromech',
    relay: 'electromech',
    mcu: 'boards',
    microcontroller: 'boards',
    resistor: 'passive',
    capacitor: 'passive',
    inductor: 'passive',
    motor: 'motors',
    led: 'output',
  };
  return aliases[value] ?? null;
}

/**
 * Minimum ratings a query asked for, keyed by PartRatings field name.
 * Only vMax/iMax/pMax are inferable from "100v 30a" style text.
 */
type RatingConstraints = Partial<Pick<PartRatings, 'vMax' | 'iMax' | 'pMax'>>;

/**
 * Pull rating constraints out of a free-text query.
 *
 * "irfp460 100v 30a mosfet" should mean VDS >= 100 and ID >= 30, not three
 * words competing for a text-relevance score. Only unambiguous `<number><unit>`
 * tokens are consumed; anything else stays in the text query.
 */
// Prefixes are case-sensitive: mA is milliamps, while kV is kilovolts.
// Avoid consuming part numbers or package sizes as ratings.
const RATING_TOKEN =
  /(?<![\w.])(\d+(?:\.\d+)?)\s*(kV|kA|kW|mV|mA|mW|volts?|amps?|watts?|V|A|W)\b/gi;

function extractRatingConstraints(query: string): RatingConstraints {
  const wanted: RatingConstraints = {};
  for (const match of query.matchAll(RATING_TOKEN)) {
    const unit = match[2]!;
    // A lowercase m is milli, not mega. Reject ambiguous upper-case M rather
    // than interpret 1MV as 1mV and suggest a severely underrated part.
    if (unit[0] === 'M' && unit.length === 2) continue;
    const scale = unit[0] === 'k' || unit[0] === 'K' ? 1000 : unit[0] === 'm' ? 0.001 : 1;
    const base = (scale === 1 ? unit : unit.slice(1)).toLowerCase();
    const value = Number(match[1]) * scale;
    if (!Number.isFinite(value) || value <= 0) continue;
    const key = base.startsWith('v') ? 'vMax' : base.startsWith('a') ? 'iMax' : 'pMax';
    wanted[key] = Math.max(wanted[key] ?? 0, value);
  }
  return wanted;
}

/** Remove only rating tokens honoured by the parser. */
function stripRatingTokens(query: string): string {
  return query
    .replace(RATING_TOKEN, (token, _number: string, unit: string) =>
      unit[0] === 'M' && unit.length === 2 ? token : ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when a part's ratings meet every requested constraint. */
function satisfiesRatings(component: ComponentMetadata, wanted: RatingConstraints): boolean {
  if (!Object.keys(wanted).length) return true;
  const ratings = component.ratings;
  // A part with no published ratings cannot be proven adequate — but it is
  // still worth showing when nothing rated matches, so it only fails the
  // strict pass, never the whole search.
  if (!ratings) return false;
  return Object.entries(wanted).every(([key, min]) => {
    const have = ratings[key as keyof RatingConstraints];
    return typeof have === 'number' && have >= min;
  });
}

/** Ratings trimmed to what a sizing decision needs, to keep tokens down. */
function compactRatings(ratings: PartRatings): Record<string, unknown> {
  const kept: Record<string, unknown> = {
    kind: ratings.kind,
    vMax: ratings.vMax,
    iMax: ratings.iMax,
    pMax: ratings.pMax,
  };
  // Only the extras that change a design decision; `source` is a long
  // disclaimer sentence and describe_part carries it instead.
  if (ratings.iPulse !== undefined) kept.iPulse = ratings.iPulse;
  if (ratings.pMaxHeatsink !== undefined) kept.pMaxHeatsink = ratings.pMaxHeatsink;
  return kept;
}

/**
 * Search the part catalogue. Mirrors what the component picker shows.
 *
 * This is the AI's only window onto the catalogue, so it must scale to
 * thousands of parts: return a capped, ranked page instead of everything, and
 * include the electrical ratings in the listing. Without `ratings` here the
 * model has to call describe_part once per candidate to learn a MOSFET's VDS or
 * current limit — which is exactly the round-trip cost that makes a large
 * power library unusable in one conversation.
 */
function listParts(args: Record<string, unknown>): ToolOutcome {
  const registry = ComponentRegistry.getInstance();
  const query = String(args.query ?? '').trim();
  const category = normaliseCategoryArg(args.category);
  const requested = Number(args.limit);
  const limit =
    Number.isFinite(requested) && requested > 0
      ? Math.min(Math.floor(requested), LIST_PARTS_CAP)
      : 25;

  // Spec constraints ("mosfet 60v 30a") are parsed out of the free-text query
  // and applied as hard filters on ratings, because ranking alone will happily
  // put an under-rated part first.
  const wanted = extractRatingConstraints(query);
  const textQuery = stripRatingTokens(query);

  let matches = textQuery ? registry.search(textQuery) : registry.getAllComponents();
  if (category) matches = matches.filter((c) => c.category === category);

  const total = matches.length;
  const rated = matches.filter((c) => satisfiesRatings(c, wanted));
  // If the strict rating filter empties the page, fall back to the unfiltered
  // ranking but keep going — a near miss with visible ratings lets the model
  // decide, whereas an empty list just makes it guess.
  const chosen = rated.length ? rated : matches;

  const parts = chosen.slice(0, limit).map((c) => ({
    id: c.id,
    name: c.name,
    category: c.category,
    pins: c.pinCount,
    ...(c.ratings ? { ratings: compactRatings(c.ratings) } : {}),
  }));
  return ok({
    query,
    ...(category ? { category } : {}),
    ...(Object.keys(wanted).length
      ? {
          filtered_by: wanted,
          exact_matches: rated.length,
          ...(rated.length === 0
            ? {
                rating_fallback:
                  'No part met all requested ratings; returned candidates are not verified to meet them.',
              }
            : {}),
        }
      : {}),
    total,
    shown: parts.length,
    parts,
  });
}

function listBoards(args: Record<string, unknown>): ToolOutcome {
  const query = String(args.query ?? '')
    .trim()
    .toLowerCase();
  const kinds = [
    ...Object.entries(BOARD_KIND_LABELS).map(([id, name]) => ({ id, name })),
    ...listProBoards().map((board) => ({ id: board.kind, name: board.label })),
  ]
    .filter(
      (board, index, all) => all.findIndex((candidate) => candidate.id === board.id) === index,
    )
    .filter(({ id, name }) => !query || `${id} ${name}`.toLowerCase().includes(query));
  const sim = useSimulatorStore.getState();
  const boards = sim.boards.map((board) => ({
    id: board.id,
    type: board.boardKind,
    name: board.name || boardLabel(board.boardKind),
    x: board.x,
    y: board.y,
    active: board.id === sim.activeBoardId,
    running: board.running,
    language: board.languageMode,
  }));
  return ok({ supported: kinds, boards, active_board_id: sim.activeBoardId });
}

function boardLabel(kind: string): string {
  return (
    BOARD_KIND_LABELS[kind as BoardKind] ??
    listProBoards().find((board) => board.kind === kind)?.label ??
    kind
  );
}

function addBoard(args: Record<string, unknown>): ToolOutcome {
  const type = String(args.type ?? '').trim();
  const x = Number(args.x);
  const y = Number(args.y);
  if (!type || !isKnownBoardKind(type))
    return fail(`Unknown board type "${type}". Call list_boards for supported types.`);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return fail('x and y must be numbers.');
  const sim = useSimulatorStore.getState();
  const id = sim.addBoard(type as BoardKind, x, y, `${type}-${generateUUID()}`);
  // Building a new board normally means compiling/running it next. Explicitly
  // activate it so the editor file group and compiler target follow the agent.
  useSimulatorStore.getState().setActiveBoardId(id);
  return ok({ id, type, name: boardLabel(type), x, y, active: true });
}

function moveBoard(args: Record<string, unknown>): ToolOutcome {
  const boardId = String(args.board_id ?? '');
  const x = Number(args.x);
  const y = Number(args.y);
  const sim = useSimulatorStore.getState();
  const board = sim.boards.find((entry) => entry.id === boardId);
  if (!board) return fail(`No board with id "${boardId}".`);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return fail('x and y must be numbers.');
  const from = { x: board.x, y: board.y };
  const to = { x, y };
  if (from.x === to.x && from.y === to.y) return ok({ id: boardId, x, y, unchanged: true });
  sim.setBoardPosition(to, boardId);
  const moved = useSimulatorStore.getState().boards.find((entry) => entry.id === boardId);
  if (!moved || moved.x !== x || moved.y !== y)
    return fail('The board could not be moved, possibly because its simulation is running.');
  const setPose = (pos: { x: number; y: number }) => {
    const state = useSimulatorStore.getState();
    state.setBoardPosition(pos, boardId);
    state.updateWirePositions(boardId);
  };
  useSimulatorStore.getState().pushCommand(
    {
      description: 'Move board',
      execute: () => setPose(to),
      undo: () => setPose(from),
    },
    { applyNow: false },
  );
  useSimulatorStore.getState().updateWirePositions(boardId);
  return ok({ id: boardId, x, y });
}

function removeBoard(args: Record<string, unknown>): ToolOutcome {
  const boardId = String(args.board_id ?? '');
  const sim = useSimulatorStore.getState();
  if (!sim.boards.some((board) => board.id === boardId))
    return fail(`No board with id "${boardId}".`);
  sim.removeBoard(boardId);
  return ok({ removed: boardId });
}

function setActiveBoard(args: Record<string, unknown>): ToolOutcome {
  const boardId = String(args.board_id ?? '');
  const before = useSimulatorStore.getState();
  if (!before.boards.some((board) => board.id === boardId))
    return fail(`No board with id "${boardId}".`);
  before.setActiveBoardId(boardId);
  return ok({ active_board_id: useSimulatorStore.getState().activeBoardId });
}

function controlButton(args: Record<string, unknown>): ToolOutcome {
  const componentId = String(args.component_id ?? '');
  const action = String(args.action ?? '');
  const component = findPart(componentId);
  if (!component) return fail(`No component with id "${componentId}".`);
  if (action !== 'press' && action !== 'release')
    return fail('action must be "press" or "release".');
  const el = document.getElementById(componentId) as (HTMLElement & { pressed?: boolean }) | null;
  if (!el || el.tagName.toLowerCase() !== 'wokwi-pushbutton') {
    return fail(`Component "${componentId}" is not a mounted pushbutton.`);
  }
  el.pressed = action === 'press';
  el.dispatchEvent(
    new CustomEvent(action === 'press' ? 'button-press' : 'button-release', { bubbles: true }),
  );
  return ok({ id: componentId, action, simulation_running: useSimulatorStore.getState().running });
}

function addPart(args: Record<string, unknown>): ToolOutcome {
  const type = String(args.type ?? '').trim();
  const x = Number(args.x);
  const y = Number(args.y);
  if (!type) return fail('type is required.');
  if (!Number.isFinite(x) || !Number.isFinite(y)) return fail('x and y must be numbers.');
  if (type in BOARD_KIND_LABELS)
    return fail(`"${type}" is a board, not a part. Boards cannot be added this way.`);
  const meta = ComponentRegistry.getInstance().getById(type);
  if (!meta) return fail(`Unknown part type "${type}".`);

  const component = createComponentFromMetadata(meta, x, y);
  const extra = args.properties;
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    component.properties = { ...component.properties, ...(extra as Record<string, unknown>) };
  }
  useSimulatorStore
    .getState()
    .recordAddComponent(
      component as Parameters<
        ReturnType<typeof useSimulatorStore.getState>['recordAddComponent']
      >[0],
    );
  return ok({ id: component.id, type, x, y });
}

function setPartProperty(args: Record<string, unknown>): ToolOutcome {
  const componentId = String(args.component_id ?? '');
  const key = String(args.key ?? '').trim();
  const part = findPart(componentId);
  if (!part) return fail(`No part with id "${componentId}".`);
  if (!key) return fail('key is required.');
  const prev = part.properties?.[key];
  // Same order as the canvas property panel: apply first, then record for
  // undo. recordSetProperty does not apply the value itself (applyNow: false).
  const sim = useSimulatorStore.getState();
  sim.updateComponent(componentId, { properties: { ...part.properties, [key]: args.value } });
  sim.recordSetProperty(componentId, key, prev, args.value);
  return ok({ id: componentId, key, value: args.value });
}

function movePart(args: Record<string, unknown>): ToolOutcome {
  const componentId = String(args.component_id ?? '');
  const x = Number(args.x);
  const y = Number(args.y);
  if (!findPart(componentId)) return fail(`No part with id "${componentId}".`);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return fail('x and y must be numbers.');
  const from = { x: findPart(componentId)!.x, y: findPart(componentId)!.y };
  // Match the canvas drag-end path: mutate/reroute first, then record the
  // already-applied move so Ctrl+Z and redo work for assistant-authored edits.
  const sim = useSimulatorStore.getState();
  sim.updateComponent(componentId, { x, y });
  sim.recordMove(componentId, from, { x, y });
  return ok({ id: componentId, x, y });
}

function removePart(args: Record<string, unknown>): ToolOutcome {
  const componentId = String(args.component_id ?? '');
  if (!findPart(componentId)) return fail(`No part with id "${componentId}".`);
  useSimulatorStore.getState().recordRemoveComponent(componentId);
  return ok({ removed: componentId });
}

async function addWire(args: Record<string, unknown>): Promise<ToolOutcome> {
  const fromId = String(args.from_component_id ?? '');
  let fromPin = String(args.from_pin ?? '');
  const toId = String(args.to_component_id ?? '');
  let toPin = String(args.to_pin ?? '');
  if (!fromId || !fromPin || !toId || !toPin)
    return fail('from_component_id, from_pin, to_component_id and to_pin are required.');
  // Pin elements may mount asynchronously, so resolve first and only then
  // translate aliases to the actual names the mounted elements expose.
  const a = await resolvePin(fromId, fromPin);
  if (!a)
    return fail(
      `Cannot find pin "${fromPin}" on "${fromId}". Pins: ${pinNamesOf(fromId).slice(0, 40).join(', ') || 'unknown'}`,
    );
  const b = await resolvePin(toId, toPin);
  if (!b)
    return fail(
      `Cannot find pin "${toPin}" on "${toId}". Pins: ${pinNamesOf(toId).slice(0, 40).join(', ') || 'unknown'}`,
    );

  const canonicalFrom = canonicalPinName(fromId, fromPin);
  const canonicalTo = canonicalPinName(toId, toPin);
  if (!canonicalFrom || !canonicalTo)
    return fail('Ambiguous pin alias. Use an exact pin name from the board or component pin list.');
  fromPin = canonicalFrom;
  toPin = canonicalTo;
  if (fromId === toId && fromPin === toPin) return fail('A wire needs two different pins.');

  const s = useSimulatorStore.getState();
  const obstacles = collectComponentObstacles(s.components, [fromId, toId]);
  const waypoints = routeAroundObstacles(a, b, obstacles) ?? [];

  const wire: Wire = {
    id: generateUUID(),
    start: { componentId: fromId, pinName: fromPin, x: a.x, y: a.y },
    end: { componentId: toId, pinName: toPin, x: b.x, y: b.y },
    waypoints,
    color: autoWireColor(fromPin),
    autoRouted: true,
  };
  s.recordAddWire(wire);
  return ok({ id: wire.id, from: `${fromId}.${fromPin}`, to: `${toId}.${toPin}` });
}

function removeWire(args: Record<string, unknown>): ToolOutcome {
  const wireId = String(args.wire_id ?? '');
  if (!useSimulatorStore.getState().wires.some((w) => w.id === wireId)) {
    return fail(`No wire with id "${wireId}".`);
  }
  useSimulatorStore.getState().recordRemoveWire(wireId);
  return ok({ removed: wireId });
}

async function auditCircuitWiring(args: Record<string, unknown>): Promise<ToolOutcome> {
  const initial = useSimulatorStore.getState();
  const pinBearingPartIds = initial.components
    .filter((part) => (ComponentRegistry.getInstance().getById(part.metadataId)?.pinCount ?? 0) > 0)
    .map((part) => part.id);
  await waitUntil(() => pinBearingPartIds.every((id) => pinNamesOf(id).length > 0), 1500);
  const sim = useSimulatorStore.getState();
  const audit = buildWiringAudit(
    sim.components.map((part) => ({
      id: part.id,
      type: part.metadataId,
      pins: pinNamesOf(part.id),
      ...inferPinContract(part.metadataId, pinNamesOf(part.id)),
    })),
    sim.boards.map((board) => ({
      id: board.id,
      type: board.boardKind,
      pins: pinNamesOf(board.id),
    })),
    sim.wires,
  );
  const section = args.section === undefined ? 'all' : args.section;
  const offset = args.offset === undefined ? 0 : args.offset;
  const limit = args.limit === undefined ? 20 : args.limit;
  if (typeof section !== 'string' || typeof offset !== 'number' || typeof limit !== 'number')
    return fail('Invalid audit pagination arguments.');
  try { return ok(pageWiringAudit(audit, section, offset, limit)); }
  catch (err) { return fail(err instanceof Error ? err.message : 'Invalid audit pagination arguments.'); }
}

// ── design reference, electrical check, spec ────────────────────────────────

/** A part's registry entry: its properties, so the model can set them right. */
function describePart(args: Record<string, unknown>): ToolOutcome {
  const type = String(args.type ?? '').trim();
  if (!type) return fail('type is required.');
  if (type in BOARD_KIND_LABELS) return fail(`"${type}" is a board. Use list_boards for boards.`);
  const meta = ComponentRegistry.getInstance().getById(type);
  if (!meta) return fail(`Unknown part type "${type}". Use list_parts to search.`);
  const properties = meta.properties.map((p) => ({
    name: p.name,
    type: p.type,
    default: p.defaultValue,
    ...(p.options ? { options: p.options } : {}),
    ...(p.min !== undefined ? { min: p.min } : {}),
    ...(p.max !== undefined ? { max: p.max } : {}),
    ...(p.description ? { description: p.description } : {}),
  }));
  return ok({
    id: meta.id,
    name: meta.name,
    category: meta.category,
    pins: meta.pinCount,
    ...(meta.description ? { description: meta.description } : {}),
    properties,
    ...(meta.ratings ? { ratings: meta.ratings } : {}),
  });
}

/** Read the last published electrical snapshot; never request another solve. */
function liveMeasurements(args: Record<string, unknown>): ToolOutcome {
  const id = args.component_id;
  if (typeof id !== 'string' || !id.trim()) return fail('component_id is required.');
  const sim = useSimulatorStore.getState();
  const part = sim.components.find((component) => component.id === id);
  if (!part) return fail(`No placed component with id "${id}". Use the current project components, not catalogue ids.`);
  const snapshot = useElectricalStore.getState();
  return ok({
    component_id: id,
    source: 'electrical store snapshot (latest published live simulation results, if any)',
    analysis_mode: snapshot.analysisMode,
    paused: snapshot.paused && sim.boards.length === 0,
    units: { voltage: 'V', current: 'A', power: 'W' },
    convention: 'DC current is positive from the first terminal to the second; power is positive when absorbed and negative when delivered. AC current is nonnegative RMS.',
    note: 'A paused reading may be frozen. This is not a preflight check or a real-world safety guarantee.',
    measurement: readLiveMeasurements(id, snapshot, {
      metadataId: part.metadataId,
      topology: measurementTopology(sim),
    }),
  });
}

async function electricalCheck(): Promise<ToolOutcome> {
  const report = await runElectricalCheck();
  return ok({ ...report });
}

function setSpec(args: Record<string, unknown>): ToolOutcome {
  const parsed = parseSpec(args.targets ?? []);
  if (!parsed.ok) return fail(parsed.error);
  setSpecTargets(parsed.targets);
  return ok({ targets: parsed.targets.length, spec: getSpec() });
}

// ── build and simulate ─────────────────────────────────────────────────────

type CompileWait = { ok: true; success: boolean; startedAt: number } | { ok: false; error: string };

// A command can be preparing work before it publishes progress. Keep its lock
// even after the caller times out, until a board result is actually observed.
const pendingAssistantCompiles = new Set<string>();
// A stopped board can retain an old piBooted flag until disconnect settles.
const stalePiBootFlags = new Set<string>();

/** Resolves when the compile started by `runEditorCommand` finishes. */
function waitForCompile(boardId: string, start: () => void): Promise<CompileWait> {
  return new Promise((resolve) => {
    let started = false;
    const previous = useCompileProgressStore.getState().entries[boardId];
    let settled = false;
    let startTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;

    const settle = (value: CompileWait, definitive = true) => {
      if (settled) return;
      settled = true;
      if (startTimer) clearTimeout(startTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (definitive) {
        unsubscribe?.();
        pendingAssistantCompiles.delete(boardId);
      }
      resolve(value);
    };

    const check = (state: ReturnType<typeof useCompileProgressStore.getState>) => {
      const entry = state.entries[boardId];
      if (!entry || entry === previous) return;
      started = true;
      if (entry.outcome !== null) {
        if (settled) {
          unsubscribe?.();
          pendingAssistantCompiles.delete(boardId);
        } else {
          settle({ ok: true, success: entry.outcome === 'success', startedAt: entry.startedAt });
        }
      }
    };

    unsubscribe = useCompileProgressStore.subscribe(check);
    try {
      start();
    } catch (err) {
      settle({
        ok: false,
        error: err instanceof Error ? err.message : 'Could not start compilation.',
      });
      return;
    }
    check(useCompileProgressStore.getState());
    if (settled) return;

    startTimer = setTimeout(() => {
      if (!started)
        settle(
          { ok: false, error: 'No board compile progress was observed. The request may still be preparing or may not have started; do not retry while its status is unknown. Check the toolbar and console.' },
          false,
        );
    }, COMPILE_START_TIMEOUT_MS);
    hardTimer = setTimeout(
      () =>
        settle(
          {
            ok: false,
            error: `No compile result was observed within ${COMPILE_TIMEOUT_MS / 1000} seconds. The build may still be running; check the toolbar and console before retrying.`,
          },
          false,
        ),
      COMPILE_TIMEOUT_MS,
    );
  });
}

async function compile(): Promise<ToolOutcome> {
  const sim = useSimulatorStore.getState();
  const board = sim.boards.find((b) => b.id === sim.activeBoardId);
  if (!board) return fail('No active board.');
  // The toolbar prepares chips before it publishes board progress. That phase
  // has no shared completion signal, so this tool cannot safely track or retry it.
  if (sim.components.some((part) => part.metadataId === 'custom-chip'))
    return fail('Custom-chip preparation cannot be tracked by this tool. Use the toolbar and check its status before retrying.');
  if (isPiBoardKind(board.boardKind)) {
    return ok({
      board_id: board.id,
      success: true,
      compiled: false,
      message: 'This Raspberry Pi runs Python directly; no board compilation was performed.',
    });
  }
  // The toolbar does not publish progress for this asynchronous path. Do not
  // claim success or wait for a progress entry that will never exist.
  if (board.languageMode === 'micropython')
    return fail(
      'MicroPython loading cannot be tracked by this tool. Use Run or the toolbar to load it.',
    );
  if (!hasEditorCommand('sim.compile'))
    return fail('Compile is unavailable: editor command is not registered.');
  if (pendingAssistantCompiles.has(board.id))
    return fail('A previous compile request is still pending or its status is unknown. Check the toolbar and console; do not retry yet.');
  if (useCompileProgressStore.getState().entries[board.id]?.outcome === null)
    return fail('A compile for the active board is already in progress.');
  pendingAssistantCompiles.add(board.id);
  const result = await waitForCompile(board.id, () => runEditorCommand('sim.compile'));
  if (!result.ok) return fail(result.error);
  if (result.success) return ok({ board_id: board.id, success: true, errors: [] });
  return ok({
    board_id: board.id,
    success: false,
    errors: compileErrorsSince(result.startedAt, board.id),
  });
}

async function startSimulation(): Promise<ToolOutcome> {
  const sim = useSimulatorStore.getState();
  const board = sim.boards.find((b) => b.id === sim.activeBoardId);
  if (!board) return fail('No active board.');
  const isPi = isPiBoardKind(board.boardKind);
  const piResult = (current: typeof board | undefined, already: boolean): ToolOutcome => {
    const running = !!current?.running;
    // piBooted means a Linux shell is ready, NOT that the user script ran.
    if (!current?.piBooted) stalePiBootFlags.delete(board.id);
    const bridgeConnected = current?.engineMode !== 'instant' && !!getBoardBridge(board.id)?.connected;
    const ready = running && bridgeConnected && !!current?.piBooted && !stalePiBootFlags.has(board.id);
    return ok({
      board_id: board.id,
      running,
      start_requested: true,
      ...(already ? { already_running: true } : {}),
      engine_mode: current?.engineMode ?? 'unknown',
      pi_ready: ready,
      bridge_connected: bridgeConnected,
      code_execution_confirmed: false,
      message: ready
        ? 'The Pi Linux shell is ready; script execution has not been confirmed.'
        : current?.engineMode === 'instant'
          ? 'Instant engine start was requested; code execution has not been confirmed.'
          : running
            ? 'The Pi start was requested; bridge connection and guest boot are not yet confirmed.'
            : 'The Pi has not started yet; check the simulator console.',
    });
  };
  if (board.running)
    return isPi ? piResult(board, true) : ok({ board_id: board.id, running: true, already_running: true });
  if (!hasEditorCommand('sim.run'))
    return fail('Run is unavailable: editor command is not registered.');
  // A non-Pi Run can auto-compile, including unobservable chip preparation.
  if (!isPi && sim.components.some((part) => part.metadataId === 'custom-chip'))
    return fail('Run may start untrackable custom-chip preparation. Use the toolbar and check its status before retrying.');
  if (!isPi && (pendingAssistantCompiles.has(board.id) || useCompileProgressStore.getState().entries[board.id]?.outcome === null))
    return fail('A compile is pending or its status is unknown. Check the toolbar before starting another build.');
  if (isPi && board.piBooted) stalePiBootFlags.add(board.id);
  runEditorCommand('sim.run');
  const running = await waitUntil(
    () => !!useSimulatorStore.getState().boards.find((b) => b.id === board.id)?.running,
    4000,
  );
  if (isPi) return piResult(useSimulatorStore.getState().boards.find((b) => b.id === board.id), false);
  return ok(
    running
      ? { board_id: board.id, running: true }
      : {
          board_id: board.id,
          running: false,
          hint: 'The board has not started yet. Check compilation and the simulator console.',
        },
  );
}

async function stopSimulation(): Promise<ToolOutcome> {
  if (!hasEditorCommand('sim.stop'))
    return fail('Stop is unavailable: editor command is not registered.');
  runEditorCommand('sim.stop');
  const stopped = await waitUntil(() => {
    const sim = useSimulatorStore.getState();
    return !sim.running && !sim.boards.some((board) => board.running);
  }, 3000);
  return ok({ running: !stopped });
}

function readSerial(args: Record<string, unknown>): ToolOutcome {
  const requested = Number(args.max_chars);
  const limit =
    Number.isFinite(requested) && requested > 0
      ? Math.max(1, Math.min(Math.floor(requested), SERIAL_CAP))
      : 2000;
  const text = useSimulatorStore.getState().serialOutput;
  return ok({ serial: text.slice(-limit), truncated: text.length > limit });
}

const SERIAL_WRITE_CAP = 2000;

/**
 * Type into the board's serial input. Goes through the store's `serialWrite`,
 * the same path the Serial Monitor's send box uses, so the sketch sees it as
 * keystrokes. Needed to answer a sketch that blocks on Serial input.
 */
function writeSerial(args: Record<string, unknown>): ToolOutcome {
  const text = String(args.text ?? '');
  if (!text) return fail('text is required.');
  if (text.length > SERIAL_WRITE_CAP)
    return fail(`text is longer than ${SERIAL_WRITE_CAP} characters.`);
  const s = useSimulatorStore.getState();
  if (!s.running) return fail('The simulation is not running. Start it before writing to serial.');
  const payload = args.newline === false ? text : text.endsWith('\n') ? text : `${text}\n`;
  s.serialWrite(payload);
  return ok({ wrote: payload.length, text: payload.slice(0, 120) });
}

// ── component skill ───────────────────────────────────────────────────────

/**
 * The component reference, fetched from the server. The server opens the other
 * tools only after this call succeeds, so a failure is reported as an error and
 * the model can try again.
 */
async function readComponentSkill(): Promise<ToolOutcome> {
  try {
    const content = await assistantSkill();
    return ok({ loaded: true, chars: content.length, content });
  } catch (err) {
    return fail(
      err instanceof Error
        ? `Could not load the component reference: ${err.message}`
        : 'Could not load the component reference.',
    );
  }
}

// ── dispatch ───────────────────────────────────────────────────────────────

/** Run one tool call. Never throws: failures come back as `ok: false`. */
export async function executeAssistantTool(name: string, rawArgs: string): Promise<ToolOutcome> {
  // The user asked to keep the design as is: refuse every hardware change.
  if (isMutatingTool(name) && isDesignLocked()) return fail(LOCKED_MESSAGE);

  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = rawArgs?.trim() ? JSON.parse(rawArgs) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>;
    } else {
      return fail('Tool arguments must be a JSON object.');
    }
  } catch {
    return fail('Tool arguments are not valid JSON.');
  }

  try {
    switch (name) {
      case 'read_component_skill':
        return await readComponentSkill();
      case 'read_file':
        return readProjectFile(String(args.path ?? ''));
      case 'write_file':
        return applyProjectFile(String(args.path ?? ''), String(args.content ?? ''));
      case 'list_parts':
        return listParts(args);
      case 'list_boards':
        return listBoards(args);
      case 'describe_part':
        return describePart(args);
      case 'read_live_measurements':
        return liveMeasurements(args);
      case 'electrical_check':
        return await electricalCheck();
      case 'probe_voltage':
      case 'inspect_waveform':
        return await runAssistantMeasurement(name, args);
      case 'set_spec':
        return setSpec(args);
      case 'search_libraries':
        return await searchLibraryIndex(args);
      case 'list_libraries':
        return listProjectLibraries();
      case 'install_library':
        return await installProjectLibrary(args);
      case 'add_board':
        return addBoard(args);
      case 'move_board':
        return moveBoard(args);
      case 'remove_board':
        return removeBoard(args);
      case 'set_active_board':
        return setActiveBoard(args);
      case 'control_button':
        return controlButton(args);
      case 'add_component':
        return addPart(args);
      case 'set_property':
        return setPartProperty(args);
      case 'move_component':
        return movePart(args);
      case 'remove_component':
        return removePart(args);
      case 'add_wire':
        return await addWire(args);
      case 'remove_wire':
        return removeWire(args);
      case 'audit_wiring':
        return await auditCircuitWiring(args);
      case 'compile':
        return await compile();
      case 'start_simulation':
        return await startSimulation();
      case 'stop_simulation':
        return await stopSimulation();
      case 'read_serial':
        return readSerial(args);
      case 'write_serial':
        return writeSerial(args);
      default:
        return fail(`Unknown tool "${name}".`);
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'The tool failed.');
  }
}
