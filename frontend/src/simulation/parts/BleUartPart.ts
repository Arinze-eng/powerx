/** Local, deliberately non-BLE radio. See docs/simulation/ble-uart.md. */
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { attachUartEndpoint } from '../buses';
import { RadioSession } from './RadioSession';
import { guestMillis } from './partUtils';

export const BLE_UART_BAUD = 9600;
export const BLE_UART_TX_CAPACITY = 4096;

/** A network is an in-memory rendezvous shared by the current editor runtime only. */
export class VirtualBleNetwork {
  readonly nodes = new Set<BleUartModem>();
  add(node: BleUartModem) {
    this.nodes.add(node);
  }
  remove(node: BleUartModem) {
    node.reset();
    this.nodes.delete(node);
  }
  find(name: string) {
    return [...this.nodes].find((n) => n.name === name && n.advertising && n.online());
  }
}

export class BleUartModem {
  name = 'BLE';
  advertising = false;
  peer: BleUartModem | null = null;
  private line = '';
  private overflow = false;
  private skipLf = false;
  private readonly network: VirtualBleNetwork;
  private readonly output: (text: string) => boolean;
  readonly online: () => boolean;
  constructor(
    network: VirtualBleNetwork,
    output: (text: string) => boolean,
    online: () => boolean = () => true,
  ) {
    this.network = network;
    this.output = output;
    this.online = online;
    network.add(this);
  }
  private result(text: string) {
    return this.output(`\r\n${text}\r\n`);
  }
  reset() {
    this.disconnect();
    this.name = 'BLE';
    this.advertising = false;
    this.line = '';
    this.overflow = false;
    this.skipLf = false;
  }
  dispose() {
    this.network.remove(this);
  }
  private disconnect() {
    const peer = this.peer;
    this.peer = null;
    if (peer) {
      peer.peer = null;
      peer.result('+DISCONNECTED');
    }
  }
  receive(byte: number) {
    byte &= 255;
    if (this.skipLf) {
      this.skipLf = false;
      if (byte === 10) return;
    }
    if (byte === 13 || byte === 10) {
      if (byte === 13) this.skipLf = true;
      if (!this.line && !this.overflow) return;
      const line = this.line;
      this.line = '';
      if (this.overflow) {
        this.overflow = false;
        this.result('ERROR');
        return;
      }
      this.command(line);
    } else if (byte >= 32 && byte <= 126 && this.line.length < 160)
      this.line += String.fromCharCode(byte);
    else this.overflow = true;
  }
  private command(line: string) {
    if (line === 'AT') {
      this.result('OK');
      return;
    }
    if (line === 'AT+NAME?') {
      this.result(`+NAME:${this.name}\r\nOK`);
      return;
    }
    const name = /^AT\+NAME=([A-Za-z0-9_]{1,16})$/.exec(line);
    if (name && !this.advertising && !this.peer) {
      this.name = name[1];
      this.result('OK');
      return;
    }
    if (line === 'AT+ADV=1' && !this.peer && !this.network.find(this.name)) {
      this.advertising = true;
      this.result('OK');
      return;
    }
    if (line === 'AT+ADV=0') {
      this.advertising = false;
      this.result('OK');
      return;
    }
    if (line === 'AT+SCAN') {
      const names = [...this.network.nodes]
        .filter((n) => n !== this && n.advertising && !n.peer && n.online())
        .map((n) => n.name)
        .sort();
      this.result(`${names.map((n) => `+DEVICE:${n}\r\n`).join('')}OK`);
      return;
    }
    const connect = /^AT\+CONNECT=([A-Za-z0-9_]{1,16})$/.exec(line);
    if (connect && !this.peer) {
      const peer = this.network.find(connect[1]);
      if (peer && peer !== this && !peer.peer) {
        this.advertising = false;
        peer.advertising = false;
        this.peer = peer;
        peer.peer = this;
        this.result(`+CONNECTED:${peer.name}\r\nOK`);
        peer.result(`+CONNECTED:${this.name}`);
        return;
      }
    }
    if (line === 'AT+DISCONNECT' && this.peer) {
      this.disconnect();
      this.result('OK');
      return;
    }
    const send = /^AT\+SEND=([0-9A-Fa-f]{2,128})$/.exec(line);
    if (send && send[1].length % 2 === 0 && this.peer && this.online() && this.peer.online()) {
      // A bounded queue may reject the whole message; never report success on loss.
      this.result(this.peer.result(`+DATA:${send[1].toUpperCase()}`) ? 'OK' : 'ERROR');
      return;
    }
    this.result('ERROR');
  }
}

const bleKey = Symbol('ble');
PartSimulationRegistry.register('ble-uart-virtual', {
  attachEvents: (_element, simulator, _getPin, componentId, _resolver, radioContext) => {
    const session = radioContext?.session ?? new RadioSession();
    const network = session.get(bleKey, () => new VirtualBleNetwork());
    if (!componentId) return () => {};
    const sim = simulator as unknown as { isRunning?: () => boolean };
    let disposed = false;
    let cleanup = () => {};
    const active = () =>
      !disposed &&
      (radioContext?.isActive?.() ?? true) &&
      (typeof sim.isRunning !== 'function' || sim.isRunning());
    const pending = new Uint8Array(BLE_UART_TX_CAPACITY);
    let head = 0,
      length = 0,
      due: number | null = null,
      lastGuest: boolean | null = null;
    const clear = () => {
      head = 0;
      length = 0;
      due = null;
    };
    const modem = new BleUartModem(
      network,
      (text) => {
        if (!active() || text.length > BLE_UART_TX_CAPACITY - length) return false;
        for (let i = 0; i < text.length; i++)
          pending[(head + length++) % BLE_UART_TX_CAPACITY] = text.charCodeAt(i);
        return true;
      },
      active,
    );
    let handle: ReturnType<typeof attachUartEndpoint>;
    try {
      handle = attachUartEndpoint(
        { owner: componentId, pins: { rx: 'RX', tx: 'TX' }, baud: BLE_UART_BAUD, frame: '8N1' },
        {
          receive: (b) => {
            try {
              if (active()) modem.receive(b);
            } catch (error) {
              cleanup();
              console.error('[ble] receive failed', error);
            }
          },
          boardReset: () => {
            modem.reset();
            clear();
          },
        },
      );
    } catch (error) {
      modem.dispose();
      clear();
      throw error;
    }
    let wasActive = false;
    const timer = setInterval(() => {
      try {
        if (!active()) {
          if (wasActive) {
            modem.reset();
            clear();
          }
          wasActive = false;
          return;
        }
        wasActive = true;
        const g = guestMillis(simulator),
          onGuest = g !== null,
          now = g ?? performance.now();
        if (lastGuest !== onGuest) {
          due = null;
          lastGuest = onGuest;
        }
        if (!length) {
          due = null;
          return;
        }
        if (due === null || now - due > 500) due = now;
        let n = 0;
        while (length && now >= due && n++ < 64) {
          const b = pending[head];
          head = (head + 1) % BLE_UART_TX_CAPACITY;
          length--;
          handle.transmit(b);
          due += 10000 / BLE_UART_BAUD;
        }
      } catch (error) {
        cleanup();
        console.error('[ble] timer failed', error);
      }
    }, 20);
    cleanup = session.track(
      radioContext?.boardId ?? null,
      () => {
        modem.reset();
        clear();
      },
      () => {
        disposed = true;
        clearInterval(timer);
        modem.dispose();
        clear();
        handle.dispose();
      },
    );
    return cleanup;
  },
});
