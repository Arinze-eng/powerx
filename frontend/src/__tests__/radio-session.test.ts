// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpiDevice, UartEndpoint } from '../simulation/buses/types';
import { RadioSession } from '../simulation/parts/RadioSession';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { useProjectStore } from '../store/useProjectStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { setToken } from '../lib/authApi';
import '../simulation/parts/Sx1276Part';
import '../simulation/parts/BleUartPart';
import '../simulation/parts/Sim800lPart';

const bus = vi.hoisted(() => ({ uart: new Map(), spi: new Map(), fail: false, failTx: false }));
vi.mock('../simulation/buses', async (original) => ({
  ...(await original<typeof import('../simulation/buses')>()),
  attachSpiDevice: (desc: { owner: string }, device: SpiDevice) => {
    if (bus.fail) throw new Error('attach failed');
    bus.spi.set(desc.owner, device);
    return { dispose: () => bus.spi.delete(desc.owner) };
  },
  attachUartEndpoint: (desc: { owner: string }, endpoint: UartEndpoint) => {
    if (bus.fail) throw new Error('attach failed');
    const entry = { endpoint, output: '' };
    bus.uart.set(desc.owner, entry);
    return {
      transmit: (byte: number) => {
        if (bus.failTx) throw new Error('transmit failed');
        entry.output += String.fromCharCode(byte);
      },
      dispose: () => bus.uart.delete(desc.owner),
    };
  },
}));

let sessions: RadioSession[];
let clock: number;
function session() {
  const s = new RadioSession();
  sessions.push(s);
  return s;
}
function attach(type: string, id: string, s: RadioSession, number?: string) {
  return PartSimulationRegistry.get(type)!.attachEvents!(
    { phoneNumber: number } as unknown as HTMLElement,
    {
      isRunning: () => true,
      getCurrentCycles: () => clock * 16000,
      getClockHz: () => 16000000,
    } as never,
    () => null,
    id,
    undefined,
    { session: s, boardId: id },
  );
}
function send(id: string, text: string) {
  const endpoint = bus.uart.get(id).endpoint as UartEndpoint;
  for (const c of text) endpoint.receive(c.charCodeAt(0));
}
function tick() {
  for (let i = 0; i < 20; i++) {
    clock += 20;
    vi.advanceTimersByTime(20);
  }
}
function out(id: string) {
  const e = bus.uart.get(id);
  const s = e.output as string;
  e.output = '';
  return s;
}
function wr(id: string, addr: number, ...bytes: number[]) {
  const d = bus.spi.get(id) as SpiDevice;
  d.select!();
  d.transfer(addr | 128, 8);
  bytes.forEach((b) => d.transfer(b, 8));
  d.deselect!();
}
function rd(id: string, addr: number) {
  const d = bus.spi.get(id) as SpiDevice;
  d.select!();
  d.transfer(addr, 8);
  const n = d.transfer(0, 8);
  d.deselect!();
  if (n === null) throw new Error('radio did not drive MISO');
  return n;
}
function loraSend(id: string, byte: number) {
  wr(id, 0x0d, 0x80);
  wr(id, 0, byte);
  wr(id, 0x22, 1);
  wr(id, 1, 0x83);
}

