/** A deliberately local SIM800L-like text-SMS modem. No network APIs are used. */
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { attachUartEndpoint } from '../buses';
import { guestMillis } from './partUtils';

export const SIM800_BAUD = 9600;
export const SIM800_NUMBER = '+15550000001';
const BYTE_MS = 10000 / SIM800_BAUD;
const TICK_MS = 20;
const MAX_MESSAGES = 8;
// Drop whole response chunks after an overrun until the queued bytes drain.
// The ring makes both storage and per-byte dequeue cost independent of load.
export const SIM800_TX_CAPACITY = 4096;

type Message = { text: string; read: boolean };

/** Stateful, bounded AT parser. Responses are queued by the adapter for paced UART transmission. */
export class Sim800Modem {
  private line = '';
  private body: string | null = null;
  private overflow = false;
  private skipLf = false;
  private echo = false;
  private textMode = false;
  private notifications = false;
  private messages = new Map<number, Message>();
  private ref = 0;
  private readonly send: (s: string) => void;
  constructor(send: (s: string) => void) {
    this.send = send;
  }

  reset(): void {
    this.line = '';
    this.body = null;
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
        this.overflow = false;
        this.result('ERROR');
        return;
      }
      if (byte === 26) {
        const body = this.body;
        this.body = null;
        if (this.overflow || this.messages.size >= MAX_MESSAGES) {
          this.overflow = false;
          this.result('ERROR');
          return;
        }
        let index = 1;
        while (this.messages.has(index)) index++;
        this.messages.set(index, { text: body, read: false });
        this.result(`+CMGS: ${++this.ref}\r\n\r\nOK`);
        if (this.notifications) this.result(`+CMTI: "SM",${index}`);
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
    if (this.textMode && /^AT\+CMGS="\+15550000001"$/.test(cmd)) {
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
          `+CMGR: "${status}","${SIM800_NUMBER}",,"00/01/01,00:00:00+00"\r\n${msg.text}\r\n\r\nOK`,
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
  attachEvents: (_element, simulator, _getPin, componentId) => {
    if (!componentId) return () => {};
    const sim = simulator as unknown as { isRunning?: () => boolean };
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
    const active = () => typeof sim.isRunning !== 'function' || sim.isRunning();
    const modem = new Sim800Modem((s) => {
      if (overrun) return;
      if (s.length > SIM800_TX_CAPACITY - length) {
        overrun = true;
        return;
      }
      for (let i = 0; i < s.length; i++) {
        pending[(head + length++) % SIM800_TX_CAPACITY] = s.charCodeAt(i) & 255;
      }
    });
    const handle = attachUartEndpoint(
      { owner: componentId, pins: { rx: 'RX', tx: 'TX' }, baud: SIM800_BAUD, frame: '8N1' },
      {
        receive: (b) => {
          if (active()) modem.receive(b);
        },
        boardReset: () => {
          modem.reset();
          clearPending();
          due = null;
        },
      },
    );
    let wasActive = active();
    const timer = setInterval(() => {
      if (!active()) {
        if (wasActive) {
          modem.reset();
          clearPending();
          due = null;
        }
        wasActive = false;
        return;
      }
      wasActive = true;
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
    }, TICK_MS);
    return () => {
      clearInterval(timer);
      handle.dispose();
      clearPending();
      modem.reset();
    };
  },
});
