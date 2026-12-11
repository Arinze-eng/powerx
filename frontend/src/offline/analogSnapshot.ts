/** Isolated stdin/stdout entry point; built only for dedicated board workers. */
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BOARD_PIN_GROUPS } from '../simulation/spice/boardPinGroups';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlistWithAdapter } from '../simulation/spice/runNetlist';
import { unreadableValues } from '../simulation/spice/valueFields';
import { parseValueWithUnits } from '../simulation/spice/valueParser';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { buildPreflightSnapshot, preflightHasSubject } from '../simulation/verify/preflightSnapshot';
import type { RatedPart } from '../simulation/verify/transistorStress';
import type { BoardKind } from '../types/board';
import { runElectricalCheckOnSnapshot } from '../components/assistant/electricalCheckCore';
import { runAnalogMeasurement } from '../components/assistant/analogMeasurementCore';
import { parseSpec } from '../components/assistant/designLoop';

const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const fail = (status: string, error: string) => ({ ok: false, data: { status, error } });
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const safeText = z.string().min(1).regex(/^[^\x00-\x1f\x7f]+$/u);
const label = safeText.max(128);
const component = z.object({ id, metadataId: id, properties: z.record(z.string(), z.unknown()).default({}) });
const board = z.object({ id, boardKind: id, seatedOn: z.unknown() });
const endpoint = z.object({ componentId: id, pinName: label });
const wire = z.object({ id, start: endpoint, end: endpoint });
const argsObject = z.record(z.string(), z.unknown());
const specInput = z.array(z.object({
  component_id: label, quantity: z.enum(['voltage', 'current', 'power']),
  pin: label.optional(), reference_pin: label.optional(), label: safeText.max(512).optional(),
  min: z.number().finite().optional(), max: z.number().finite().optional(),
}).strict()).max(20);
const envelope = z.object({
  operation: z.enum(['electrical_check', 'probe_voltage', 'inspect_waveform', 'set_spec']),
  args: argsObject,
  spec: z.unknown(),
  design_locked: z.boolean().default(false),
  snapshot: z.object({
    components_json: z.string(), boards_json: z.string(), wires_json: z.string(),
  }).optional(),
});

