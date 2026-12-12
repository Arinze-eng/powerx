import { describe, it, expect } from 'vitest';
import { BleUartModem, VirtualBleNetwork } from '../simulation/parts/BleUartPart';

function rig() {
  const net = new VirtualBleNetwork();
  function make() {
    let output = '';
    let accepting = true;
    const modem = new BleUartModem(net, (s) => {
      if (!accepting) return false;
      output += s;
      return true;
    });
    return {
      modem,
      send: (s: string) => {
        for (const c of s) modem.receive(c.charCodeAt(0));
      },
      take: () => {
        const result = output;
        output = '';
        return result;
      },
      reject: () => {
        accepting = false;
      },
    };
  }
  return { make };
}
describe('virtual BLE-like UART protocol', () => {
  it('discovers and links two real peers, exchanges binary data in both directions, and disconnects', () => {
    const { make } = rig();
    const a = make(),
      b = make(),
      c = make();
    a.send('AT+NAME=A\r\n');
    b.send('AT+NAME=B\rAT+ADV=1\r');
    c.send('AT+NAME=C\rAT+ADV=1\r');
    a.take();
    b.take();
    c.take();
    a.send('AT+SCAN\r');
    expect(a.take()).toBe('\r\n+DEVICE:B\r\n+DEVICE:C\r\nOK\r\n');
    a.send('AT+CON');
    a.send('NECT=B\r');
    expect(a.take()).toBe('\r\n+CONNECTED:B\r\nOK\r\n');
    expect(b.take()).toBe('\r\n+CONNECTED:A\r\n');
    a.send('AT+SEND=00aAFF\r');
    expect(a.take()).toBe('\r\nOK\r\n');
    expect(b.take()).toBe('\r\n+DATA:00AAFF\r\n');
    b.send('AT+SEND=4869\r');
    expect(b.take()).toBe('\r\nOK\r\n');
    expect(a.take()).toBe('\r\n+DATA:4869\r\n');
    expect(c.take()).toBe('');
    c.send('AT+CONNECT=B\r');
    expect(c.take()).toBe('\r\nERROR\r\n');
    b.modem.reset();
    expect(a.take()).toBe('\r\n+DISCONNECTED\r\n');
    a.send('AT+SEND=ff\r');
    expect(a.take()).toBe('\r\nERROR\r\n');
  });
  it('rejects collisions, malformed input, oversize lines and failed delivery', () => {
    const { make } = rig();
    const a = make(),
      b = make();
    a.send('AT+ADV=1\r');
    expect(a.take()).toContain('OK');
    b.send('AT+ADV=1\rAT+CONNECT=BLE\r');
    expect(b.take()).toContain('ERROR');
    a.take();
    b.send('AT+SEND=F\r' + 'X'.repeat(161) + '\rAT+SEND=zz\r');
    expect(b.take()).toBe('\r\nERROR\r\n'.repeat(3));
    a.reject();
    b.send('AT+SEND=AA\r');
    expect(b.take()).toBe('\r\nERROR\r\n');
    a.modem.dispose();
    expect(b.take()).toContain('+DISCONNECTED');
  });
});
