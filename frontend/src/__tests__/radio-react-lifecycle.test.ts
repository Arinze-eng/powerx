// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { SpiDevice, UartEndpoint } from '../simulation/buses/types';
import type { AVRSimulator } from '../simulation/AVRSimulator';

vi.hoisted(() => {
  // Import-time component metadata loading is also barred from the network.
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url !== '/components-metadata.json') throw new Error('unexpected network');
      return Promise.resolve({ ok: true, json: async () => ({ components: [] }) });
    }),
  );
  vi.stubGlobal(
    'WebSocket',
    vi.fn(() => {
      throw new Error('unexpected network');
    }),
  );
});
const bus = vi.hoisted(() => ({ uart: new Map<string, any>(), spi: new Map<string, any>() }));
vi.mock('../simulation/buses', async (original) => ({
  ...(await original<typeof import('../simulation/buses')>()),
  attachSpiDevice: (desc: { owner: string }, device: SpiDevice) => {
    bus.spi.set(desc.owner, device);
    return { dispose: () => bus.spi.delete(desc.owner) };
  },
  attachUartEndpoint: (desc: { owner: string }, endpoint: UartEndpoint) => {
    const entry = { endpoint, output: '' };
    bus.uart.set(desc.owner, entry);
    return {
      transmit: (byte: number) => {
        entry.output += String.fromCharCode(byte);
      },
      dispose: () => bus.uart.delete(desc.owner),
    };
  },
}));
import { DynamicComponent } from '../components/DynamicComponent';
import { useSimulatorStore, getBoardSimulator } from '../store/useSimulatorStore';
import { useProjectStore } from '../store/useProjectStore';
import { setToken } from '../lib/authApi';

