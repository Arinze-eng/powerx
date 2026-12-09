// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RaspberryPi3Bridge } from '../simulation/RaspberryPi3Bridge';

/** A browser WebSocket closes asynchronously, even after close() returns. */
class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  sent: Array<{ type: string; data?: Record<string, unknown> }> = [];

  constructor(_url: string) {
    FakeSocket.instances.push(this);
  }
  send(message: string): void {
    this.sent.push(JSON.parse(message));
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  close(): void {
    this.readyState = 2;
  }
  finishClose(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  push(type: string, data: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify({ type, data }) });
  }
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

describe('Linux Pi bridge reconnect', () => {
  it.each(['raspberry-pi-3', 'raspberry-pi-4', 'raspberry-pi-5'])(
    '%s ignores the old socket closing after the replacement opens',
    (kind) => {
      const bridge = new RaspberryPi3Bridge('pi', kind);
      const disconnected = vi.fn();
      const serial = vi.fn();
      const error = vi.fn();
      bridge.onDisconnected = disconnected;
      bridge.onSerialData = serial;
      bridge.onError = error;
      bridge.connect();
      const old = FakeSocket.instances[0];
      old.open();
      bridge.disconnect();
      bridge.connect();
      const current = FakeSocket.instances[1];
      current.open();
      expect(current.sent[0]).toEqual({ type: 'start_pi', data: { board: kind } });
      current.push('serial_output', { data: 'root@pi:~# ' });
      old.push('serial_output', { data: 'stale' });
      old.onerror?.();
      old.finishClose();
      expect(bridge.connected).toBe(true);
      expect(disconnected).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(serial.mock.calls.map(([ch]) => ch).join('')).toBe('root@pi:~# ');
      bridge.sendSerialText('hello');
      expect(current.sent.at(-1)).toEqual({
        type: 'serial_input',
        data: { bytes: [104, 101, 108, 108, 111] },
      });
      current.finishClose();
      expect(bridge.connected).toBe(false);
      expect(disconnected).toHaveBeenCalledTimes(1);
    },
  );

  it('still notifies listeners when an intentional stop finishes without a restart', () => {
    const bridge = new RaspberryPi3Bridge('pi');
    const disconnected = vi.fn();
    bridge.onDisconnected = disconnected;
    bridge.connect();
    const socket = FakeSocket.instances[0];
    socket.open();
    bridge.disconnect();
    expect(bridge.connected).toBe(false);
    socket.finishClose();
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it('does not start a guest if onConnected synchronously stops it', () => {
    const bridge = new RaspberryPi3Bridge('pi');
    bridge.onConnected = () => bridge.disconnect();
    bridge.connect();
    const socket = FakeSocket.instances[0];
    socket.open();
    expect(socket.sent.some((frame) => frame.type === 'start_pi')).toBe(false);
    socket.finishClose();
  });
});
