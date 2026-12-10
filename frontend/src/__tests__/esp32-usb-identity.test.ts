/**
 * ESP32 USB port identity: what the port's ids say about the board, the
 * mismatch rule against the board and reset the user chose, and the confirm
 * text that carries both. The chip check in uploadEsp32 still decides what is
 * on the other end; these tests only pin the hint.
 */
import { describe, expect, it } from 'vitest';
import { identifyEsp32Port, describeEsp32Port, esp32PortMismatch } from '../lib/esp32Upload/usbPortIdentity';
import { confirmText } from '../lib/esp32Upload/uploadPrompt';
import type { Esp32UploadInfo } from '../lib/esp32Upload/uploadEsp32';

const NANO = { usbVendorId: 0x2341, usbProductId: 0x0070 };
const NATIVE = { usbVendorId: 0x303a, usbProductId: 0x1001 };
const CH340 = { usbVendorId: 0x1a86, usbProductId: 0x7523 };
const CP210X = { usbVendorId: 0x10c4, usbProductId: 0xea60 };

describe('identifyEsp32Port', () => {
  it('maps the Arduino Nano ESP32 id', () => {
    expect(identifyEsp32Port(NANO)).toMatchObject({ kind: 'arduino-nano-esp32' });
  });

  it('maps the Espressif native USB-Serial/JTAG id, without guessing S3 or C3', () => {
    const id = identifyEsp32Port(NATIVE);
    expect(id).toMatchObject({ kind: 'espressif-native' });
    expect(id).not.toHaveProperty('chip');
    expect(id).not.toHaveProperty('board');
  });

  it.each([
    ['CH340', CH340],
    ['CP210x', CP210X],
    ['FTDI', { usbVendorId: 0x0403, usbProductId: 0x6001 }],
  ])('reports %s as a bridge chip, never as a board model', (_name, ids) => {
    const id = identifyEsp32Port(ids);
    expect(id.kind).toBe('bridge');
    expect(id).not.toHaveProperty('board');
  });

  it('reports unknown when the ids are missing, incomplete or from an unrelated device', () => {
    expect(identifyEsp32Port(null).kind).toBe('unknown');
    expect(identifyEsp32Port({}).kind).toBe('unknown');
    expect(identifyEsp32Port({ usbVendorId: 0x303a }).kind).toBe('unknown');
    expect(identifyEsp32Port({ usbVendorId: 0x2341, usbProductId: 0x0043 }).kind).toBe('unknown');
  });
});

describe('describeEsp32Port', () => {
  it('names the Nano ESP32 with its ids', () => {
    expect(describeEsp32Port(identifyEsp32Port(NANO))).toBe('Port: Arduino Nano ESP32 (USB 2341:0070)');
  });

  it('says a bridge cannot tell the board, and the chip check decides', () => {
    const text = describeEsp32Port(identifyEsp32Port(CH340));
    expect(text).toContain('WCH CH340/CH341 USB-serial chip');
    expect(text).toContain('the chip check decides');
  });

  it('says the native port cannot tell S3 from C3', () => {
    expect(describeEsp32Port(identifyEsp32Port(NATIVE))).toContain('cannot tell an S3 from a C3');
  });
});

describe('esp32PortMismatch', () => {
  it('warns when the port is a Nano ESP32 and another board is selected', () => {
    const msg = esp32PortMismatch('esp32-s3', 'auto', identifyEsp32Port(NANO));
    expect(msg).toContain('Arduino Nano ESP32');
    expect(msg).toContain('ESP32-S3 DevKit');
  });

  it('is silent for a Nano ESP32 on the Nano ESP32 board', () => {
    expect(esp32PortMismatch('arduino-nano-esp32', 'native-usb', identifyEsp32Port(NANO))).toBeNull();
  });

  it('warns when the chip native port is used with automatic reset', () => {
    const msg = esp32PortMismatch('esp32-c3', 'auto', identifyEsp32Port(NATIVE));
    expect(msg).toContain('own USB');
    expect(msg).toContain('Native USB');
  });

  it('is silent for the chip native port with native USB reset', () => {
    expect(esp32PortMismatch('xiao-esp32-s3', 'native-usb', identifyEsp32Port(NATIVE))).toBeNull();
  });

  it('is silent for the chip native port with manual reset', () => {
    expect(esp32PortMismatch('esp32-cam', 'manual', identifyEsp32Port(NATIVE))).toBeNull();
  });

  it('warns when a bridge chip is used with native USB reset', () => {
    const msg = esp32PortMismatch('xiao-esp32-s3', 'native-usb', identifyEsp32Port(CP210X));
    expect(msg).toContain('Silicon Labs CP210x');
    expect(msg).toContain('Automatic');
  });

  it('is silent for a bridge chip with automatic reset', () => {
    expect(esp32PortMismatch('esp32', 'auto', identifyEsp32Port(CH340))).toBeNull();
  });

  it('is silent when USB cannot say', () => {
    expect(esp32PortMismatch('esp32', 'auto', identifyEsp32Port(null))).toBeNull();
  });
});

describe('confirmText', () => {
  const info: Esp32UploadInfo = {
    label: 'ESP32 DevKit V1',
    chip: 'ESP32',
    reset: 'auto',
    parts: [{ name: 'application', address: 0x10000, bytes: 1234 }],
    bytes: 1234,
  };

  it('shows the port line and no warning when the port agrees', () => {
    const text = confirmText(info, 'Sketch', 'esp32', identifyEsp32Port(CH340));
    expect(text).toContain('Port: WCH CH340/CH341 USB-serial chip');
    expect(text).not.toContain('does not answer');
    expect(text).toContain('application: 1234 bytes at 0x10000');
    expect(text.endsWith('Continue?')).toBe(true);
  });

  it('carries the mismatch warning before the regions when the port contradicts the choice', () => {
    const text = confirmText({ ...info, reset: 'native-usb', chip: 'ESP32-S3', label: 'XIAO ESP32-S3' }, 'Sketch', 'xiao-esp32-s3', identifyEsp32Port(CP210X));
    expect(text).toContain('Silicon Labs CP210x USB-serial chip');
    expect(text).toContain('but Reset is "Native USB"');
    expect(text.indexOf('but Reset is')).toBeLessThan(text.indexOf('Writes:'));
  });

  it('still names the board reset in the prompt for manual reset', () => {
    const text = confirmText({ ...info, reset: 'manual' }, 'Sketch', 'esp32-cam', identifyEsp32Port(null));
    expect(text).toContain('Manual reset: before you press OK');
    expect(text).toContain('Port: no USB id reported');
  });
});
