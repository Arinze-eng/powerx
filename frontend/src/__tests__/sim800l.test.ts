import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RadioSession } from '../simulation/parts/RadioSession';
import { Sim800Modem, SIM800_NUMBER, SIM800_TX_CAPACITY } from '../simulation/parts/Sim800lPart';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { busRegistry } from '../simulation/buses';
import type {
  BoardPins,
  GuestClock,
  NetResolver,
  PinRef,
  ResolvedPin,
  UartControllerPort,
  UartConfig,
  UartRouting,
} from '../simulation/buses/types';

function protocol() {
  let out = '';
  const modem = new Sim800Modem((s) => {
    out += s;
  });
  return {
    modem,
    input: (s: string) => {
      for (const c of s) modem.receive(c.charCodeAt(0));
    },
    take: () => {
      const s = out;
      out = '';
      return s;
    },
  };
}

describe('SIM800L local AT model', () => {
  it('handles fragmented AT commands, CRLF, unsupported commands, and echo', () => {
    const p = protocol();
    p.input('A');
    expect(p.take()).toBe('');
    p.input('T\r\n');
    expect(p.take()).toBe('\r\nOK\r\n');
    p.input('AT+CPIN?\rAT+CREG?\rAT+CSQ\r');
    expect(p.take()).toBe(
      '\r\n+CPIN: READY\r\n\r\nOK\r\n\r\n+CREG: 0,1\r\n\r\nOK\r\n\r\n+CSQ: 20,0\r\n\r\nOK\r\n',
    );
    p.input('ATE1\rAT\rATE0\rAT+HTTPINIT\r');
    expect(p.take()).toContain('AT\r\n\r\nOK\r\n');
    expect(p.take()).toBe('');
  });
  it('sends a text SMS only to the local loopback, notifies, reads, marks read and deletes', () => {
    const p = protocol();
    p.input(`AT+CMGS="${SIM800_NUMBER}"\r`);
    expect(p.take()).toBe('\r\nERROR\r\n');
    p.input('AT+CMGF=1\rAT+CNMI=2,1,0,0,0\r');
    p.take();
    p.input('AT+CMGS="+15551234567"\r');
    expect(p.take()).toBe('\r\nERROR\r\n');
    p.input(`AT+CMGS="${SIM800_NUMBER}"\r\n`);
    expect(p.take()).toBe('\r\n> ');
    p.input('hello\x1a');
    expect(p.take()).toBe('\r\n+CMGS: 1\r\n\r\nOK\r\n\r\n+CMTI: "SM",1\r\n');
    p.input('AT+CMGR=1\r');
    expect(p.take()).toContain('"REC UNREAD","+15550000001",,"00/01/01,00:00:00+00"\r\nhello');
    p.input('AT+CMGR=1\r');
    expect(p.take()).toContain('"REC READ"');
    p.input('AT+CMGD=1\rAT+CMGR=1\r');
    expect(p.take()).toBe('\r\nOK\r\n\r\nERROR\r\n');
  });
  it('bounds the inbox, reuses deleted slots, and clears messages on reset', () => {
    const p = protocol();
    p.input('AT+CMGF=1\r');
    p.take();
    for (let i = 0; i < 8; i++) {
      p.input(`AT+CMGS="${SIM800_NUMBER}"\r`);
      expect(p.take()).toBe('\r\n> ');
      p.input(`m${i}\x1a`);
      expect(p.take()).toContain('+CMGS:');
    }
    p.input(`AT+CMGS="${SIM800_NUMBER}"\r`);
    p.take();
    p.input('full\x1a');
    expect(p.take()).toBe('\r\nERROR\r\n');
    p.input('AT+CMGD=2\r');
    p.take();
    p.input(`AT+CMGS="${SIM800_NUMBER}"\r`);
    p.take();
    p.input('replacement\x1a');
    p.take();
    p.input('AT+CMGR=2\r');
    expect(p.take()).toContain('replacement');
    p.modem.reset();
    p.input('AT+CMGF=1\rAT+CMGR=2\r');
    expect(p.take()).toBe('\r\nOK\r\n\r\nERROR\r\n');
  });
  it('limits input, cancels drafts and discards local storage on reset', () => {
    const p = protocol();
    p.input('AT+CMGF=1\r');
    p.take();
    p.input(`AT+CMGS="${SIM800_NUMBER}"\r`);
    p.take();
    p.input('a'.repeat(161) + '\x1a');
    expect(p.take()).toBe('\r\nERROR\r\n');
    p.input(`AT+CMGS="${SIM800_NUMBER}"\r`);
    p.take();
    p.input('no\x1b');
    expect(p.take()).toBe('\r\nERROR\r\n');
    p.input('A'.repeat(201) + '\r');
    expect(p.take()).toBe('\r\nERROR\r\n');
    p.modem.reset();
    p.input('AT+CMGF?\r');
    expect(p.take()).toContain('+CMGF: 0');
  });
});

