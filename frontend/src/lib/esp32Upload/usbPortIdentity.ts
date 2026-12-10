/**
 * What the USB ids of the chosen serial port say about the ESP32 board. Two
 * things identify themselves: the Arduino Nano ESP32 (its own Arduino id) and
 * the chip's native USB-Serial/JTAG port (Espressif's id, S3 and C3 alike).
 * Everything else is a USB-serial bridge chip (CH340, FTDI, CP210x), which
 * reports the chip maker, not the board, so it is never shown as a model.
 *
 * Native USB cannot say S3 from C3, and a bridge cannot say anything about the
 * chip. The flasher's chip check decides what is on the other end.
 *
 * This is a hint, not a gate. The chip check before any write is the guard.
 *
 * Ids: Arduino Nano ESP32 2341:0070 (Arduino's own id, seen on the Nano ESP32
 * in forum reports and the Linux USB database). Espressif native USB 303a:1001
 * (USB-Serial/JTAG, seen on S3 and C3 boards in PlatformIO and CircuitPython
 * reports). Bridges: CH340 1a86, FTDI 0403, CP210x 10c4 (as in avrUpload).
 * Checked against published reports, not yet on hardware.
 */
import { ESP32_BOARDS, RESET_LABELS, type Esp32BoardKind, type ResetMode } from './boards';
import type { UsbIds } from '../avrUpload/usbPortIdentity';

export type Esp32PortIdentity =
  | { kind: 'arduino-nano-esp32'; ids: UsbIds }
  | { kind: 'espressif-native'; ids: UsbIds }
  | { kind: 'bridge'; chip: string; ids: UsbIds }
  | { kind: 'unknown' };

const BRIDGES: ReadonlyMap<number, string> = new Map([
  [0x1a86, 'WCH CH340/CH341'],
  [0x0403, 'FTDI FT232/FT231'],
  [0x10c4, 'Silicon Labs CP210x'],
]);

function hex(value: number): string {
  return value.toString(16).padStart(4, '0');
}

export function identifyEsp32Port(ids: UsbIds | null): Esp32PortIdentity {
  if (!ids || ids.usbVendorId === undefined || ids.usbProductId === undefined) return { kind: 'unknown' };
  const { usbVendorId: vid, usbProductId: pid } = ids;
  const known: UsbIds = { usbVendorId: vid, usbProductId: pid };
  if (vid === 0x2341 && pid === 0x0070) return { kind: 'arduino-nano-esp32', ids: known };
  if (vid === 0x303a && pid === 0x1001) return { kind: 'espressif-native', ids: known };
  const chip = BRIDGES.get(vid);
  if (chip) return { kind: 'bridge', chip, ids: known };
  return { kind: 'unknown' };
}

/** One line for the user: what the port is, as far as USB can tell. */
export function describeEsp32Port(identity: Esp32PortIdentity): string {
  switch (identity.kind) {
    case 'arduino-nano-esp32':
      return `Port: Arduino Nano ESP32 (USB ${hex(identity.ids.usbVendorId!)}:${hex(identity.ids.usbProductId!)})`;
    case 'espressif-native':
      return `Port: the chip's own USB-Serial/JTAG (USB ${hex(identity.ids.usbVendorId!)}:${hex(identity.ids.usbProductId!)}). USB cannot tell an S3 from a C3; the chip check decides.`;
    case 'bridge':
      return `Port: ${identity.chip} USB-serial chip (USB ${hex(identity.ids.usbVendorId!)}:${hex(identity.ids.usbProductId!)}). USB cannot tell which board this is; the chip check decides.`;
    case 'unknown':
      return 'Port: no USB id reported. The board cannot be identified before the flasher answers.';
  }
}

/**
 * A warning when the port contradicts the board or the reset mode chosen.
 * Null when they agree or when USB cannot say.
 */
export function esp32PortMismatch(board: Esp32BoardKind, reset: ResetMode, identity: Esp32PortIdentity): string | null {
  if (identity.kind === 'arduino-nano-esp32' && board !== 'arduino-nano-esp32') {
    return `The port reports an Arduino Nano ESP32, but ${ESP32_BOARDS[board].label} is selected. ` +
      'Go back and change the board if the port is the one you mean to use.';
  }
  if (identity.kind === 'espressif-native' && reset === 'auto') {
    return `The port is the chip's own USB, but Reset is "${RESET_LABELS.auto}". ` +
      `If the board does not answer, set Reset to "${RESET_LABELS['native-usb']}".`;
  }
  if (identity.kind === 'bridge' && reset === 'native-usb') {
    return `The port is a ${identity.chip} USB-serial chip, but Reset is "${RESET_LABELS['native-usb']}". ` +
      `Native USB needs the chip's own USB port. Set Reset to "${RESET_LABELS.auto}", or pick the board's native USB port.`;
  }
  return null;
}
