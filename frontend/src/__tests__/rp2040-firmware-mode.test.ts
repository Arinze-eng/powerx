import { describe, expect, it, vi } from 'vitest';
import { PinManager } from '../simulation/PinManager';
import { RP2040Simulator } from '../simulation/RP2040Simulator';

// Exercise the real MCU/console setup without downloading firmware or
// constructing LittleFS. No guest instructions are executed in this test.
vi.mock('../simulation/MicroPythonLoader', () => ({
  getFirmware: vi.fn(async () => new Uint8Array()),
  loadUF2: vi.fn(),
  loadUserFiles: vi.fn(async () => {}),
}));

describe('RP2040 firmware mode switching', () => {
  it('switches from MicroPython USB CDC to Arduino UART when loading a binary', async () => {
    const sim = new RP2040Simulator(new PinManager());
    await sim.loadMicroPython([]);
    expect(sim.isMicroPythonMode()).toBe(true);
    const oldUsb = (sim as any).usbCDC;
    const oldUsbSend = vi.spyOn(oldUsb, 'sendSerialByte');

    sim.loadBinary(btoa('\x00\x01\x02'));
    expect(sim.isMicroPythonMode()).toBe(false);
    expect((sim as any).usbCDC).toBeNull();

    const received = vi.fn();
    sim.onSerialData = received;
    (sim.getMCU() as any).uart[0].onByte(65);
    expect(received).toHaveBeenCalledWith('A', 0);
    sim.serialWrite('B');
    expect(oldUsbSend).not.toHaveBeenCalled();

    sim.reset();
    expect(sim.isMicroPythonMode()).toBe(false);
    expect((sim as any).usbCDC).toBeNull();
    (sim.getMCU() as any).uart[0].onByte(67);
    expect(received).toHaveBeenCalledWith('C', 0);
    sim.stop();
  });
});