class Pins implements BoardPins {
  onPinChange() {
    return () => {};
  }
  peekPinState() {
    return undefined;
  }
  driveInput() {}
}
class Clock implements GuestClock {
  cycles = 0;
  now() {
    return this.cycles;
  }
  clockHz() {
    return 16000000;
  }
  scheduleEdge() {}
  at() {
    return () => {};
  }
}
class Port implements UartControllerPort {
  readonly bus = 'uart' as const;
  readonly name = 'USART0';
  readonly unit = 0;
  handler: ((b: number) => void) | null = null;
  rx: number[] = [];
  setTxHandler(h: ((b: number) => void) | null) {
    this.handler = h;
  }
  receive(b: number) {
    this.rx.push(b);
  }
  config(): UartConfig {
    return { baud: 9600, frame: '8N1' };
  }
  routing(): UartRouting {
    return { tx: 1, rx: 0 };
  }
  send(s: string) {
    for (const c of s) this.handler?.(c.charCodeAt(0));
  }
  take() {
    const s = String.fromCharCode(...this.rx);
    this.rx = [];
    return s;
  }
}
class Circuit implements NetResolver {
  nets = new Map<string, ResolvedPin>();
  resolve(ref: PinRef): ResolvedPin {
    return ref.kind === 'board'
      ? { kind: 'board', boardId: ref.boardId, pin: ref.pin }
      : (this.nets.get(`${ref.componentId}:${ref.pinName}`) ?? { kind: 'floating' });
  }
  boardKind() {
    return 'arduino-uno';
  }
  boards() {
    return ['board'];
  }
  wire(pin: string, target: number | null) {
    if (target === null) this.nets.delete(`modem:${pin}`);
    else this.nets.set(`modem:${pin}`, { kind: 'board', boardId: 'board', pin: target });
  }
}
let clean: (() => void) | undefined;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  clean?.();
  clean = undefined;
  busRegistry.clear();
  vi.useRealTimers();
});
function rig(rx: number | null = 1, tx: number | null = 0) {
  const circuit = new Circuit();
  circuit.wire('RX', rx);
  circuit.wire('TX', tx);
  const clock = new Clock();
  const port = new Port();
  busRegistry.setResolver(circuit);
  busRegistry.bindEngine('board', { pins: new Pins(), spi: [], uart: [port], clock });
  const state = { running: true };
  const sim = {
    isRunning: () => state.running,
    getCurrentCycles: () => clock.cycles,
    getClockHz: () => 16000000,
  };
  clean = PartSimulationRegistry.get('sim800l')!.attachEvents!(
    {} as HTMLElement,
    sim as never,
    () => null,
    'modem',
  );
  const step = (ms: number) => {
    for (let t = 0; t < ms; t += 20) {
      clock.cycles += 320000;
      vi.advanceTimersByTime(20);
    }
  };
  return { port, circuit, clock, state, step };
}
describe('SIM800L UART fabric', () => {
  it('requires both crossed wires, follows the guest clock and disconnects on cleanup', () => {
    const r = rig();
    expect(busRegistry.uartPlacement('modem')).toEqual({
      rx: { boardId: 'board', pin: 1, controller: 'USART0' },
      tx: { boardId: 'board', pin: 0, controller: 'USART0' },
    });
    r.port.send('AT\r');
    vi.advanceTimersByTime(100);
    expect(r.port.take()).toBe('\r');
    r.step(100);
    expect(r.port.take()).toBe('\nOK\r\n');
    r.circuit.wire('RX', null);
    busRegistry.netlistChanged();
    r.port.send('AT\r');
    r.step(100);
    expect(r.port.take()).toBe('');
    r.circuit.wire('RX', 1);
    r.circuit.wire('TX', null);
    busRegistry.netlistChanged();
    r.port.send('AT\r');
    r.step(100);
    expect(r.port.take()).toBe('');
    clean!();
    clean = undefined;
    r.circuit.wire('TX', 0);
    busRegistry.netlistChanged();
    r.port.send('AT\r');
    r.step(100);
    expect(r.port.take()).toBe('');
  });
  it('bounds sustained output, drops complete chunks until drained, and recovers', () => {
    const r = rig();
    const response = '\r\nOK\r\n';
    const accepted = Math.floor(SIM800_TX_CAPACITY / response.length);
    // Sustained host input while guest time is paused must not grow the queue.
    for (let i = 0; i < 50000; i++) r.port.send('AT\r');
    r.step(100);
    const first = r.port.take();
    // Even after space is freed, the overrun remains latched until empty.
    for (let i = 0; i < 1000; i++) r.port.send('AT\r');
    r.step(6000);
    expect(first + r.port.take()).toBe(response.repeat(accepted));
    r.port.send('AT\r');
    r.step(100);
    expect(r.port.take()).toBe(response);
    // A second overload followed by stop also clears the latched overrun.
    for (let i = 0; i < 1000; i++) r.port.send('AT\r');
    r.state.running = false;
    r.step(20);
    r.state.running = true;
    r.port.send('AT\r');
    r.step(100);
    expect(r.port.take()).toBe(response);
  });
  it('routes both ways and resets state when stopped', () => {
    const r = rig();
    r.port.send('AT+CMGF=1\r');
    r.step(100);
    expect(r.port.take()).toBe('\r\nOK\r\n');
    r.port.send(`AT+CMGS="${SIM800_NUMBER}"\r`);
    r.step(100);
    expect(r.port.take()).toBe('\r\n> ');
    r.port.send('test\x1a');
    r.step(100);
    expect(r.port.take()).toContain('+CMGS: 1');
    r.state.running = false;
    r.step(20);
    r.port.send('AT\r');
    r.step(100);
    expect(r.port.take()).toBe('');
    r.state.running = true;
    r.port.send('AT+CMGF?\r');
    r.step(100);
    expect(r.port.take()).toContain('+CMGF: 0');
  });
});

