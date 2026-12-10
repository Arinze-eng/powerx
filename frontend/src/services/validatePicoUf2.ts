/**
 * Conservative RP2040 Pico/Pico W flash-UF2 validation, not firmware authentication.
 *
 * UF2: https://github.com/microsoft/uf2 (512-byte blocks, little endian).
 * RP2040 ROM: https://github.com/raspberrypi/pico-bootrom-rp2040/blob/master/bootrom/virtual_disk.c
 * RP2040-E14: https://datasheets.raspberrypi.com/rp2040/rp2040-datasheet.pdf
 *
 * This intentionally rejects RAM images, mixed-family files, extensions, and
 * otherwise valid UF2 variants the ROM may accept. It is limited to the 2 MiB
 * flash fitted to the original Pico and Pico W, not other RP2040 boards.
 */
export type PicoUf2Board = 'raspberry-pi-pico' | 'pi-pico-w';

const BLOCK_SIZE = 512;
const PAGE_SIZE = 256;
const SECTOR_SIZE = 4096;
const FLASH_START = 0x10000000;
const FLASH_END = 0x10200000; // exclusive, original Pico/Pico W physical flash
const FAMILY_ID = 0xe48bff56;
const FAMILY_FLAG = 0x2000;
/** Check File.size before reading it into memory as well as checking bytes here. */
export const MAX_PICO_UF2_BYTES = ((FLASH_END - FLASH_START) / PAGE_SIZE) * BLOCK_SIZE;

export type PicoUf2Validation =
  | { ok: false; error: string }
  | {
      ok: true;
      /** Private snapshot: write exactly these bytes, without modifying them. */
      bytes: Uint8Array;
      /** Fixed safe destination name; never use the user's original filename. */
      fileName: 'firmware.uf2';
      blockCount: number;
      minAddress: number;
      maxAddressExclusive: number;
    };

/**
 * Call only after explicit user selection; this does not select or write a drive.
 * The caller must verify the intended board/BOOTSEL drive and obtain explicit
 * confirmation before writing. RP2040 family ID cannot distinguish Pico from
 * Pico W or prove that firmware is appropriate, safe, authentic, or bootable.
 * Flashing erases entire 4 KiB sectors, including bytes not in the file.
 */
export function validatePicoUf2(bytes: Uint8Array, board: PicoUf2Board): PicoUf2Validation {
  const fail = (error: string): PicoUf2Validation => ({ ok: false, error });
  if (board !== 'raspberry-pi-pico' && board !== 'pi-pico-w') {
    return fail('Only the original RP2040 Pico and Pico W are supported.');
  }
  if (!(bytes instanceof Uint8Array)) return fail('Expected a Uint8Array.');
  if (typeof SharedArrayBuffer !== 'undefined' && bytes.buffer instanceof SharedArrayBuffer) {
    return fail('Shared memory is not supported.');
  }
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_PICO_UF2_BYTES ||
    bytes.byteLength % BLOCK_SIZE !== 0
  ) {
    return fail('UF2 size must be a non-empty, bounded multiple of 512 bytes.');
  }

  // Validate a snapshot so mutations of the caller's array cannot change what
  // was validated. The consumer must retain and write this exact snapshot.
  const snapshot = new Uint8Array(bytes);
  const view = new DataView(snapshot.buffer);
  const count = snapshot.byteLength / BLOCK_SIZE;
  const numbers = new Uint8Array(count);
  const pages = new Set<number>();
  const groupToSector = new Map<number, number>();
  const sectorToGroup = new Map<number, number>();
  let minAddress = FLASH_END;
  let maxAddressExclusive = FLASH_START;

  for (let offset = 0; offset < snapshot.byteLength; offset += BLOCK_SIZE) {
    const word = (at: number) => view.getUint32(offset + at, true);
    if (word(0) !== 0x0a324655 || word(4) !== 0x9e5d5157 || word(508) !== 0x0ab16f30) {
      return fail('Invalid UF2 block magic.');
    }
    if (word(8) !== FAMILY_FLAG || word(28) !== FAMILY_ID) {
      return fail('Unsupported flags or non-RP2040 family ID.');
    }
    if (word(16) !== PAGE_SIZE) return fail('RP2040 flash payload must be 256 bytes.');
    const address = word(12);
    if (address < FLASH_START || address + PAGE_SIZE > FLASH_END || address % PAGE_SIZE !== 0) {
      return fail('Flash address is out of range or not page-aligned.');
    }
    const number = word(20);
    if (word(24) !== count || number >= count || numbers[number]) {
      return fail('Inconsistent block count or duplicate/out-of-range block number.');
    }
    numbers[number] = 1;
    if (pages.has(address)) return fail('Overlapping flash pages.');
    pages.add(address);

    // ROM tracks erased sectors by blockNo / 16, not by target address.
    // Ensure a one-to-one mapping even when USB writes arrive out of order;
    // otherwise a sector may not be erased or may be erased a second time.
    const group = Math.floor(number / (SECTOR_SIZE / PAGE_SIZE));
    const sector = Math.floor((address - FLASH_START) / SECTOR_SIZE);
    if (
      (groupToSector.has(group) && groupToSector.get(group) !== sector) ||
      (sectorToGroup.has(sector) && sectorToGroup.get(sector) !== group)
    ) {
      return fail('Block numbering is unsafe for RP2040 sector erase (RP2040-E14).');
    }
    groupToSector.set(group, sector);
    sectorToGroup.set(sector, group);
    minAddress = Math.min(minAddress, address);
    maxAddressExclusive = Math.max(maxAddressExclusive, address + PAGE_SIZE);
  }

  return {
    ok: true,
    bytes: snapshot,
    fileName: 'firmware.uf2',
    blockCount: count,
    minAddress,
    maxAddressExclusive,
  };
}