function validateDeck(deck: string) {
  if (deck.length > 256_000 || /[^\x20-\x7e\n\t]/.test(deck))
    throw new Error('Generated deck is outside the offline limits.');
  // Only decks built by the shared frontend are accepted. No control, file,
  // shell, or include statements, even if a future model accidentally emits one.
  for (const raw of deck.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('*')) continue;
    if (/[;\\`'"$]/.test(line) || (line.startsWith('.') && !/^\.(?:model|subckt|ends|param|op|tran|options|end)(?:\s|$)/i.test(line)))
      throw new Error('Generated deck contains an unsupported card.');
    if (line.startsWith('.tran ')) {
      const [, tstep, tstop] = line.split(/\s+/);
      const step = parseValueWithUnits(tstep, NaN);
      const stop = parseValueWithUnits(tstop, NaN);
      if (!(step > 0 && stop > 0 && stop <= 5 && stop / step <= 20_000))
        throw new Error('Preflight transient exceeds the offline step or time budget.');
    }
  }
}

async function execute(raw: unknown) {
  const req = envelope.parse(raw);
  const spec = parseSpec(specInput.parse(req.operation === 'set_spec' ? req.args.targets : req.spec ?? []));
  if (!spec.ok) return fail('invalid_input', spec.error);
  if (req.operation === 'set_spec') {
    if (Object.keys(req.args).length !== 1) return fail('invalid_input', 'Only targets may be supplied.');
    return { ok: true, data: { targets: spec.targets.length, spec: spec.targets, scope: 'background_job_only' } };
  }
  if (req.operation === 'electrical_check' && Object.keys(req.args).length)
    return fail('invalid_input', 'electrical_check accepts no arguments.');
  if (!req.snapshot) return fail('invalid_input', 'A saved circuit snapshot is required.');
  const components = z.array(component).max(300).parse(JSON.parse(req.snapshot.components_json));
  const boards = z.array(board).max(300).parse(JSON.parse(req.snapshot.boards_json));
  const wires = z.array(wire).max(1200).parse(JSON.parse(req.snapshot.wires_json));
  if (components.length + boards.length > 300)
    return fail('budget_exceeded', 'Snapshot exceeds the 300-part limit.');
  if (boards.some((b) => b.seatedOn || b.boardKind === 'default' || !Object.hasOwn(BOARD_PIN_GROUPS, b.boardKind)))
    return fail('unsupported_snapshot', 'This saved circuit includes a seated or unsupported board; use the live editor.');
  const entities = new Set([...components, ...boards].map((item) => item.id.toLowerCase().replaceAll('-', '_')));
  const exactIds = new Set([...components, ...boards].map((item) => item.id));
  if (entities.size !== components.length + boards.length || new Set(wires.map((w) => w.id)).size !== wires.length ||
      wires.some((w) => !exactIds.has(w.start.componentId) || !exactIds.has(w.end.componentId)))
    return fail('invalid_snapshot', 'The saved circuit has ambiguous IDs or a wire with a missing endpoint.');
  // The measurement core and the verifier operate on the exact same snapshot,
  // but only electrical_check synthesizes the browser preflight GPIO levels.
  const state = {
    components, wires: wires.map((w) => ({
      ...w, start: { ...w.start, x: 0, y: 0 }, end: { ...w.end, x: 0, y: 0 }, color: '#666', waypoints: [],
    })),
    boards: boards.map((b) => ({ id: b.id, boardKind: b.boardKind as BoardKind, pinStates: {} })),
  };
  const snapshot_revision = createHash('sha256').update(JSON.stringify(state)).digest('hex');
  const makeSolver = () => new NgSpiceNodeAdapter({ wasmDir: here('ngspice'), snapshotLimits: true });
  if (req.operation !== 'electrical_check') {
    const unreadable = components.find((c) => unreadableValues(c).some((v) => !v.empty));
    if (unreadable) return fail('invalid_snapshot', `Part ${unreadable.id} has an invalid analog value. Fix it before probing.`);
    const result = await runAnalogMeasurement(req.operation, req.args, () => ({ canvas: state, makeSolver, validateDeck }));
    return { ...result, data: { ...result.data, snapshot_revision } };
  }
  const ratings = JSON.parse(readFileSync(here('ratings.json'), 'utf8')) as Record<string, RatedPart>;
  const preflight = () => buildPreflightSnapshot(state);
  let cached: ReturnType<typeof preflight> | undefined;
  const get = () => cached ??= preflight();
  const adapter = makeSolver();
  try {
    const report = await runElectricalCheckOnSnapshot({
      sim: state,
      spec: spec.targets,
      designLocked: req.design_locked,
      requireSourcedReference: true,
      hasSubject: () => preflightHasSubject(state),
      buildDeck: () => buildNetlist({ ...buildInputFromStore(get().snap), analysis: { kind: 'op' } }),
      verify: () => verifyCircuit(buildInputFromStore(get().snap), {
        synthesizedPins: get().synthesizedPins,
        ratingsOf: (id) => Object.hasOwn(ratings, id) ? ratings[id] : undefined,
        captureWaveforms: true,
        runNetlist: (deck) => {
          validateDeck(deck);
          return runNetlistWithAdapter(deck, adapter);
        },
      }),
    });
    return { ok: true, data: { ...report, snapshot_revision, mode: 'offline_forced_gpio_preflight_no_firmware' } };
  } finally {
    adapter.dispose();
  }
}

// Only run when invoked as the worker entrypoint, not when imported by tests.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const input = readFileSync(0, 'utf8');
    const result = await execute(JSON.parse(input));
    const encoded = JSON.stringify(result);
    process.stdout.write(Buffer.byteLength(encoded) <= 31_000 ? encoded : JSON.stringify(
      fail('result_too_large', 'Reduce waveform preview points or simplify the circuit; the result exceeds the offline response limit.'),
    ));
  } catch (error) {
    const detail = error instanceof z.ZodError ? `${error.issues[0]?.path.join('.')}: ${error.issues[0]?.message}` : '';
    process.stdout.write(JSON.stringify(fail('invalid_input', detail || 'The saved circuit or solver environment could not be read.')));
  }
}
