/** A deliberately local SIM800L-like text-SMS modem. No network APIs are used. */
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { attachUartEndpoint } from '../buses';
import { RadioSession } from './RadioSession';
import { guestMillis } from './partUtils';

export const SIM800_BAUD = 9600;
export const SIM800_NUMBER = '+15550000001';
const BYTE_MS = 10000 / SIM800_BAUD;
const TICK_MS = 20;
const MAX_MESSAGES = 8;
// Drop whole response chunks after an overrun until the queued bytes drain.
// The ring makes both storage and per-byte dequeue cost independent of load.
export const SIM800_TX_CAPACITY = 4096;

type Message = { text: string; sender: string; read: boolean };
const validNumber = (number: string) => /^\+[1-9]\d{0,14}$/.test(number);

/** One in-memory exchange per editor runtime; never crosses a browser context. */
export class LocalSmsNetwork {
  private members = new Set<Sim800Modem>();
  join(modem: Sim800Modem): () => void {
    this.members.add(modem);
    return () => {
      this.members.delete(modem);
    };
  }
  route(sender: Sim800Modem, destination: string): Sim800Modem | undefined {
    if (!this.members.has(sender) || !sender.available() || !validNumber(sender.number())) return;
    // Preserve legacy self-loopback even if other unconfigured parts share the default.
    if (destination === sender.number()) return sender;
    const live = [...this.members].filter((m) => m.available());
    if (live.filter((m) => m.number() === sender.number()).length !== 1) return;
    const targets = live.filter((m) => m.number() === destination);
    return targets.length === 1 ? targets[0] : undefined;
  }
}
const smsKey = Symbol('sms');

/** Stateful, bounded AT parser. Responses are queued by the adapter for paced UART transmission. */
export class Sim800Modem {
  private line = '';
  private body: string | null = null;
  private destination: string | null = null;
  private overflow = false;
  private skipLf = false;
  private echo = false;
  private textMode = false;
  private notifications = false;
  private messages = new Map<number, Message>();
  private ref = 0;
  private readonly send: (s: string) => void;
  private readonly getNumber: () => string;
  private readonly network?: LocalSmsNetwork;
  private readonly isAvailable: () => boolean;
  constructor(
    send: (s: string) => void,
    getNumber: () => string = () => SIM800_NUMBER,
    network?: LocalSmsNetwork,
    isAvailable: () => boolean = () => true,
  ) {
    this.send = send;
    this.getNumber = getNumber;
    this.network = network;
    this.isAvailable = isAvailable;
  }
  number(): string {
    return this.getNumber();
  }
  available(): boolean {
    return this.isAvailable();
  }
  private target(destination: string): Sim800Modem | undefined {
    if (!validNumber(destination) || !validNumber(this.number()) || !this.available()) return;
    return this.network
      ? this.network.route(this, destination)
      : destination === this.number()
        ? this
        : undefined;
  }
  private store(sender: string, text: string): number | undefined {
    if (this.messages.size >= MAX_MESSAGES) return;
    let index = 1;
    while (this.messages.has(index)) index++;
    this.messages.set(index, { text, sender, read: false });
    return index;
  }
  private notify(index: number): void {
    if (this.notifications) this.result(`+CMTI: "SM",${index}`);
  }

