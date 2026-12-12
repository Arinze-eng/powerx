/** Real Uno and Pico I2C console firmware talking to the registered BH1750
 * over the wired board-bus fabric (including live slider updates). */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

vi.stubGlobal('window', {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
let nextFrame = 1;
vi.stubGlobal('requestAnimationFrame', () => nextFrame++);
vi.stubGlobal('cancelAnimationFrame', () => {});

import { useSimulatorStore, getBoardSimulator } from '../../store/useSimulatorStore';
import type { AVRSimulator } from '../../simulation/AVRSimulator';
import type { RP2040Simulator } from '../../simulation/RP2040Simulator';
import '../../simulation/parts';
import { PartSimulationRegistry } from '../../simulation/parts/PartSimulationRegistry';
import { dispatchSensorUpdate } from '../../simulation/SensorUpdateRegistry';
import { busRegistry } from '../../simulation/buses';

const here = (rel: string) => fileURLToPath(new URL(`./fixtures/${rel}`, import.meta.url));
const UNO_HEX = readFileSync(here('conf-i2c-console/uno/conf-i2c-console.ino.hex'), 'utf-8');
const PICO_BIN = readFileSync(here('conf-i2c-console/pico/conf-i2c-console.ino.bin')).toString(
  'base64',
);

const hex2 = (b: number) => b.toString(16).padStart(2, '0');

interface Exchange {
  status: number;
  read: number[];
}

/** Wire's status and bytes from the guest's '=<status> <hh> ..' answer. */
function parse(answer: string): Exchange {
  const words = answer.split(/\s+/).filter(Boolean);
  return { status: parseInt(words[0], 10), read: words.slice(1).map((h) => parseInt(h, 16)) };
}

/** The Uno's guest, stepped instruction by instruction (the store's frame clock never fires here). */
class UnoConsole {
  out = '';
  readonly id: string;
  private booted = false;
  constructor(id: string) {
    this.id = id;
    const st = useSimulatorStore.getState();
    this.sim.onSerialData = (ch: string) => {
      this.out += ch;
    };
    st.compileBoardProgram(id, UNO_HEX);
    st.startBoard(id);
  }
  get sim(): AVRSimulator {
    return getBoardSimulator(this.id) as unknown as AVRSimulator;
  }
  exchange(address: number, write: number[], read: number): Exchange {
    if (!this.booted) {
      this.stepUntil(() => /READY\r?\n/.test(this.out), 3_000_000, 'the Uno never printed READY');
      this.booted = true;
    }
    const mark = this.out.length;
    this.sim.serialWrite(`x 0 ${hex2(address)} ${read} ${write.map(hex2).join(' ')}\n`);
    let answer = '';
    this.stepUntil(
      () => {
        const m = /=([^\r\n]*)\r?\n/.exec(this.out.slice(mark));
        if (m) answer = m[1].trim();
        return m !== null;
      },
      8_000_000,
      'the Uno did not answer',
    );
    return parse(answer);
  }
  private stepUntil(done: () => boolean, budget: number, what: string): void {
    for (let i = 0; i < budget; i++) {
      this.sim.step();
      if ((i & 0xff) === 0 && done()) return;
    }
    if (!done()) throw new Error(`${what}; serial: ${JSON.stringify(this.out.slice(-160))}`);
  }
}

/** The Pico's guest, run in 1 ms frames of the production frame body. */
class PicoConsole {
  out = '';
  readonly id: string;
  private booted = false;
  constructor(id: string) {
    this.id = id;
    this.sim.onSerialData = (ch: string) => {
      this.out += ch;
    };
    useSimulatorStore.getState().compileBoardProgram(id, PICO_BIN);
  }
  get sim(): RP2040Simulator {
    return getBoardSimulator(this.id) as unknown as RP2040Simulator;
  }
  exchange(address: number, write: number[], read: number): Exchange {
    if (!this.booted) {
      this.waitFor('READY', 0, 3000);
      this.booted = true;
    }
    const mark = this.out.length;
    const text = `x 0 ${hex2(address)} ${read} ${write.map(hex2).join(' ')}\n`;
    // The PL011 RX FIFO is 32 deep: hand the line over in slices.
    for (let i = 0; i < text.length; i += 16) {
      this.sim.serialWrite(text.slice(i, i + 16));
      this.sim.runFrameForTime(1);
    }
    for (let t = 0; t < 800; t++) {
      const m = /=([^\r\n]*)\r?\n/.exec(this.out.slice(mark));
      if (m) return parse(m[1].trim());
      this.sim.runFrameForTime(1);
    }
    throw new Error(`the Pico did not answer; got ${JSON.stringify(this.out.slice(mark))}`);
  }
  private waitFor(text: string, from: number, maxMs: number): void {
    for (let t = 0; t < maxMs && this.out.indexOf(text, from) < 0; t++) this.sim.runFrameForTime(1);
    if (this.out.indexOf(text, from) < 0) {
      throw new Error(
        `the Pico never printed ${text}; got ${JSON.stringify(this.out.slice(from))}`,
      );
    }
  }
}

let seq = 0;
const live: Array<() => void> = [];
afterEach(() => {
  for (const f of live.splice(0)) f();
  useSimulatorStore.setState({ components: [], wires: [] } as never);
});

/** Both boards, the light sensor on the Pico, the headers wired together. */
function bench(address = '0x23') {
  const st = useSimulatorStore.getState();
  const uno = `uno-xb${++seq}`;
  const pico = `pico-xb${seq}`;
  st.addBoard('arduino-uno', 0, 0, uno);
  st.addBoard('raspberry-pi-pico', 0, 300, pico);
  const part = `bme-xb${seq}`;
  const wire = (id: string, a: [string, string], b: [string, string]) =>
    useSimulatorStore.getState().addWire({
      id,
      start: { componentId: a[0], pinName: a[1], x: 0, y: 0 },
      end: { componentId: b[0], pinName: b[1], x: 0, y: 0 },
      waypoints: [],
      color: '#0a0',
    } as never);
  wire(`${part}-sda`, [part, 'SDA'], [pico, 'GP4']);
  wire(`${part}-scl`, [part, 'SCL'], [pico, 'GP5']);
  wire(`${part}-x-sda`, [uno, '18'], [pico, 'GP4']);
  wire(`${part}-x-scl`, [uno, '19'], [pico, 'GP5']);
  const dispose = PartSimulationRegistry.get('bh1750')!.attachEvents!(
    { i2cAddress: address, illumination: 100 } as never,
    getBoardSimulator(uno) as never,
    () => null,
    part,
  );
  live.push(() => {
    dispose();
    const s = useSimulatorStore.getState();
    s.removeBoard(uno);
    s.removeBoard(pico);
  });
  const placements = () =>
    busRegistry
      .i2cPlacements(part)
      .map(
        (p) =>
          `${p.boardId === uno ? 'uno' : p.boardId === pico ? 'pico' : p.boardId}:${p.sdaPin}/${p.sclPin}:${p.clocked}`,
      )
      .sort();
  // The store recomputes the fabric's membership a microtask after a wire
  // changes (one recompute per drag, not per pixel), so the case waits for it
  // the way the app does.
  const unwire = async (id: string): Promise<void> => {
    useSimulatorStore.getState().removeWire(id);
    await new Promise<void>((r) => queueMicrotask(r));
  };
  return { uno, pico, part, placements, unwire };
}

describe('BH1750 on wired boards', () => {
  it('Uno and Pico firmware communicate and unplugging SCL removes the target', async () => {
    const b = bench();
    const uno = new UnoConsole(b.uno);
    const pico = new PicoConsole(b.pico);
    expect(uno.exchange(0x23, [0x10], 2)).toEqual({ status: 0, read: [0, 120] });
    dispatchSensorUpdate(b.part, { illumination: 1000 });
    expect(pico.exchange(0x23, [], 2)).toEqual({ status: 0, read: [4, 176] });
    expect(uno.exchange(0x5c, [0x10], 0).status).toBe(2);
    expect(uno.exchange(0x23, [0x21], 2)).toEqual({ status: 0, read: [9, 96] });
    dispatchSensorUpdate(b.part, { illumination: 10 });
    expect(pico.exchange(0x23, [], 2).read).toEqual([9, 96]);
    await b.unwire(`${b.part}-x-scl`);
    expect(uno.exchange(0x23, [0x10], 0).status).toBe(2);
    expect(pico.exchange(0x23, [0x10], 2)).toEqual({ status: 0, read: [0, 12] });
  });
  it('honors the alternative 0x5c strap on the registered part', () => {
    const b = bench('0x5c');
    const uno = new UnoConsole(b.uno);
    expect(uno.exchange(0x23, [0x10], 0).status).toBe(2);
    expect(uno.exchange(0x5c, [0x10], 2)).toEqual({ status: 0, read: [0, 120] });
  });
});
