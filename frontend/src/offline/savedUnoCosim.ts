/** Dedicated-worker RPC entry point. Never import into the web app. */
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import type { PinSourceState } from '../simulation/spice/types';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { unreadableValues } from '../simulation/spice/valueFields';
import { parseValueWithUnits } from '../simulation/spice/valueParser';
import { validHex, checkDeck } from './unoDcGuards';

console.log = () => {}; // stdout is exclusively JSON RPC.
const CYCLES_PER_MS = 16_000;
const MAX_MS = 30_000;
const MAX_ACTIONS = 48;
const MAX_SOLVES = 64;
const MAX_TRACE = 8;
const MAX_UART = 2048;
const MAX_INPUT = 1024;

type Endpoint = { componentId: string; pinName: string };
type Circuit = { // Only written by the worker's validated snapshot projector.
  board: { id: string; boardKind: 'arduino-uno' };
  components: { id: string; metadataId: string; properties: Record<string, string | boolean | number> }[];
  wires: { id: string; start: Endpoint; end: Endpoint }[];
  button: string | null;
  buttonPin: string | null;
  gpio: string[];
};
type Reading = {
  leds: { component_id: string; current_a: number; anode_to_cathode_v: number }[];
  button: { component_id: string; pressed: boolean; input_v: number; logic: 'HIGH' | 'LOW' } | null;
};
type Transition = { guest_ms: number; led_current_a: number[]; button_logic: 'HIGH' | 'LOW' | null };
type Command = { action: string; circuit?: Circuit; hex?: string; advance_ms?: number; pressed?: boolean; text?: string };
class Refusal extends Error {}

class Session {
  readonly pm = new PinManager();
  readonly sim = new AVRSimulator(this.pm, 'uno');
  readonly solver = new NgSpiceNodeAdapter({
    wasmDir: fileURLToPath(new URL('ngspice', import.meta.url)), snapshotLimits: true,
  });
  readonly cache = new Map<string, Reading>();
  readonly ids: Map<string, string>;
  readonly circuit: Circuit;
  readonly wires;
  readonly ledIds;
  guestMs = 0;
  actions = 0;
  pressed = false;
  output: number[] = [];
  dropped = 0;
  inputBytes = 0;
  lastState: string | undefined;
  reading: Reading | undefined;

  constructor(circuit: Circuit, hex: string) {
    this.circuit = circuit;
    // Disjoint, generated card identifiers avoid collisions between a drawn ID
    // and the suffixes the shared netlist builder appends for model internals.
    this.ids = new Map([[circuit.board.id, 'uno'], ...circuit.components.map((c, index): [string, string] => [c.id, `p${index}`])]);
    const endpoint = (e: Endpoint) => ({ ...e, componentId: this.ids.get(e.componentId)!, x: 0, y: 0 });
    this.wires = circuit.wires.map((w) => ({
      ...w, start: endpoint(w.start), end: endpoint(w.end),
      color: '#666', waypoints: [],
    }));
    this.ledIds = circuit.components.filter((c) => c.metadataId === 'led').map((c) => c.id);
    for (const c of circuit.components) {
      if (c.metadataId !== 'resistor') continue;
      const r = parseValueWithUnits(c.properties.value, NaN);
      if (unreadableValues(c).length || !Number.isFinite(r) || r < 100 || r > 100_000)
        throw new Refusal('Series resistors must be between 100 ohms and 100 kilohms.');
    }
    this.sim.loadHex(hex);
    this.sim.onSerialData = (byte) => {
      if (this.output.length < MAX_UART) this.output.push(byte.charCodeAt(0));
      else this.dropped++;
    };
  }

  async solve(drives: string[]): Promise<Reading> {
    const { board, components, button, buttonPin, gpio } = this.circuit;
    const pinStates = Object.fromEntries(gpio.map((pin, i): [string, PinSourceState] => [pin,
      pin === buttonPin ? { type: 'input', pull: 1 } : { type: 'digital', v: drives[i] === 'high' ? 5 : 0 },
    ]));
    const deck = buildNetlist({ ...buildInputFromStore({
      boards: [{ ...board, id: this.ids.get(board.id)!, pinStates }], wires: this.wires,
      components: components.map((c) => ({ ...c, id: this.ids.get(c.id)!,
        properties: c.id === button ? { pressed: this.pressed } : c.properties,
      })),
    }), analysis: { kind: 'op' } });
    checkDeck(deck.netlist);
    const vectors = new Set<string>();
    const voltage = (part: string, pin: string) => {
      const net = deck.pinNetMap.get(`${this.ids.get(part)}:${pin}`);
      if (!net || !deck.sourcedNets.has(net) || deck.floatingGroupByNet.has(net))
        throw Error('Missing, unsourced or floating net.');
      if (net === '0') return null;
      const vector = `v(${net.toLowerCase()})`;
      vectors.add(vector);
      return vector;
    };
    const diodeVectors = this.ledIds.map((id) => {
      const source = `V_${this.ids.get(id)}_sense`;
      if (!deck.voltageSources.includes(source)) throw Error('Missing LED sense source.');
      const current = `i(${source.toLowerCase()})`;
      vectors.add(current);
      return { id, current, a: voltage(id, 'A'), c: voltage(id, 'C') };
    });
    const buttonVector = buttonPin === null ? null : voltage(board.id, buttonPin);
    await this.solver.loadCircuit(deck.netlist);
    const result = await this.solver.solve({ kind: 'op' }, { vectorsOfInterest: [...vectors] });
    const read = (name: string | null) => {
      if (name === null) return 0;
      const v = result.vectors.get(name);
      if (!v || v.imag || v.real.length !== 1 || !Number.isFinite(v.real[0]))
        throw Error('Missing or invalid operating-point vector.');
      return v.real[0]!;
    };
    const v = read(buttonVector);
    if (button && (v < -1e-6 || v > 5 + 1e-6 || (v > 1.5 && v < 3)))
      throw new Refusal('Button voltage does not give a valid digital level.');
    return {
      leds: diodeVectors.map(({ id, current, a, c }) => ({
        component_id: id, current_a: read(current), anode_to_cathode_v: read(a) - read(c),
      })),
      button: button ? { component_id: button, pressed: this.pressed, input_v: v, logic: v >= 3 ? 'HIGH' : 'LOW' } : null,
    };
  }

