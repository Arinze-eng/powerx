/**
 * What the USB ids of the chosen serial port say about the board. Only the
 * Arduino-made boards identify themselves: their USB chip reports an Arduino
 * vendor id and product id. Clones and the classic Nano use a USB-serial
 * bridge chip (CH340, FT232, CP210x) that reports the chip maker, not the
 * board, so those are shown as a bridge and never as a board model.
 *
 * This is a hint, not a gate. The bootloader signature check is the guard
 * that decides what is actually on the other end.
 *
 * Ids: Uno R3 2341:0043 (dog hunter AG 2a03:0043 on some boards), Uno 2341:0001,
 * Mega 2560 R3 2341:0042. Checked against USB ID databases (devicehunt and
 * usb.ids mirrors) and the Arduino forum; not yet checked on hardware.
 */
import { AVR_BOARDS, type AvrBoardKind } from './boards';

export interface UsbIds {
  usbVendorId?: number;
  usbProductId?: number;
}

export type PortIdentity =
  | { kind: 'official'; board: AvrBoardKind; label: string; ids: UsbIds }
  | { kind: 'arduino-other'; ids: UsbIds }
  | { kind: 'bridge'; chip: string; ids: UsbIds }
  | { kind: 'unknown' };

const OFFICIAL: ReadonlyArray<{ vid: number; pid: number; board: AvrBoardKind; label: string }> = [
  { vid: 0x2341, pid: 0x0043, board: 'arduino-uno', label: 'Arduino Uno R3' },
  { vid: 0x2a03, pid: 0x0043, board: 'arduino-uno', label: 'Arduino Uno R3' },
  { vid: 0x2341, pid: 0x0001, board: 'arduino-uno', label: 'Arduino Uno R3' },
  { vid: 0x2341, pid: 0x0042, board: 'arduino-mega', label: 'Arduino Mega 2560 R3' },
];

const ARDUINO_VENDORS: ReadonlySet<number> = new Set([0x2341, 0x2a03]);

const BRIDGES: ReadonlyMap<number, string> = new Map([
  [0x1a86, 'WCH CH340/CH341'],
  [0x0403, 'FTDI FT232/FT231'],
  [0x10c4, 'Silicon Labs CP210x'],
]);

function hex(value: number): string {
  return value.toString(16).padStart(4, '0');
}

/** Read the ids a Web Serial port reports, or null when it reports none. */
export function usbIdsOf(port: { getInfo?: () => UsbIds }): UsbIds | null {
  let info: UsbIds | undefined;
  try {
    info = port.getInfo?.();
  } catch {
    return null;
  }
  if (!info || (info.usbVendorId === undefined && info.usbProductId === undefined)) return null;
  return info;
}

export function identifyPort(ids: UsbIds | null): PortIdentity {
  if (!ids || ids.usbVendorId === undefined || ids.usbProductId === undefined) return { kind: 'unknown' };
  const { usbVendorId: vid, usbProductId: pid } = ids;
  const official = OFFICIAL.find((o) => o.vid === vid && o.pid === pid);
  if (official) return { kind: 'official', board: official.board, label: official.label, ids: { usbVendorId: vid, usbProductId: pid } };
  if (ARDUINO_VENDORS.has(vid)) return { kind: 'arduino-other', ids: { usbVendorId: vid, usbProductId: pid } };
  const chip = BRIDGES.get(vid);
  if (chip) return { kind: 'bridge', chip, ids: { usbVendorId: vid, usbProductId: pid } };
  return { kind: 'unknown' };
}

/** One line for the user: what the port is, as far as USB can tell. */
export function describePort(identity: PortIdentity): string {
  switch (identity.kind) {
    case 'official':
      return `Port: ${identity.label} (USB ${hex(identity.ids.usbVendorId!)}:${hex(identity.ids.usbProductId!)})`;
    case 'arduino-other':
      return `Port: an Arduino board (USB ${hex(identity.ids.usbVendorId!)}:${hex(identity.ids.usbProductId!)}) this uploader does not recognise`;
    case 'bridge':
      return `Port: ${identity.chip} USB-serial chip (USB ${hex(identity.ids.usbVendorId!)}:${hex(identity.ids.usbProductId!)}). USB cannot tell an Uno from a Nano or a clone; the bootloader signature decides.`;
    case 'unknown':
      return 'Port: no USB id reported. The board cannot be identified before the bootloader answers.';
  }
}

/**
 * A warning when the port is an official Arduino board other than the one
 * selected. Null when they agree or when USB cannot say.
 */
export function portMismatch(board: AvrBoardKind, identity: PortIdentity): string | null {
  if (identity.kind !== 'official' || identity.board === board) return null;
  return `The port reports an ${identity.label}, but ${AVR_BOARDS[board].label} is selected. ` +
    'Go back and change the board if the port is the one you mean to use.';
}

/**
 * How well a port's ids fit the selected board, for skipping the picker.
 *
 *   2 = the ids name this exact board (an official Uno port for the Uno)
 *   1 = the ids cannot contradict it (a CH340/FTDI/CP210x bridge, or an
 *       Arduino id for another model): the bootloader signature decides
 *   0 = the ids name a different board outright
 *
 * Only rank 2 or 1 ports are reused without asking; anything else falls back
 * to the browser's picker, because flashing the wrong board is worse than one
 * extra click.
 */
export function avrPortMatchRank(board: AvrBoardKind, ids: UsbIds | null): 0 | 1 | 2 {
  const identity = identifyPort(ids);
  if (identity.kind === 'official') return identity.board === board ? 2 : 0;
  if (identity.kind === 'bridge') return 1;
  // No ids, or an Arduino board this table does not know: the signature check
  // still guards the write, so it is usable but never preferred over a match.
  return 1;
}