beforeEach(() => {
  sessions = [];
  clock = 0;
  bus.uart.clear();
  bus.spi.clear();
  bus.fail = false;
  bus.failTx = false;
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('external network');
    }),
  );
  vi.stubGlobal(
    'WebSocket',
    vi.fn(() => {
      throw new Error('external network');
    }),
  );
});
afterEach(() => {
  sessions.forEach((s) => s.dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('radio ownership by editor session', () => {
  it('isolates LoRa and exchanges both ways, clearing stopped and disposed boards', () => {
    const a = session(),
      b = session();
    attach('sx1276', 'a', a);
    attach('sx1276', 'b', a);
    attach('sx1276', 'other-user', b);
    wr('b', 1, 0x85);
    wr('other-user', 1, 0x85);
    loraSend('a', 42);
    expect(rd('b', 0x12) & 0x40).toBeTruthy();
    expect(rd('other-user', 0x12) & 0x40).toBe(0);
    wr('a', 1, 0x85);
    loraSend('b', 99);
    expect(rd('a', 0x12) & 0x40).toBeTruthy();
    a.resetBoard('a');
    expect(rd('a', 0x12)).toBe(0);
    a.dispose();
    expect(bus.spi.has('a')).toBe(false);
    expect(bus.spi.has('b')).toBe(false);
    expect(bus.spi.has('other-user')).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(WebSocket).not.toHaveBeenCalled();
  });
  it('isolates BLE scans and connects, exchanges both ways, resets and revokes queues', () => {
    const a = session(),
      b = session();
    attach('ble-uart-virtual', 'a', a);
    attach('ble-uart-virtual', 'b', a);
    attach('ble-uart-virtual', 'other', b);
    send('b', 'AT+NAME=PEER\rAT+ADV=1\r');
    send('other', 'AT+NAME=PRIVATE\rAT+ADV=1\r');
    tick();
    out('b');
    out('other');
    send('a', 'AT+SCAN\rAT+CONNECT=PRIVATE\rAT+CONNECT=PEER\r');
    tick();
    const scan = out('a');
    expect(scan).toContain('+DEVICE:PEER');
    expect(scan).not.toContain('+DEVICE:PRIVATE');
    expect(scan).toContain('ERROR');
    expect(scan).toContain('+CONNECTED:PEER');
    out('b');
    send('a', 'AT+SEND=4142\r');
    send('b', 'AT+SEND=4344\r');
    tick();
    expect(out('a')).toContain('+DATA:4344');
    expect(out('b')).toContain('+DATA:4142');
    send('a', 'AT+SEND=4142\r');
    a.resetBoard('b');
    tick();
    expect(out('b')).not.toContain('4142');
    a.dispose();
    expect(bus.uart.has('a')).toBe(false);
    expect(bus.uart.has('b')).toBe(false);
    expect(bus.uart.has('other')).toBe(true);
  });
  it('isolates SMS addresses, exchanges both ways, and deletes stopped-board messages', () => {
    const a = session(),
      b = session();
    attach('sim800l', 'a', a, '+15550000001');
    attach('sim800l', 'b', a, '+15550000002');
    attach('sim800l', 'other', b, '+15550000003');
    for (const id of ['a', 'b', 'other']) send(id, 'AT+CMGF=1\r');
    tick();
    for (const id of ['a', 'b', 'other']) out(id);
    send('a', 'AT+CMGS="+15550000003"\r');
    tick();
    expect(out('a')).toContain('ERROR');
    send('a', 'AT+CMGS="+15550000002"\rhello\x1a');
    send('b', 'AT+CMGS="+15550000001"\rreply\x1a');
    tick();
    expect(out('a')).toContain('+CMGS:');
    expect(out('b')).toContain('+CMGS:');
    send('a', 'AT+CMGR=1\r');
    send('b', 'AT+CMGR=1\r');
    tick();
    expect(out('a')).toContain('reply');
    expect(out('b')).toContain('hello');
    send('a', 'AT+CMGS="+15550000002"\rsecret\x1a');
    a.resetBoard('b');
    send('b', 'AT+CMGF=1\rAT+CMGR=1\r');
    tick();
    expect(out('b')).not.toContain('secret');
    a.dispose();
    expect(bus.uart.has('a')).toBe(false);
    expect(bus.uart.has('other')).toBe(true);
  });
  it('rolls back failed attachments rather than leaving phantom peers', () => {
    const s = session();
    bus.fail = true;
    expect(() => attach('ble-uart-virtual', 'failed', s)).toThrow('attach failed');
    expect(() => attach('sim800l', 'failed', s, '+15550000002')).toThrow('attach failed');
    expect(() => attach('sx1276', 'failed', s)).toThrow('attach failed');
    bus.fail = false;
    attach('ble-uart-virtual', 'ok', s);
    send('ok', 'AT+ADV=1\r');
    tick();
    expect(out('ok')).toContain('OK');
    attach('sim800l', 'sms', s, '+15550000001');
    send('sms', 'AT+CMGF=1\rAT+CMGS="+15550000002"\r');
    tick();
    expect(out('sms')).toContain('ERROR');
  });
  it('disposes adapters after asynchronous failures and ignores stale callbacks', () => {
    const s = session();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    attach('ble-uart-virtual', 'ble', s);
    attach('sim800l', 'sms', s, '+15550000001');
    const oldBle = bus.uart.get('ble').endpoint as UartEndpoint;
    const oldSms = bus.uart.get('sms').endpoint as UartEndpoint;
    send('ble', 'AT\r');
    send('sms', 'AT\r');
    bus.failTx = true;
    tick();
    expect(bus.uart.has('ble')).toBe(false);
    expect(bus.uart.has('sms')).toBe(false);
    bus.failTx = false;
    attach('ble-uart-virtual', 'new-ble', s);
    send('new-ble', 'AT+NAME=NEW\rAT+ADV=1\r');
    for (const c of 'AT+CONNECT=NEW\r') oldBle.receive(c.charCodeAt(0));
    for (const c of 'AT+CMGF=1\rAT+CMGS="+15550000001"\rsecret\x1a')
      oldSms.receive(c.charCodeAt(0));
    tick();
    expect(out('new-ble')).not.toContain('CONNECTED');
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });
  it('bounds the BLE response queue and discards queued output on stop', () => {
    const s = session();
    attach('ble-uart-virtual', 'a', s);
    send('a', 'AT\r'.repeat(800));
    for (let i = 0; i < 15; i++) tick();
    expect(out('a').match(/OK/g)?.length).toBe(Math.floor(4096 / 6));
    send('a', 'AT\r');
    s.resetBoard('a');
    tick();
    expect(out('a')).toBe('');
  });
  it('resets radio state synchronously when a board errors or disconnects', () => {
    const store = useSimulatorStore;
    const oldBoards = store.getState().boards;
    const s = useProjectStore.getState().radioSession;
    attach('sx1276', 'dead', s);
    attach('sx1276', 'live', s);
    store.setState({
      boards: [
        { id: 'dead', running: true },
        { id: 'live', running: true },
      ],
    } as never);
    wr('dead', 1, 0x85);
    loraSend('live', 123);
    expect(rd('dead', 0x12) & 0x40).toBeTruthy();
    store.setState({
      boards: [
        { id: 'dead', running: false },
        { id: 'live', running: true },
      ],
    } as never);
    expect(rd('dead', 0x12)).toBe(0);
    s.dispose();
    useProjectStore.getState().resetRadioSession();
    store.setState({ boards: oldBoards });
  });
  it('revokes synchronously on workspace replacement and account change', () => {
    let s = useProjectStore.getState().radioSession;
    attach('ble-uart-virtual', 'old', s);
    send('old', 'AT\r');
    useSimulatorStore.getState().setComponents([]);
    expect(bus.uart.has('old')).toBe(false);
    expect(useProjectStore.getState().radioSession).not.toBe(s);
    s = useProjectStore.getState().radioSession;
    attach('sim800l', 'old-user', s);
    setToken('radio-test-token');
    expect(bus.uart.has('old-user')).toBe(false);
    expect(useProjectStore.getState().radioSession).not.toBe(s);
    setToken(null);
  });
});