  async advance(ms: number, starting: boolean) {
    const trace: Transition[] = [];
    let dropped = 0;
    const target = Math.min(MAX_MS, this.guestMs + ms);
    for (;;) {
      const { gpio, buttonPin } = this.circuit;
      const drives = gpio.map((pin) => this.pm.getPad(Number(pin)).drive);
      if (gpio.some((pin) => {
        const pwm = this.pm.getPwmValue(Number(pin));
        return pwm > 0 && pwm < 1;
      })) throw new Refusal('PWM on a wired pin is unsupported.');
      const ready = gpio.every((pin, i) => pin === buttonPin
        ? drives[i] === 'z' && this.pm.getPinPull(Number(pin)) === 1 : drives[i] !== 'z');
      if (ready) {
        const key = `${Number(this.pressed)}:${drives.join(',')}`;
        let reading = this.cache.get(key);
        if (!reading) {
          if (this.cache.size >= MAX_SOLVES) throw new Refusal('Reached the distinct circuit state limit.');
          reading = await this.solve(drives);
          this.cache.set(key, reading);
        }
        if (reading.button && buttonPin !== null) this.sim.setPinState(Number(buttonPin), reading.button.logic === 'HIGH');
        if (key !== this.lastState) {
          if (trace.length < MAX_TRACE) trace.push({ guest_ms: this.guestMs,
            led_current_a: reading.leds.map((l) => l.current_a), button_logic: reading.button?.logic ?? null });
          else dropped++;
          this.lastState = key;
        }
        this.reading = reading;
      } else if (!starting || this.reading || this.guestMs === target) {
        throw new Refusal('Set all LED GPIOs to OUTPUT and the button GPIO to INPUT_PULLUP in the first 20 guest ms.');
      }
      if (this.guestMs === target) break;
      this.guestMs++;
      while (this.sim.getCurrentCycles() < this.guestMs * CYCLES_PER_MS) this.sim.step();
    }
    return { reading: this.reading, transitions: trace, transitions_dropped: dropped };
  }

  async command(args: Command) {
    if (args.action === 'stop') return { ok: true, closed: true, data: {
      running: false, guest_ms: this.guestMs, serial_output: '', serial_dropped_bytes: 0,
    } };
    const starting = args.action === 'start';
    if (!starting) this.actions++;
    const ms = args.advance_ms ?? 20;
    if (!Number.isInteger(ms) || ms < 0 || ms > 1000) throw new Refusal('Invalid advance_ms.');
    if (args.action === 'button') {
      if (!this.circuit.button || typeof args.pressed !== 'boolean') throw new Refusal('No saved button.');
      this.pressed = args.pressed;
    } else if (args.action === 'write_serial') {
      const text = args.text;
      if (!text || !/^[\t\r\n -~]{1,128}$/.test(text) || this.inputBytes + text.length > MAX_INPUT)
        throw new Refusal('Use 1–128 ASCII bytes per command, at most 1024 per session.');
      this.inputBytes += text.length;
      this.sim.serialWrite(text);
    } else if (!starting && args.action !== 'read_serial') throw new Refusal('Unknown action.');
    const observed = await this.advance(ms, starting);
    const closed = this.actions >= MAX_ACTIONS || this.guestMs >= MAX_MS;
    const serial = Buffer.from(this.output).toString('utf8').replace(/[^\P{C}\t\r\n]/gu, '');
    const dropped = this.dropped;
    this.output = [];
    this.dropped = 0;
    return { ok: true, closed, data: { ...observed, running: !closed, guest_ms: this.guestMs,
      serial_output: serial, serial_dropped_bytes: dropped } };
  }
}

let session: Session | undefined;
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
setTimeout(() => process.exit(0), 90_000).unref();
try {
  for await (const line of input) {
    try {
      if (line.length > 125_000) throw Error('Oversized RPC.');
      const args = JSON.parse(line) as Command;
      if (args.action === 'start') {
        if (session || !args.circuit || typeof args.hex !== 'string' || args.hex.length > 110_000 || !validHex(args.hex))
          throw new Refusal('Expected a fresh session with a valid saved Uno circuit and HEX.');
        session = new Session(args.circuit, args.hex);
      }
      if (!session) throw new Refusal('No saved Uno circuit running.');
      const reply = await session.command(args);
      if (!process.stdout.write(`${JSON.stringify(reply)}\n`))
        await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
      if (reply.closed) break;
    } catch (e) {
      const error = e instanceof Refusal ? e.message : 'The saved Uno engine could not solve the circuit.';
      process.stdout.write(`${JSON.stringify({ ok: false, closed: true, error })}\n`);
      break;
    }
  }
} finally {
  session?.solver.dispose();
  input.close();
  process.stdin.destroy();
}