describe('two SIM800Ls over the UART fabric', () => {
  it('routes peer messages in both directions, handles collisions, reset and receiver capacity', () => {
    const ports = [new Port(), new Port(), new Port()];
    const clocks = [new Clock(), new Clock(), new Clock()];
    const states = [{ running: true }, { running: true }, { running: true }];
    const elements = [
      { phoneNumber: '+15550000001' },
      { phoneNumber: '+15550000002' },
      { phoneNumber: '+15550000003' },
    ];
    const resolver: NetResolver = {
      resolve(ref: PinRef): ResolvedPin {
        if (ref.kind === 'board') return { kind: 'board', boardId: ref.boardId, pin: ref.pin };
        const n = Number(ref.componentId.slice(1));
        if (n < 0 || n > 2) return { kind: 'floating' };
        return { kind: 'board', boardId: `b${n}`, pin: ref.pinName === 'RX' ? 1 : 0 };
      },
      boardKind: () => 'arduino-uno',
      boards: () => ['b0', 'b1', 'b2'],
    };
    busRegistry.setResolver(resolver);
    const session = new RadioSession();
    const off = ports.map((port, i) => {
      busRegistry.bindEngine(`b${i}`, {
        pins: new Pins(),
        spi: [],
        uart: [port],
        clock: clocks[i],
      });
      return PartSimulationRegistry.get('sim800l')!.attachEvents!(
        elements[i] as unknown as HTMLElement,
        {
          isRunning: () => states[i].running,
          getCurrentCycles: () => clocks[i].cycles,
          getClockHz: () => 16000000,
        } as never,
        () => null,
        `m${i}`,
        undefined,
        { session, boardId: `b${i}` },
      );
    });
    clean = () => off.forEach((f) => f());
    function step(ms = 160) {
      for (let t = 0; t < ms; t += 20) {
        clocks.forEach((c) => {
          c.cycles += 320000;
        });
        vi.advanceTimersByTime(20);
      }
    }
    function cmd(i: number, s: string) {
      ports[i].send(s);
      step();
      return ports[i].take();
    }
    for (let i = 0; i < 3; i++) expect(cmd(i, 'AT+CMGF=1\r')).toContain('OK');
    expect(cmd(1, 'AT+CNMI=2,1,0,0,0\r')).toContain('OK');
    expect(cmd(0, 'AT+CMGS="+15550000002"\r')).toBe('\r\n> ');
    expect(cmd(0, 'from A\x1a')).toContain('+CMGS: 1');
    expect(ports[1].take()).toBe('\r\n+CMTI: "SM",1\r\n');
    expect(cmd(1, 'AT+CMGR=1\r')).toContain(
      '"REC UNREAD","+15550000001",,"00/01/01,00:00:00+00"\r\nfrom A',
    );
    expect(cmd(0, 'AT+CMGR=1\r')).toContain('ERROR');
    expect(cmd(1, 'AT+CMGS="+15550000001"\r')).toBe('\r\n> ');
    expect(cmd(1, 'reply\x1a')).toContain('+CMGS: 1');
    expect(cmd(0, 'AT+CMGR=1\r')).toContain(
      '"REC UNREAD","+15550000002",,"00/01/01,00:00:00+00"\r\nreply',
    );
    for (let i = 0; i < 7; i++) {
      expect(cmd(0, 'AT+CMGS="+15550000002"\r')).toBe('\r\n> ');
      expect(cmd(0, `m${i}\x1a`)).toContain('+CMGS:');
      ports[1].take();
    }
    expect(cmd(0, 'AT+CMGS="+15550000002"\r')).toBe('\r\n> ');
    expect(cmd(0, 'full\x1a')).toBe('\r\nERROR\r\n');
    expect(cmd(1, 'AT+CMGD=2\r')).toContain('OK');
    expect(cmd(0, 'AT+CMGS="+15550000002"\r')).toBe('\r\n> ');
    expect(cmd(0, 'reused\x1a')).toContain('+CMGS:');
    expect(ports[1].take()).toContain('"SM",2');
    elements[2].phoneNumber = elements[1].phoneNumber;
    expect(cmd(0, 'AT+CMGS="+15550000002"\r')).toContain('ERROR');
    elements[2].phoneNumber = elements[0].phoneNumber;
    expect(cmd(0, 'AT+CMGS="+15550000002"\r')).toContain('ERROR');
    // Duplicate defaults retain the original local-only loopback.
    expect(cmd(0, 'AT+CMGS="+15550000001"\r')).toBe('\r\n> ');
    expect(cmd(0, 'self\x1a')).toContain('+CMGS:');
    expect(cmd(0, 'AT+CMGR=2\r')).toContain('self');
    expect(cmd(2, 'AT+CMGR=1\r')).toContain('ERROR');
    elements[2].phoneNumber = 'invalid';
    expect(cmd(2, 'AT+CMGS="+15550000001"\r')).toContain('ERROR');
    elements[2].phoneNumber = '+15550000003';
    expect(cmd(0, 'AT+CMGS="+15550000002"\r')).toBe('\r\n> ');
    states[1].running = false;
    expect(cmd(0, 'offline\x1a')).toContain('ERROR');
    states[1].running = true;
    expect(cmd(1, 'AT+CMGF=1\r')).toContain('OK');
    expect(cmd(1, 'AT+CMGR=1\r')).toContain('ERROR');
    off[1]();
    expect(cmd(0, 'AT+CMGS="+15550000002"\r')).toContain('ERROR');
  });
});
