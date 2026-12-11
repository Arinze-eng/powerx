/**
 * Reads the merged ESP32 flash image the compile service returns (bootloader,
 * partition table and application at their flash offsets, trailing 0xFF cut)
 * and splits it into the three regions to write.
 *
 * Only those three regions are written. The NVS partition (WiFi credentials,
 * Preferences) and any other data partition are left as they are on the board.
 *
 * Every check runs before anything is sent to a board: a refused image never
 * reaches the reset.
 */
import { Esp32UploadError } from './errors';
import { ESP32_CHIPS, type Esp32Chip } from './boards';

export const ESP32_IMAGE_MAGIC = 0xe9;
export const MAX_ESP32_IMAGE_BYTES = 16 * 1024 * 1024;
export const PARTITION_TABLE_OFFSET = 0x8000;
export const PARTITION_TABLE_BYTES = 0xc00;
const HEADER_BYTES = 24;
const SEGMENT_HEADER_BYTES = 8;
const CHECKSUM_SEED = 0xef;
const PARTITION_MAGIC = 0x50aa;
const PARTITION_ENTRY_BYTES = 32;
const PARTITION_TYPE_APP = 0x00;
const PARTITION_SUBTYPE_FACTORY = 0x00;
const PARTITION_SUBTYPE_OTA_0 = 0x10;
/** The bootloader must fit before the partition table. */
const BOOTLOADER_LIMIT = PARTITION_TABLE_OFFSET;

export type Esp32PartName = 'bootloader' | 'partition table' | 'application';

export interface Esp32FlashPart {
  name: Esp32PartName;
  address: number;
  data: Uint8Array;
}

export interface PreparedEsp32Image {
  chip: Esp32Chip;
  parts: Esp32FlashPart[];
  bytes: number;
  /** Set when the bootloader was found at 0x1000 and is written to 0x0. */
  bootloaderRelocatedFrom: number | null;
}

function hex(value: number): string {
  return value.toString(16).toUpperCase();
}

function inputError(message: string): Esp32UploadError {
  return new Esp32UploadError('input', `${message} Nothing was written.`);
}

function u16(data: Uint8Array, at: number): number {
  return data[at] | (data[at + 1] << 8);
}

function u32(data: Uint8Array, at: number): number {
  return (data[at] | (data[at + 1] << 8) | (data[at + 2] << 16) | (data[at + 3] << 24)) >>> 0;
}

/** Whether a flash-format image header starts at `offset` (magic byte only). */
function hasImageHeader(data: Uint8Array, offset: number): boolean {
  return offset >= 0 && offset + HEADER_BYTES <= data.length && data[offset] === ESP32_IMAGE_MAGIC;
}

/** Offset of the image-header field that holds the flash size code. */
const HEADER_FLASH_SIZE_AT = 3;

/**
 * Flash size codes, from esptool's ESP_FLASH_SIZES.
 *
 * esp_image_header_t packs three nibbles into byte 2: flash_mode (high),
 * flash_size_freq (the two middle), and the low nibble in byte 3 is the
 * flash_size. The bootloader's RAM layout is fixed at board level (a classic
 * ESP32 always maps 4 MB), but S3 / C3 / C6 / H2 read this field and lay out
 * their heap and MMU from it. A wrong code there means a board that boots and
 * then has less (or more) usable RAM than the hardware has.
 */
const FLASH_SIZE_CODES: Record<number, number> = {
  0x0: 1 * 1024 * 1024,
  0x1: 2 * 1024 * 1024,
  0x2: 4 * 1024 * 1024,
  0x3: 8 * 1024 * 1024,
  0x4: 16 * 1024 * 1024,
  0x5: 32 * 1024 * 1024,
  0x6: 64 * 1024 * 1024,
  0x7: 128 * 1024 * 1024,
};

function flashSizeFromHeader(data: Uint8Array, offset: number): number | null {
  const code = data[offset + HEADER_FLASH_SIZE_AT] & 0x0f;
  return FLASH_SIZE_CODES[code] ?? null;
}