const ids = ['ble-a', 'ble-b', 'sms-a', 'sms-b', 'lora-a', 'lora-b'];
const types = ['ble-uart-virtual', 'ble-uart-virtual', 'sim800l', 'sim800l', 'sx1276', 'sx1276'];
let root: ReturnType<typeof createRoot> | undefined;
let clock = 0;
function send(id: string, command: string) {
  for (const c of command) bus.uart.get(id).endpoint.receive(c.charCodeAt(0));
}
function out(id: string) {
  const e = bus.uart.get(id);
  const output = e.output;
  e.output = '';
  return output;
}
function tick() {
  act(() => {
    for (let i = 0; i < 40; i++) {
      clock += 20;
      vi.advanceTimersByTime(20);
    }
  });
}
function write(id: string, addr: number, ...bytes: number[]) {
  const d = bus.spi.get(id) as SpiDevice;
  d.select!();
  d.transfer(addr | 128, 8);
  bytes.forEach((b) => d.transfer(b, 8));
  d.deselect!();
}
function read(id: string, addr: number) {
  const d = bus.spi.get(id) as SpiDevice;
  d.select!();
  d.transfer(addr, 8);
  const n = d.transfer(0, 8);
  d.deselect!();
  return n!;
}
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  useProjectStore.getState().resetRadioSession();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps real radio members attached to their wired board across unrelated board changes and clears on owner stop and workspace rotation', () => {
  vi.useFakeTimers();
  clock = 0;
  bus.uart.clear();
  bus.spi.clear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('unexpected network');
    }),
  );
  vi.stubGlobal(
    'WebSocket',
    vi.fn(() => {
      throw new Error('unexpected network');
    }),
  );
  for (const name of ['XMLHttpRequest', 'EventSource'] as const) {
    vi.stubGlobal(
      name,
      vi.fn(() => {
        throw new Error('unexpected network');
      }),
    );
  }
  const beacon = vi.fn(() => {
    throw new Error('unexpected network');
  });
  Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
  const st = useSimulatorStore.getState();
  const owner = st.activeBoardId!;
  const other = st.addBoard('arduino-uno', 0, 0, 'unrelated-radio-board');
  const sim = getBoardSimulator(owner) as AVRSimulator;
  vi.spyOn(getBoardSimulator(other) as AVRSimulator, 'loadHex').mockImplementation(() => {});
  vi.spyOn(sim, 'isRunning').mockReturnValue(true);
  vi.spyOn(sim, 'getCurrentCycles').mockImplementation(() => clock * 16000);
  useSimulatorStore.setState((s) => ({
    boards: s.boards.map((b) => (b.id === owner || b.id === other ? { ...b, running: true } : b)),
  }));
  const wires = ids.map((id, i) => ({
    id: `wire-${id}`,
    start: { componentId: id, pinName: i < 4 ? 'RX' : 'SCK', x: 0, y: 0 },
    end: { componentId: owner, pinName: '2', x: 0, y: 0 },
    waypoints: [],
    color: '#aaa',
  }));
  useSimulatorStore.setState({ wires: wires as never });
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      React.createElement(
        React.Fragment,
        null,
        ...ids.map((id, i) =>
          React.createElement(DynamicComponent, {
            key: id,
            id,
            metadata: { id: types[i], tagName: 'div' } as never,
            properties:
              i === 2
                ? { phoneNumber: '+15550000001' }
                : i === 3
                  ? { phoneNumber: '+15550000002' }
                  : {},
          }),
        ),
      ),
    ),
  );
  expect(bus.uart.size).toBe(4);
  expect(bus.spi.size).toBe(2);
  send('ble-b', 'AT+NAME=PEER\rAT+ADV=1\r');
  send('ble-a', 'AT+CONNECT=PEER\r');
  send('sms-a', 'AT+CMGF=1\rAT+CMGS="+15550000002"\rhello\x1a');
  send('sms-b', 'AT+CMGF=1\r');
  write('lora-b', 1, 0x85);
  write('lora-a', 0x0d, 0x80);
  write('lora-a', 0, 42);
  write('lora-a', 0x22, 1);
  write('lora-a', 1, 0x83);
  tick();
  expect(out('ble-a')).toContain('+CONNECTED:PEER');
  out('ble-b');
  out('sms-a');
  out('sms-b');
  expect(read('lora-b', 0x12) & 0x40).toBeTruthy();
  const before = ids.map((id) => bus.uart.get(id) ?? bus.spi.get(id));
  act(() => {
    st.setActiveBoardId(other);
    st.loadHex(':test');
    st.stopBoard(other);
    st.resetBoard(other);
  });
  ids.forEach((id, i) => expect(bus.uart.get(id) ?? bus.spi.get(id)).toBe(before[i]));
  send('ble-a', 'AT+SEND=4142\r');
  send('sms-b', 'AT+CMGR=1\r');
  tick();
  expect(out('ble-b')).toContain('+DATA:4142');
  expect(out('sms-b')).toContain('hello');
  expect(read('lora-b', 0x12) & 0x40).toBeTruthy();
  act(() => st.stopBoard(owner));
  expect(read('lora-b', 0x12)).toBe(0);
  act(() =>
    useSimulatorStore.setState((s) => ({
      boards: s.boards.map((b) => (b.id === owner ? { ...b, running: true } : b)),
    })),
  );
  send('ble-a', 'AT+SEND=4142\r');
  send('sms-b', 'AT+CMGF=1\rAT+CMGR=1\r');
  tick();
  expect(out('ble-a')).toContain('ERROR');
  expect(out('sms-b')).not.toContain('hello');
  act(() => useProjectStore.getState().bumpWorkspaceVersion());
  const afterWorkspace = ids.map((id) => bus.uart.get(id) ?? bus.spi.get(id));
  expect(afterWorkspace).not.toEqual(before);
  act(() => setToken('radio-lifecycle-account'));
  expect(ids.map((id) => bus.uart.get(id) ?? bus.spi.get(id))).not.toEqual(afterWorkspace);
  act(() => setToken(null));
  expect(fetch).not.toHaveBeenCalled();
  expect(WebSocket).not.toHaveBeenCalled();
  expect(XMLHttpRequest).not.toHaveBeenCalled();
  expect(EventSource).not.toHaveBeenCalled();
  expect(beacon).not.toHaveBeenCalled();
  act(() => st.removeBoard(other));
  container.remove();
});
