/** Two real compiled Mega guests, each on its own crossed UART1 wires. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
vi.stubGlobal('window', {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
vi.stubGlobal('requestAnimationFrame', () => 1);
vi.stubGlobal('cancelAnimationFrame', () => {});
import { RadioSession } from '../../simulation/parts/RadioSession';
import { useSimulatorStore, getBoardSimulator } from '../../store/useSimulatorStore';
import type { AVRSimulator } from '../../simulation/AVRSimulator';
import { PartSimulationRegistry } from '../../simulation/parts/PartSimulationRegistry';
import { busRegistry } from '../../simulation/buses';
import '../../simulation/parts/BleUartPart';

const hex = readFileSync(
  fileURLToPath(
    new URL('./fixtures/conf-uart-console/mega/conf-uart-console.ino.hex', import.meta.url),
  ),
  'utf8',
);
const ids = ['ble-mega-a', 'ble-mega-b'];
let cleanup: Array<() => void> = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  ids.forEach((id) => useSimulatorStore.getState().removeBoard(id));
  busRegistry.resetDiagnostics();
  useSimulatorStore.setState({ components: [], wires: [] } as never);
  vi.useRealTimers();
});
describe('virtual BLE UART on real AVR firmware', () => {
  it('exchanges packets in both directions between two firmware-controlled modules', () => {
    const st = useSimulatorStore.getState();
    const session = new RadioSession();
    const sims = ids.map((id, i) => {
      st.addBoard('arduino-mega', 0, 0, id);
      st.compileBoardProgram(id, hex);
      st.startBoard(id);
      const sim = getBoardSimulator(id) as unknown as AVRSimulator;
      for (const [pinName, pin] of [
        ['RX', '18'],
        ['TX', '19'],
      ])
        st.addWire({
          id: `${id}-${pinName}`,
          start: { componentId: `ble-${i}`, pinName, x: 0, y: 0 },
          end: { componentId: id, pinName: pin, x: 0, y: 0 },
          waypoints: [],
          color: '#aaa',
        } as never);
      cleanup.push(
        PartSimulationRegistry.get('ble-uart-virtual')!.attachEvents!(
          {} as HTMLElement,
          sim as never,
          () => null,
          `ble-${i}`,
          undefined,
          { session, boardId: id },
        ),
      );
      return sim;
    });
    const data = sims.map((sim) => (sim as unknown as { cpu: { data: Uint8Array } }).cpu.data);
    const at = [-1, -1];
    let next = 320000;
    function run(done: () => boolean, limit = 6000000) {
      for (let i = 0; i < limit; i++) {
        sims[0].step();
        sims[1].step();
        if (Math.min(...sims.map((s) => s.getCurrentCycles())) >= next) {
          vi.advanceTimersByTime(20);
          next = Math.min(...sims.map((s) => s.getCurrentCycles())) + 320000;
        }
        if ((i & 255) === 0 && done()) return;
      }
      throw new Error('firmware timeout');
    }
    run(() => {
      for (let k = 0; k < 2; k++)
        if (at[k] < 0)
          for (let i = 0x100; i < data[k].length - 8; i++) {
            if (
              data[k][i] === 86 &&
              data[k][i + 1] === 88 &&
              data[k][i + 2] === 65 &&
              data[k][i + 3] === 78 &&
              data[k][i + 5] === 1
            ) {
              at[k] = i;
              break;
            }
          }
      return at.every((n) => n >= 0);
    });
    function command(k: number, s: string) {
      const before = data[k][at[k] + 4];
      sims[k].serialWrite(`\x1b${s}\n`);
      run(() => data[k][at[k] + 4] !== before);
      return String.fromCharCode(...data[k].slice(at[k] + 7, at[k] + 7 + data[k][at[k] + 6]));
    }
    const send = (k: number, text: string) =>
      expect(
        command(
          k,
          `t 1 ${Array.from(text, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ')}`,
        ),
      ).toBe('OK');
    const read = (k: number, n: number) =>
      command(k, `r 1 ${n}`)
        .split(' ')
        .filter(Boolean)
        .map((x) => String.fromCharCode(parseInt(x, 16)))
        .join('');
    const wait = () => {
      const end = sims[0].getCurrentCycles() + 1600000;
      run(() => sims[0].getCurrentCycles() >= end);
    };
    expect(command(0, 'b 1 9600')).toBe('OK');
    expect(command(1, 'b 1 9600')).toBe('OK');
    send(0, 'AT+NAME=A\r');
    send(1, 'AT+NAME=B\r');
    wait();
    expect(read(0, 6)).toBe('\r\nOK\r\n');
    expect(read(1, 6)).toBe('\r\nOK\r\n');
    send(1, 'AT+ADV=1\r');
    wait();
    expect(read(1, 6)).toBe('\r\nOK\r\n');
    send(0, 'AT+CONNECT=B\r');
    wait();
    expect(read(0, 20)).toContain('+CONNECTED:B');
    expect(read(1, 16)).toContain('+CONNECTED:A');
    send(0, 'AT+SEND=4869\r');
    wait();
    expect(read(0, 6)).toBe('\r\nOK\r\n');
    expect(read(1, 16)).toContain('+DATA:4869');
    send(1, 'AT+SEND=00FF\r');
    wait();
    expect(read(1, 6)).toBe('\r\nOK\r\n');
    expect(read(0, 16)).toContain('+DATA:00FF');
    // Removing the receiving module's TX wire prevents delivery to firmware.
    st.removeWire('ble-mega-b-TX');
    busRegistry.netlistChanged();
    send(0, 'AT+SEND=41\r');
    wait();
    expect(read(0, 6)).toBe('\r\nOK\r\n');
    expect(read(1, 1)).toBe('');
  }, 120000);
});
