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

/*
 * protectedFrom is NOT one number shared by the 328P boards: the boot section
 * size comes from each board's BOOTSZ fuses, so the limit differs even though
 * Uno and Nano flash the same chip with the same 512-byte Optiboot hex.
 *
 *   Uno   high fuse 0xDE -> BOOTSZ=11 -> 256 words = 512 B  -> boot at 0x7E00
 *   Nano  high fuse 0xDA -> BOOTSZ=01 -> 1024 words = 2048 B -> boot at 0x7800
 *   Mega  stk500boot hex starts at 0x3E000
 *
 * These equal the core's own upload.maximum_size (boards.txt: 32256 / 30720 /
 * 253952). Using the Uno's 0x7E00 for the Nano would let a sketch run 1.5 KiB
 * into the Nano's boot section: the SPM write is blocked by the fuse setting,
 * so the image would silently fail at the top instead of being refused here.
 */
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
    // Nano BOOTSZ reserves 2 KiB, not the Uno's 512 B (see the note above).
    protectedFrom: 0x7800,
    signature: [0x1e, 0x95, 0x0f],
    // Newer Nanos use the 115200 Optiboot; many clones shipped the older 57600 one.
    bauds: [115200, 57600],
  },
  'arduino-mega': {
    label: 'Arduino Mega 2560',
    protocol: 'stk500v2',
    flashSize: 256 * 1024,
    pageSize: 256,
    // The shipped stk500boot_v2_mega2560 hex occupies 0x3E000-0x3FD1E, so the
    // program may use everything below 0x3E000 (253952 bytes, as boards.txt).
    protectedFrom: 0x3e000,
    signature: [0x1e, 0x98, 0x01],
    bauds: [115200],
  },
};

export function isAvrBoardKind(kind: string): kind is AvrBoardKind {
  return kind in AVR_BOARDS;
}

/** ATmega part a bootloader signature identifies, regardless of board name. */
export type AvrChip = 'atmega328p' | 'atmega2560';

const CHIP_SIGNATURES: ReadonlyArray<{ chip: AvrChip; signature: readonly [number, number, number] }> = [
  { chip: 'atmega328p', signature: [0x1e, 0x95, 0x0f] },
  { chip: 'atmega2560', signature: [0x1e, 0x98, 0x01] },
];

const CHIP_LABELS: Record<AvrChip, string> = {
  atmega328p: 'ATmega328P',
  atmega2560: 'ATmega2560',
};

export function chipLabel(chip: AvrChip): string {
  return CHIP_LABELS[chip];
}

/** The chip a bootloader signature belongs to, or null for an unknown one. */
export function chipForSignature(signature: ArrayLike<number>): AvrChip | null {
  if (signature.length < 3) return null;
  const found = CHIP_SIGNATURES.find(
    (entry) =>
      entry.signature[0] === signature[0] &&
      entry.signature[1] === signature[1] &&
      entry.signature[2] === signature[2],
  );
  return found?.chip ?? null;
}

/**
 * Boards a chip signature can be. An ATmega328P answers the same for an Uno
 * and a Nano: only the USB ids (or the user) tell those apart. ATmega2560 is
 * the Mega alone, so that one is decided by the chip.
 */
export function boardsForChip(chip: AvrChip): AvrBoardKind[] {
  if (chip === 'atmega2560') return ['arduino-mega'];
  return ['arduino-uno', 'arduino-nano'];
}

/** "1e 95 0f" — the signature as the log lines show it. */
export function formatSignature(signature: ArrayLike<number>): string {
  return Array.from(signature, (b) => b.toString(16).padStart(2, '0')).join(' ');
}