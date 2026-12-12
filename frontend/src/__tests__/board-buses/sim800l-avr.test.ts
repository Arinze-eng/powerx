/** Real compiled Mega sketch driving UART1; UART0 controls the fixture. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
vi.stubGlobal('window', {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
vi.stubGlobal('requestAnimationFrame', () => 1);
vi.stubGlobal('cancelAnimationFrame', () => {});
import { useSimulatorStore, getBoardSimulator } from '../../store/useSimulatorStore';
import type { AVRSimulator } from '../../simulation/AVRSimulator';
import { PartSimulationRegistry } from '../../simulation/parts/PartSimulationRegistry';
import { busRegistry } from '../../simulation/buses';
import '../../simulation/parts/Sim800lPart';

const hex = readFileSync(
  fileURLToPath(
    new URL('./fixtures/conf-uart-console/mega/conf-uart-console.ino.hex', import.meta.url),
  ),
  'utf8',
);
const id = 'mega-sim800-test';
let cleanup: (() => void) | undefined;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  useSimulatorStore.getState().removeBoard(id);
  busRegistry.resetDiagnostics();
  useSimulatorStore.setState({ components: [], wires: [] } as never);
  vi.useRealTimers();
});

describe('SIM800L with real AVR firmware', () => {
  it('lets a Mega sketch send AT on Serial1 and read the UART response', () => {
    const st = useSimulatorStore.getState();
    st.addBoard('arduino-mega', 0, 0, id);
    st.compileBoardProgram(id, hex);
    st.startBoard(id);
    const sim = getBoardSimulator(id) as unknown as AVRSimulator;
    for (const [pinName, pin] of [
      ['RX', '18'],
      ['TX', '19'],
    ])
      st.addWire({
        id: pinName,
        start: { componentId: 'sim800', pinName, x: 0, y: 0 },
        end: { componentId: id, pinName: pin, x: 0, y: 0 },
        waypoints: [],
        color: '#aaa',
      } as never);
    cleanup = PartSimulationRegistry.get('sim800l')!.attachEvents!(
      {} as HTMLElement,
      sim as never,
      () => null,
      'sim800',
    );
    const data = (sim as unknown as { cpu: { data: Uint8Array } }).cpu.data;
    let next = sim.getCurrentCycles() + 320000;
    function run(done: () => boolean, limit = 5000000) {
      for (let i = 0; i < limit; i++) {
        sim.step();
        if (sim.getCurrentCycles() >= next) {
          vi.advanceTimersByTime(20);
          next += 320000;
        }
        if ((i & 255) === 0 && done()) return;
      }
      throw new Error('firmware timeout');
    }
    let at = -1;
    run(() => {
      for (let i = 0x100; i < data.length - 8; i++)
        if (
          data[i] === 86 &&
          data[i + 1] === 88 &&
          data[i + 2] === 65 &&
          data[i + 3] === 78 &&
          data[i + 5] === 1
        ) {
          at = i;
          return true;
        }
      return false;
    });
    function command(s: string): string {
      const before = data[at + 4];
      sim.serialWrite(`\x1b${s}\n`);
      run(() => data[at + 4] !== before);
      return String.fromCharCode(...data.slice(at + 7, at + 7 + data[at + 6]));
    }
    expect(command('b 1 9600')).toBe('OK');
    expect(command('t 1 41 54 0d')).toBe('OK');
    // Wait for the response to be paced into the hardware RX queue.
    const end = sim.getCurrentCycles() + 1600000;
    run(() => sim.getCurrentCycles() >= end);
    expect(command('r 1 6')).toBe('0d 0a 4f 4b 0d 0a');
    expect(command('t 1 41 54 2b 43 50 49 4e 3f 0d')).toBe('OK');
    const end2 = sim.getCurrentCycles() + 1600000;
    run(() => sim.getCurrentCycles() >= end2);
    const reply = command('r 1 22')
      .split(' ')
      .map((x) => String.fromCharCode(parseInt(x, 16)))
      .join('');
    expect(reply).toContain('+CPIN: READY');
    expect(reply).toContain('OK');
    const send = (text: string) =>
      command(
        `t 1 ${Array.from(text, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ')}`,
      );
    const wait = () => {
      const until = sim.getCurrentCycles() + 1600000;
      run(() => sim.getCurrentCycles() >= until);
    };
    const read = (n: number) =>
      command(`r 1 ${n}`)
        .split(' ')
        .filter(Boolean)
        .map((x) => String.fromCharCode(parseInt(x, 16)))
        .join('');
    expect(send('AT+CMGF=1\r')).toBe('OK');
    wait();
    expect(read(6)).toBe('\r\nOK\r\n');
    expect(send('AT+CMGS="+15550000001"\r')).toBe('OK');
    wait();
    expect(read(4)).toBe('\r\n> ');
    expect(send('hello\x1a')).toBe('OK');
    wait();
    expect(read(18)).toBe('\r\n+CMGS: 1\r\n\r\nOK\r\n');
  }, 120000);
});
