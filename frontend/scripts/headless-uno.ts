/** Worker-only entry point. Bundle for Node; never import in the web app. */
import { createInterface } from 'node:readline';
import { AVRSimulator } from '../src/simulation/AVRSimulator';
import { PinManager } from '../src/simulation/PinManager';
import { verifyHexChecksum } from '../src/utils/hexParser';

// Keep stdout an RPC channel even when shared engine diagnostics change.
console.log = () => {};
const BUTTON_PIN = 2;
const MAX_CYCLES = 5 * 16_000_000;
const MAX_OUTPUT = 2048;
const MAX_INPUT = 1024;
let sim: AVRSimulator | undefined;
let output: number[] = [];
let dropped = 0;
let inputBytes = 0;
let pressed = false;
let operations = 0;

function validUnoHex(hex: unknown): hex is string {
  if (typeof hex !== 'string' || hex.length > 110_000) return false;
  let eof = false;
  let end = 0;
  for (const raw of hex.trim().split('\n')) {
    const line = raw.trim();
    if (eof || !/^:[0-9a-f]{10,520}$/i.test(line) || line.length % 2 !== 1) return false;
    const bytes = Number.parseInt(line.slice(1, 3), 16);
    const address = Number.parseInt(line.slice(3, 7), 16);
    const kind = line.slice(7, 9);
    if (line.length !== 11 + 2 * bytes || !verifyHexChecksum(line)) return false;
    if (kind === '01' && !bytes && !address) eof = true;
    else if (kind === '00' && bytes > 0 && address >= end && address + bytes <= 32_768) {
      if (!end && address !== 0) return false;
      end = address + bytes;
    } else return false; // Only the toolchain's ordinary 16-bit Uno records.
  }
  return eof && end > 0;
}

function advance(milliseconds: number) {
  if (!sim) return;
  const target = Math.min(MAX_CYCLES, sim.getCurrentCycles() + milliseconds * 16_000);
  while (sim.getCurrentCycles() < target) sim.step();
}

function command(args: Record<string, unknown>) {
  if (args.action === 'start') {
    if (sim || !validUnoHex(args.hex)) return { ok: false, error: 'Expected a fresh session and valid Uno Intel HEX.' };
    sim = new AVRSimulator(new PinManager(), 'uno');
    sim.onSerialData = (byte) => {
      if (output.length < MAX_OUTPUT) output.push(byte.charCodeAt(0));
      else dropped++;
    };
    sim.loadHex(args.hex);
    sim.setPinState(BUTTON_PIN, true);
    advance(20);
  } else {
    if (!sim) return { ok: false, error: 'No running Uno fixture.' };
    if (args.action !== 'stop') {
      if (operations >= 48 || sim.getCurrentCycles() >= MAX_CYCLES) {
        sim = undefined;
        return { ok: false, error: 'Uno fixture reached its action or guest time limit.', closed: true };
      }
      const ms = args.advance_ms ?? 20;
      if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0 || ms > 250) {
        return { ok: false, error: 'advance_ms must be an integer from 0 to 250.' };
      }
      if (args.action === 'button') {
        if (typeof args.pressed !== 'boolean') return { ok: false, error: 'Expected pressed=true or pressed=false.' };
        pressed = args.pressed;
        sim.setPinState(BUTTON_PIN, !pressed);
      } else if (args.action === 'write_serial') {
        if (typeof args.text !== 'string' || !args.text.length
          || args.text.length > 128 || /[^\x09\x0a\x0d\x20-\x7e]/.test(args.text)
          || inputBytes + args.text.length > MAX_INPUT) {
          return { ok: false, error: 'Use 1–128 ASCII text bytes per command, at most 1024 bytes per session.' };
        }
        inputBytes += args.text.length;
        sim.serialWrite(args.text);
      } else if (args.action !== 'read_serial') return { ok: false, error: 'Unknown Uno fixture action.' };
      operations++;
      advance(ms);
    }
  }
  const stopped = args.action === 'stop' || sim.getCurrentCycles() >= MAX_CYCLES || operations >= 48;
  const result = { ok: true, data: {
    board: 'arduino-uno', fixture: 'ideal active-low D2 button; UART0; no project circuit',
    running: !stopped, guest_ms: sim.getCurrentCycles() / 16_000, pressed,
    serial_output: Buffer.from(output).toString('utf8').replace(/[^\P{C}\t\r\n]/gu, ''),
    serial_dropped_bytes: dropped,
  }, closed: stopped };
  output = [];
  dropped = 0;
  if (stopped) sim = undefined;
  return result;
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
// Also expire if the Python process remains alive but loses its DB connection.
setTimeout(() => process.exit(0), 90_000).unref();
for await (const line of input) {
  try {
    const reply = line.length <= 125_000 ? command(JSON.parse(line)) : { ok: false, error: 'Oversized Uno fixture request.' };
    if (!process.stdout.write(`${JSON.stringify(reply)}\n`)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
    if ('closed' in reply && reply.closed) break;
  } catch {
    process.stdout.write('{"ok":false,"error":"Uno fixture engine failed.","closed":true}\n');
    break;
  }
}
input.close();
process.stdin.destroy();