/**
 * Length of the image at `offset` and its chip id. Walks the segments and
 * checks the XOR checksum, so a cut or corrupt image is refused here. The
 * length includes the checksum block padding and the SHA-256 digest when the
 * header says one is appended.
 */
export function readImageAt(data: Uint8Array, offset: number, what: string): { chipId: number; length: number } {
  if (!hasImageHeader(data, offset)) {
    throw inputError(`No ${what} image at 0x${hex(offset)}.`);
  }
  const segments = data[offset + 1];
  if (segments === 0 || segments > 16) {
    throw inputError(`The ${what} image at 0x${hex(offset)} has a bad segment count (${segments}).`);
  }
  const chipId = u16(data, offset + 12);
  const hashAppended = data[offset + 23] === 1;
  let p = offset + HEADER_BYTES;
  let sum = CHECKSUM_SEED;
  for (let i = 0; i < segments; i++) {
    if (p + SEGMENT_HEADER_BYTES > data.length) throw inputError(`The ${what} image is cut short.`);
    const size = u32(data, p + 4);
    p += SEGMENT_HEADER_BYTES;
    if (size > data.length - p) throw inputError(`The ${what} image is cut short.`);
    for (let j = p; j < p + size; j++) sum ^= data[j];
    p += size;
  }
  // The checksum byte is the last byte of the 16-byte block that holds p
  // (esptool's alignFilePosition), measured from the start of this image.
  const relative = p - offset;
  const checksumAt = offset + relative + (15 - (relative % 16));
  let end = checksumAt + 1;
  if (hashAppended) end += 32;
  if (end > data.length || checksumAt >= data.length) throw inputError(`The ${what} image is cut short.`);
  if (data[checksumAt] !== (sum & 0xff)) {
    throw inputError(`The ${what} image fails its checksum; rebuild it.`);
  }
  return { chipId, length: end - offset };
}

function requireChip(what: string, chipId: number, chip: Esp32Chip): void {
  const expected = ESP32_CHIPS[chip].imageChipId;
  if (chipId !== expected) {
    throw inputError(`The ${what} is built for chip id ${chipId}, not ${chip} (${expected}). It is not a build for this board.`);
  }
}

/**
 * Refuse a bootloader whose flash-size header disagrees with the chip.
 *
 * The field is advisory on the classic ESP32, where the bootloader maps a fixed
 * 4 MB window, but the RISC-V parts and the S3 size their heap and MMU from it.
 * A build with the wrong code there produces a board that starts and then runs
 * with the wrong amount of RAM — the kind of failure nobody blames on the
 * flasher. A 0 code (an old build that left the field erased) is tolerated,
 * because esptool's own merge writes `detect` and lets the header stand.
 */
function requireFlashSize(what: string, data: Uint8Array, offset: number, chip: Esp32Chip): void {
  const code = data[offset + HEADER_FLASH_SIZE_AT] & 0x0f;
  const declared = flashSizeFromHeader(data, offset);
  const actual = ESP32_CHIPS[chip].flashBytes;
  // A 0 code is an erased field, not a claim about the hardware: esptool's own
  // merge writes "detect" and leaves whatever the build put there.
  if (code === 0 || declared === null || declared === actual) return;
  throw inputError(
    `The ${what} claims ${declared / (1024 * 1024)} MB of flash, but ${chip} has ${actual / (1024 * 1024)} MB. ` +
      'The build was made for a different board variant; rebuild it for this board.',
  );
}

interface PartitionEntry { type: number; subtype: number; offset: number; size: number }

function partitionEntries(table: Uint8Array): PartitionEntry[] {
  const entries: PartitionEntry[] = [];
  for (let at = 0; at + PARTITION_ENTRY_BYTES <= table.length; at += PARTITION_ENTRY_BYTES) {
    // Entries run until the first slot that is not a partition (0xEBEB end
    // marker or erased 0xFFFF).
    if (u16(table, at) !== PARTITION_MAGIC) break;
    entries.push({
      type: table[at + 2],
      subtype: table[at + 3],
      offset: u32(table, at + 4),
      size: u32(table, at + 8),
    });
  }
  return entries;
}