  reset(): void {
    this.line = '';
    this.body = null;
    this.destination = null;
    this.overflow = false;
    this.skipLf = false;
    this.echo = false;
    this.textMode = false;
    this.notifications = false;
    this.messages.clear();
    this.ref = 0;
  }
  private result(text: string): void {
    this.send(`\r\n${text}\r\n`);
  }
  receive(byte: number): void {
    byte &= 255;
    if (this.skipLf) {
      this.skipLf = false;
      if (byte === 10) return;
    }
    if (this.body !== null) {
      if (byte === 27) {
        this.body = null;
        this.destination = null;
        this.overflow = false;
        this.result('ERROR');
        return;
      }
      if (byte === 26) {
        const body = this.body;
        const target = this.destination && this.target(this.destination);
        this.body = null;
        this.destination = null;
        const index = !this.overflow && target ? target.store(this.number(), body) : undefined;
        this.overflow = false;
        if (index === undefined || !target) {
          this.result('ERROR');
          return;
        }
        this.result(`+CMGS: ${++this.ref}\r\n\r\nOK`);
        target.notify(index);
        return;
      }
      if ((byte >= 32 && byte <= 126) || byte === 10 || byte === 13) {
        if (this.body.length < 160) this.body += String.fromCharCode(byte);
        else this.overflow = true;
      } else this.overflow = true;
      return;
    }
    if (byte === 13 || byte === 10) {
      if (byte === 13) this.skipLf = true;
      if (!this.line && !this.overflow) return;
      const line = this.line.trim();
      this.line = '';
      if (this.overflow) {
        this.overflow = false;
        this.result('ERROR');
        return;
      }
      this.command(line);
    } else if (byte >= 32 && byte <= 126) {
      if (this.line.length < 200) this.line += String.fromCharCode(byte);
      else this.overflow = true;
    } else this.overflow = true;
  }
  private command(line: string): void {
    if (this.echo) this.send(`${line}\r\n`);
    const cmd = line.toUpperCase();
    if (cmd === 'AT' || cmd === 'ATE0' || cmd === 'ATE1') {
      if (cmd === 'ATE0') this.echo = false;
      if (cmd === 'ATE1') this.echo = true;
      this.result('OK');
      return;
    }
    const simple: Record<string, string> = {
      'AT+CPIN?': '+CPIN: READY',
      'AT+CSQ': '+CSQ: 20,0',
      'AT+CREG?': '+CREG: 0,1',
      'AT+COPS?': '+COPS: 0,0,"LOCAL"',
      'AT+CMGF?': `+CMGF: ${this.textMode ? 1 : 0}`,
    };
    if (cmd in simple) {
      this.result(`${simple[cmd]}\r\n\r\nOK`);
      return;
    }
    if (cmd === 'AT+CMGF=1') {
      this.textMode = true;
      this.result('OK');
      return;
    }
    if (cmd === 'AT+CNMI=2,1,0,0,0' || cmd === 'AT+CNMI=0,0,0,0,0') {
      this.notifications = cmd.startsWith('AT+CNMI=2');
      this.result('OK');
      return;
    }
    const send = /^AT\+CMGS="(\+[1-9]\d{0,14})"$/.exec(cmd);
    if (this.textMode && send && this.target(send[1])) {
      this.destination = send[1];
      this.body = '';
      this.overflow = false;
      this.send('\r\n> ');
      return;
    }
    const read = /^AT\+CMGR=(\d+)$/.exec(cmd);
    if (this.textMode && read) {
      const msg = this.messages.get(Number(read[1]));
      if (msg) {
        const status = msg.read ? 'REC READ' : 'REC UNREAD';
        msg.read = true;
        this.result(
          `+CMGR: "${status}","${msg.sender}",,"00/01/01,00:00:00+00"\r\n${msg.text}\r\n\r\nOK`,
        );
        return;
      }
    }
    const del = /^AT\+CMGD=(\d+)$/.exec(cmd);
    if (this.textMode && del && this.messages.delete(Number(del[1]))) {
      this.result('OK');
      return;
    }
    this.result('ERROR');
  }
}

PartSimulationRegistry.register('sim800l', {
  attachEvents: (element, simulator, _getPin, componentId, _resolver, radioContext) => {
    const session = radioContext?.session ?? new RadioSession();
    const localNetwork = session.get(smsKey, () => new LocalSmsNetwork());
    if (!componentId) return () => {};
    const sim = simulator as unknown as { isRunning?: () => boolean };
    let disposed = false;
    let cleanup = () => {};
    const pending = new Uint8Array(SIM800_TX_CAPACITY);
    let head = 0;
    let length = 0;
    let overrun = false;
    const clearPending = () => {
      head = 0;
      length = 0;
      overrun = false;
    };
    let due: number | null = null;
    let lastGuest: boolean | null = null;
    const active = () =>
      !disposed &&
      (radioContext?.isActive?.() ?? true) &&
      (typeof sim.isRunning !== 'function' || sim.isRunning());
    let wasActive = active();
    const syncActive = () => {
      const running = active();
      if (!running && wasActive) {
        modem.reset();
        clearPending();
        due = null;
      }
      wasActive = running;
      return running;
    };
    const modem = new Sim800Modem(
      (s) => {
        if (overrun) return;
        if (s.length > SIM800_TX_CAPACITY - length) {
          overrun = true;
          return;
        }
        for (let i = 0; i < s.length; i++) {
          pending[(head + length++) % SIM800_TX_CAPACITY] = s.charCodeAt(i) & 255;
        }
      },
      () => {
        const value = (element as HTMLElement & { phoneNumber?: unknown }).phoneNumber;
        return value === undefined ? SIM800_NUMBER : String(value);
      },
      localNetwork,
      syncActive,
    );
    const leaveNetwork = localNetwork.join(modem);
    let handle: ReturnType<typeof attachUartEndpoint>;
    try {
      handle = attachUartEndpoint(
        { owner: componentId, pins: { rx: 'RX', tx: 'TX' }, baud: SIM800_BAUD, frame: '8N1' },
        {
          receive: (b) => {
            try {
              if (syncActive()) modem.receive(b);
            } catch (error) {
              cleanup();
              console.error('[sms] receive failed', error);
            }
          },
          boardReset: () => {
            modem.reset();
            clearPending();
            due = null;
          },
        },
      );
    } catch (error) {
      leaveNetwork();
      modem.reset();
      clearPending();
      throw error;
    }
    const timer = setInterval(() => {
      try {
        if (!syncActive()) return;
        const g = guestMillis(simulator);
        const onGuest = g !== null;
        const now = g ?? performance.now();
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
          const byte = pending[head];
          head = (head + 1) % SIM800_TX_CAPACITY;
          length--;
          handle.transmit(byte);
          due += BYTE_MS;
        }
        if (!length) overrun = false;
      } catch (error) {
        cleanup();
        console.error('[sms] timer failed', error);
      }
    }, TICK_MS);
    cleanup = session.track(
      radioContext?.boardId ?? null,
      () => {
        modem.reset();
        clearPending();
        due = null;
      },
      () => {
        disposed = true;
        clearInterval(timer);
        leaveNetwork();
        clearPending();
        modem.reset();
        handle.dispose();
      },
    );
    return cleanup;
  },
});
