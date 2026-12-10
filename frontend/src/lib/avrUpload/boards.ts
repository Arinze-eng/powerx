/** Per-board facts the browser uploader needs. Values checked against the
 * ArduinoCore-avr bootloader sources and the device datasheets. */

export type AvrBoardKind = 'arduino-uno' | 'arduino-nano' | 'arduino-mega';

export interface AvrBoardSpec {
  label: string;
  /** Optiboot (STK500 v1) on the Uno and Nano, stk500boot (STK500 v2) on the Mega. */
  protocol: 'stk500v1' | 'stk500v2';
  flashSize: number;
  pageSize: number;
  /** First byte of the bootloader. Programs may not reach it. */
  protectedFrom: number;
  signature: readonly [number, number, number];
  /** Baud rates to try in order. Only sync failures fall through to the next one. */
  bauds: readonly number[];
}

export const AVR_BOARDS: Record<AvrBoardKind, AvrBoardSpec> = {
  'arduino-uno': {
    label: 'Arduino Uno',
    protocol: 'stk500v1',
    flashSize: 32 * 1024,
    pageSize: 128,
    protectedFrom: 0x7e00,
    signature: [0x1e, 0x95, 0x0f],
    bauds: [115200],
  },
  'arduino-nano': {
    label: 'Arduino Nano (ATmega328P)',
    protocol: 'stk500v1',
    flashSize: 32 * 1024,
    pageSize: 128,
    protectedFrom: 0x7e00,
    signature: [0x1e, 0x95, 0x0f],
    // Newer Nanos use the 115200 Optiboot; many clones shipped the older 57600 one.
    bauds: [115200, 57600],
  },
  'arduino-mega': {
    label: 'Arduino Mega 2560',
    protocol: 'stk500v2',
    flashSize: 256 * 1024,
    pageSize: 256,
    // Conservative: the stk500boot bootloader sits at the top of flash. This
    // limit keeps every written page below it; data at or above it is refused.
    protectedFrom: 0x3c000,
    signature: [0x1e, 0x98, 0x01],
    bauds: [115200],
  },
};

export function isAvrBoardKind(kind: string): kind is AvrBoardKind {
  return kind in AVR_BOARDS;
}
