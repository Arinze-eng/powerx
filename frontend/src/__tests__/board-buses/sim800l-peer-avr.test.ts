/** Two compiled Mega sketches exchange SMS via their real Serial1 UARTs. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
vi.stubGlobal('window', {
  setTimeout: (f: () => void, ms: number) => setTimeout(f, ms),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
vi.stubGlobal('requestAnimationFrame', () => 1);
vi.stubGlobal('cancelAnimationFrame', () => {});
import { RadioSession } from '../../simulation/parts/RadioSession';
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
const ids = ['peer-mega-a', 'peer-mega-b'];
let off: Array<() => void> = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  off.forEach((f) => f());
  off = [];
  ids.forEach((id) => useSimulatorStore.getState().removeBoard(id));
  busRegistry.resetDiagnostics();
  useSimulatorStore.setState({ components: [], wires: [] } as never);
  vi.useRealTimers();
});
describe('SIM800L peer SMS with real AVR firmware', () => {
  it('sends over one Mega Serial1 and reads the originating number and body on another', () => {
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
          start: { componentId: `peer-modem-${i}`, pinName, x: 0, y: 0 },
          end: { componentId: id, pinName: pin, x: 0, y: 0 },
          waypoints: [],
          color: '#aaa',
        } as never);
      off.push(
        PartSimulationRegistry.get('sim800l')!.attachEvents!(
          { phoneNumber: `+1555000000${i + 1}` } as unknown as HTMLElement,
          sim as never,
          () => null,
          `peer-modem-${i}`,
          undefined,
          { session, boardId: id },
        ),
      );
      return sim;
    });
    const data = sims.map((s) => (s as unknown as { cpu: { data: Uint8Array } }).cpu.data);
    let next = 320000;
    function run(done: () => boolean, limit = 8000000) {
      for (let i = 0; i < limit; i++) {
        sims.forEach((s) => s.step());
        if (Math.min(...sims.map((s) => s.getCurrentCycles())) >= next) {
          vi.advanceTimersByTime(20);
          next += 320000;
        }
        if ((i & 255) === 0 && done()) return;
      }
      throw new Error('firmware timeout');
    }
    const at = [-1, -1];
    run(() =>
      data.every((d, n) => {
        for (let i = 0x100; i < d.length - 8; i++)
          if (
            d[i] === 86 &&
            d[i + 1] === 88 &&
            d[i + 2] === 65 &&
            d[i + 3] === 78 &&
            d[i + 5] === 1
          ) {
            at[n] = i;
            return true;
          }
        return false;
      }),
    );
    function command(n: number, s: string) {
      const before = data[n][at[n] + 4];
      sims[n].serialWrite(`\x1b${s}\n`);
      run(() => data[n][at[n] + 4] !== before);
      return String.fromCharCode(...data[n].slice(at[n] + 7, at[n] + 7 + data[n][at[n] + 6]));
    }
    const send = (n: number, text: string) =>
      command(
        n,
        `t 1 ${Array.from(text, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ')}`,
      );
    const wait = () => {
      const until = sims[0].getCurrentCycles() + 3200000;
      run(() => sims[0].getCurrentCycles() >= until);
    };
    const read = (n: number, count: number) =>
      command(n, `r 1 ${count}`)
        .split(' ')
        .filter(Boolean)
        .map((x) => String.fromCharCode(parseInt(x, 16)))
        .join('');
    for (const n of [0, 1]) {
      expect(command(n, 'b 1 9600')).toBe('OK');
      expect(send(n, 'AT+CMGF=1\r')).toBe('OK');
      wait();
      expect(read(n, 6)).toBe('\r\nOK\r\n');
    }
    expect(send(1, 'AT+CNMI=2,1,0,0,0\r')).toBe('OK');
    wait();
    expect(read(1, 6)).toBe('\r\nOK\r\n');
    expect(send(0, 'AT+CMGS="+15550000002"\r')).toBe('OK');
    wait();
    expect(read(0, 4)).toBe('\r\n> ');
    expect(send(0, 'p\x1a')).toBe('OK');
    wait();
    expect(read(0, 18)).toBe('\r\n+CMGS: 1\r\n\r\nOK\r\n');
    expect(read(1, 17)).toBe('\r\n+CMTI: "SM",1\r\n');
    expect(send(1, 'AT+CMGR=1\r')).toBe('OK');
    wait();
    const prefix = '\r\n+CMGR: "REC UNREAD","+15550000001",,"00/01/01,00:00:00+00"\r\np';
    expect(read(1, prefix.length)).toBe(prefix);
  }, 120000);
});