/**
 * The application partition the bootloader boots: factory, else ota_0. The
 * app is written where the table says, so a custom partition layout works too.
 */
function appPartition(entries: PartitionEntry[]): PartitionEntry | null {
  const app = entries.filter((e) => e.type === PARTITION_TYPE_APP);
  return app.find((e) => e.subtype === PARTITION_SUBTYPE_FACTORY)
    ?? app.find((e) => e.subtype === PARTITION_SUBTYPE_OTA_0)
    ?? null;
}

/**
 * Split a merged flash image into the bootloader, partition table and app
 * regions to write. Throws Esp32UploadError('input') when the image is not a
 * build for `chip`.
 */
export function prepareEsp32Image(image: Uint8Array, chip: Esp32Chip): PreparedEsp32Image {
  if (image.length === 0) throw inputError('The image is empty.');
  if (image.length > MAX_ESP32_IMAGE_BYTES) throw inputError('The image is larger than any ESP32 flash.');
  const spec = ESP32_CHIPS[chip];

  // Bootloader. The S3 and C3 backend build writes it at 0x1000; those chips
  // boot it from 0x0. Moving it there is the one relocation allowed, and only
  // when nothing sits at 0x0.
  let bootloaderSource = spec.bootloaderOffset;
  let bootloaderRelocatedFrom: number | null = null;
  if (spec.bootloaderOffset === 0 && !hasImageHeader(image, 0) && hasImageHeader(image, 0x1000)) {
    bootloaderSource = 0x1000;
    bootloaderRelocatedFrom = 0x1000;
  }
  if (!hasImageHeader(image, bootloaderSource)) {
    throw inputError(`No ${chip} bootloader at 0x${hex(spec.bootloaderOffset)}.`);
  }
  const bootloader = readImageAt(image, bootloaderSource, 'bootloader');
  requireChip('bootloader', bootloader.chipId, chip);
  requireFlashSize('bootloader', image, bootloaderSource, chip);
  if (bootloader.length > BOOTLOADER_LIMIT) throw inputError('The bootloader is larger than its flash region.');

  // Partition table: magic, then the app partition it names.
  if (image.length < PARTITION_TABLE_OFFSET + PARTITION_TABLE_BYTES) throw inputError('The image has no partition table.');
  const tableAt = PARTITION_TABLE_OFFSET;
  if (u16(image, tableAt) !== PARTITION_MAGIC) throw inputError('No partition table at 0x8000.');
  const table = image.slice(tableAt, tableAt + PARTITION_TABLE_BYTES);
  const app = appPartition(partitionEntries(table));
  if (!app) throw inputError('The partition table has no factory or ota_0 application partition.');
  if (app.offset < PARTITION_TABLE_OFFSET + PARTITION_TABLE_BYTES || app.offset >= image.length) {
    throw inputError(`The application partition at 0x${hex(app.offset)} is outside the image.`);
  }

  // Application image at its partition.
  const application = readImageAt(image, app.offset, 'application');
  requireChip('application', application.chipId, chip);
  if (application.length > app.size) throw inputError('The application is larger than its partition.');

  const parts: Esp32FlashPart[] = [
    { name: 'bootloader', address: spec.bootloaderOffset, data: image.slice(bootloaderSource, bootloaderSource + bootloader.length) },
    { name: 'partition table', address: tableAt, data: table },
    { name: 'application', address: app.offset, data: image.slice(app.offset, app.offset + application.length) },
  ];
  for (let i = 1; i < parts.length; i++) {
    const prev = parts[i - 1];
    if (prev.address + prev.data.length > parts[i].address) throw inputError('The flash regions overlap.');
  }
  const bytes = parts.reduce((sum, part) => sum + part.data.length, 0);
  return { chip, parts, bytes, bootloaderRelocatedFrom };
}
