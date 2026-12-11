/** Worker-only bounded Uno + resistive DC co-simulation. Never imported by web. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { verifyHexChecksum } from '../utils/hexParser';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { unreadableValues } from '../simulation/spice/valueFields';
import { parseValueWithUnits } from '../simulation/spice/valueParser';
import { BOARD_PIN_GROUPS } from '../simulation/spice/boardPinGroups';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ep = z.object({ componentId: id, pinName: z.string().max(20) }).strict();
const schema = z
  .object({
    hex: z.string().max(110_000),
    milliseconds: z.number().int().min(1).max(20),
    board: z.object({ id, boardKind: z.literal('arduino-uno') }).strict(),
    components: z
      .array(
        z
          .object({
            id,
            metadataId: z.literal('resistor'),
            properties: z
              .object({ value: z.union([z.string().max(30), z.number().finite()]) })
              .strict(),
          })
          .strict(),
      )
      .max(30),
    wires: z.array(z.object({ id, start: ep, end: ep }).strict()).max(100),
    probe: z.object({ positive: ep, negative: ep }).strict(),
  })
  .strict();
type Request = z.infer<typeof schema>;
const rail = BOARD_PIN_GROUPS['arduino-uno'];
const gpio = (p: string): number =>
  /^([0-9]|1[0-9])$/.test(p) ? Number(p) : /^A[0-5]$/.test(p) ? 14 + Number(p[1]) : -1;
function validHex(hex: string) {
  let eof = false,
    end = 0;
  for (const raw of hex.trim().split('\n')) {
    const line = raw.trim();
    if (
      eof ||
      !/^:[0-9a-f]{10,520}$/i.test(line) ||
      line.length % 2 !== 1 ||
      !verifyHexChecksum(line)
    )
      return false;
    const n = parseInt(line.slice(1, 3), 16),
      addr = parseInt(line.slice(3, 7), 16),
      kind = line.slice(7, 9);
    if (line.length !== 11 + 2 * n) return false;
    if (kind === '01' && n === 0 && addr === 0) eof = true;
    else if (
      kind === '00' &&
      n > 0 &&
      addr >= end &&
      addr + n <= 32768 &&
      (end !== 0 || addr === 0)
    )
      end = addr + n;
    else return false;
  }
  return eof && end > 0;
}
function validate(req: Request) {
  if (!validHex(req.hex)) throw Error('Invalid Uno Intel HEX.');
  const all = [req.board.id, ...req.components.map((c) => c.id)];
  if (
    new Set(all.map((s) => s.toLowerCase().replaceAll('-', '_'))).size !== all.length ||
    new Set(req.wires.map((w) => w.id)).size !== req.wires.length
  )
    throw Error('Duplicate or ambiguous identifiers.');
  const names = new Map<number, string>();
  for (const c of req.components) {
    const ohms = parseValueWithUnits(c.properties.value, NaN);
    if (unreadableValues(c).length || !Number.isFinite(ohms) || ohms < 1 || ohms > 1e9)
      throw Error('Resistor value must be between 1 and 1e9 ohms.');
  }
  for (const e of [
    ...req.wires.flatMap((w) => [w.start, w.end]),
    req.probe.positive,
    req.probe.negative,
  ]) {
    if (e.componentId === req.board.id) {
      if (
        gpio(e.pinName) < 0 &&
        !rail.gnd.includes(e.pinName) &&
        !rail.vcc_pins.includes(e.pinName)
      )
        throw Error('Unsupported board pin.');
      const p = gpio(e.pinName);
      if (p >= 0) {
        const old = names.get(p);
        if (old !== undefined && old !== e.pinName) throw Error('Aliased board GPIO.');
        names.set(p, e.pinName);
      }
    } else if (
      !req.components.some((c) => c.id === e.componentId) ||
      !['1', '2'].includes(e.pinName)
    )
      throw Error('Unknown component or resistor pin.');
  }
}
function checkDeck(deck: string) {
  if (deck.length > 64_000 || /[^\x20-\x7e\n\t]/.test(deck)) throw Error('Deck exceeds limits.');
  for (const raw of deck.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('*')) continue;
    if (
      /[;\\`'"$]/.test(line) ||
      (line.startsWith('.') && !/^\.(?:model|subckt|ends|param|op|options|end)(?:\s|$)/i.test(line))
    )
      throw Error('Unsupported generated deck.');
  }
}
export async function run(raw: unknown) {
  const req = schema.parse(raw);
  validate(req);
  const pm = new PinManager(),
    sim = new AVRSimulator(pm, 'uno');
  sim.loadHex(req.hex);
  let serial = '',
    dropped = 0;
  sim.onSerialData = (s) => {
    if (serial.length < 2048) serial += s;
    else dropped++;
  };
  const solver = new NgSpiceNodeAdapter({
    wasmDir: fileURLToPath(new URL('ngspice', import.meta.url)),
    snapshotLimits: true,
  });
  const wired = [
    ...new Set(
      req.wires
        .flatMap((w) => [w.start, w.end])
        .filter((e) => e.componentId === req.board.id)
        .map((e) => e.pinName),
    ),
  ];
  const pinNames = wired.filter((p) => gpio(p) >= 0);
  const wires = req.wires.map((w) => ({
    ...w,
    start: { ...w.start, x: 0, y: 0 },
    end: { ...w.end, x: 0, y: 0 },
    color: '#666',
    waypoints: [],
  }));
  let result: any;
  try {
    for (let step = 0; step <= req.milliseconds; step++) {
      const pinStates: Record<string, any> = {};
      for (const name of pinNames) {
        const p = gpio(name);
        if (pm.getPwmValue(p) > 0)
          throw Error('PWM is unsupported by the sampled DC co-simulator.');
        if (pm.getPad(p).drive !== 'z')
          pinStates[name] = { type: 'digital', v: pm.getPad(p).drive === 'high' ? 5 : 0 };
        else if (pm.getPinPull(p)) pinStates[name] = { type: 'input', pull: pm.getPinPull(p) };
      }
      const canvas = {
        components: req.components,
        wires,
        boards: [{ id: req.board.id, boardKind: 'arduino-uno' as const, pinStates }],
      };
      const deck = buildNetlist({ ...buildInputFromStore(canvas), analysis: { kind: 'op' } });
      checkDeck(deck.netlist);
      const net = (e: { componentId: string; pinName: string }) =>
        deck.pinNetMap.get(`${e.componentId}:${e.pinName}`);
      const positive = net(req.probe.positive),
        negative = net(req.probe.negative);
      const valid = (n: string | undefined) =>
        n !== undefined &&
        deck.sourcedNets.has(n) &&
        deck.floatingGroupByNet.get(n) === deck.floatingGroupByNet.get('0');
      if (!valid(positive) || !valid(negative))
        throw Error('Probe is unwired, floating, or lacks a modeled source.');
      const inputs = pinNames.filter((name) => pm.getPad(gpio(name)).drive === 'z');
      const inputNets = inputs.map((name) => net({ componentId: req.board.id, pinName: name }));
      if (inputNets.some((n) => !valid(n)))
        throw Error('A wired input is floating or lacks a modeled source.');
      const nets = [...new Set([positive!, negative!, ...(inputNets as string[])])].filter(
        (n) => n !== '0',
      );
      await solver.loadCircuit(deck.netlist);
      const solved = await solver.solve(
        { kind: 'op' },
        { vectorsOfInterest: nets.map((n) => `v(${n})`) },
      );
      const value = (n: string) => {
        if (n === '0') return 0;
        const v = solved.vectors.get(`v(${n.toLowerCase()})`);
        if (!v || v.imag || v.real.length !== 1 || !Number.isFinite(v.real[0]))
          throw Error('Missing or invalid solver vector.');
        return v.real[0]!;
      };
      const vpos = value(positive!),
        vneg = value(negative!);
      for (let i = 0; i < inputs.length; i++) {
        const p = gpio(inputs[i]!),
          v = value(inputNets[i]!);
        if (v < 0 || v > 5 || (v > 1.5 && v < 3))
          throw Error('Input voltage is outside the modeled digital thresholds.');
        sim.setPinState(p, v >= 3);
        if (p >= 14 && p <= 19) {
          const adc = sim.getADC();
          if (!adc) throw Error('ADC unavailable.');
          adc.channelValues[p - 14] = v;
        }
      }
      result = { reading_v: vpos - vneg, positive_net: positive, negative_net: negative };
      if (step < req.milliseconds) {
        const target = sim.getCurrentCycles() + 16000;
        while (sim.getCurrentCycles() < target) sim.step();
      }
    }
    return {
      ok: true,
      data: {
        ...result,
        guest_ms: sim.getCurrentCycles() / 16000,
        serial_output: serial.replace(/[^\P{C}\t\r\n]/gu, ''),
        serial_dropped_bytes: dropped,
        mode: 'sampled_resistive_dc_uno',
        snapshot_revision: createHash('sha256')
          .update(
            JSON.stringify({ board: req.board, components: req.components, wires: req.wires }),
          )
          .digest('hex'),
        limitations: [
          '1 ms sampled coupling, not cycle-accurate; guest starts before first sample',
          'resistive DC operating points only; no reactive behavior, PWM, waveform, live editor, button or safety claims',
        ],
      },
    };
  } finally {
    solver.dispose();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log = () => {};
  try {
    const data = readFileSync(0, 'utf8');
    if (Buffer.byteLength(data) > 256_000) throw Error('Request too large.');
    process.stdout.write(JSON.stringify(await run(JSON.parse(data))));
  } catch (e) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        error: e instanceof Error ? e.message : 'Co-simulation failed.',
      }),
    );
  }
}
