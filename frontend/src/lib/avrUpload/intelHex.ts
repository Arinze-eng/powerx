/**
 * Strict Intel HEX parser for AVR flash images. Anything it does not
 * understand is an error: a malformed or partly-wrong image must never reach
 * the board.
 */
import { AvrUploadError } from './avrLink';

export interface FlashImage {
  /**
   * Flash contents, 0xFF where the program has no data. Only as long as the
   * program needs: `dataEnd` rounded up to a page boundary. AVR hex files are
   * dense from address 0, but a sparse one (a bootloader image, a hand-edited
   * file with a high record) would otherwise cost a full 256 KiB allocation on
   * the Mega for a few hundred bytes of data.
   */
  data: Uint8Array;
  /** One past the highest programmed byte address. */
  dataEnd: number;
}

const HEX_LINE = /^[0-9A-Fa-f]*$/;

export function parseIntelHex(
  text: string,
  flashSize: number,
  protectedFrom: number,
  pageSize = 1,
): FlashImage {
  const chunks: Array<{ at: number; bytes: Uint8Array }> = [];
  let base = 0;
  let dataEnd = 0;
  let sawEof = false;
  let bytes = 0;

  // Never allocate more than the program can fill: the largest AVR in this app
  // is the Mega's 256 KiB, and even that is only worth allocating when the hex
  // actually reaches that far.
  const page = Math.max(1, pageSize);
  const allocation = (end: number) => Math.min(flashSize, Math.ceil(end / page) * page);

  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    const where = `line ${index + 1}`;
    if (sawEof) throw new AvrUploadError('input', `Data after end-of-file record at ${where}.`);
    if (line[0] !== ':') throw new AvrUploadError('input', `${where} does not start with ':'.`);
    const hex = line.slice(1);
    if (hex.length < 10 || !HEX_LINE.test(hex) || hex.length % 2 !== 0) {
      throw new AvrUploadError('input', `${where} is not a valid Intel HEX record.`);
    }
    const record = Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.substr(i * 2, 2), 16));
    const count = record[0];
    if (record.length !== count + 5) throw new AvrUploadError('input', `${where} has the wrong length.`);
    let sum = 0;
    for (const b of record) sum = (sum + b) & 0xff;
    if (sum !== 0) throw new AvrUploadError('input', `${where} fails its checksum.`);
    const address = (record[1] << 8) | record[2];
    const type = record[3];
    const payload = record.subarray(4, 4 + count);
    switch (type) {
      case 0x00: {
        if (count === 0) throw new AvrUploadError('input', `${where} is an empty data record.`);
        for (let i = 0; i < count; i++) {
          const byteAddress = base + address + i;
          if (byteAddress >= protectedFrom) {
            throw new AvrUploadError(
              'input',
              `${where} writes to 0x${byteAddress.toString(16)}, inside the bootloader area (from 0x${protectedFrom.toString(16)}).`,
            );
          }
          if (byteAddress >= flashSize) {
            throw new AvrUploadError('input', `${where} writes past the end of flash (0x${flashSize.toString(16)}).`);
          }
        }
        chunks.push({ at: base + address, bytes: Uint8Array.from(payload) });
        bytes += count;
        dataEnd = Math.max(dataEnd, base + address + count);
        break;
      }
      case 0x01:
        if (count !== 0) throw new AvrUploadError('input', `${where} has a malformed end-of-file record.`);
        sawEof = true;
        break;
      case 0x02:
        if (count !== 2) throw new AvrUploadError('input', `${where} has a malformed segment record.`);
        base = ((payload[0] << 8) | payload[1]) << 4;
        break;
      case 0x04:
        if (count !== 2) throw new AvrUploadError('input', `${where} has a malformed linear address record.`);
        base = ((payload[0] << 8) | payload[1]) << 16;
        break;
      case 0x03:
      case 0x05:
        // Start-address records do not change what gets programmed.
        if (count !== 4) throw new AvrUploadError('input', `${where} has a malformed start address record.`);
        break;
      default:
        throw new AvrUploadError('input', `${where} has unsupported record type 0x${type.toString(16).padStart(2, '0')}.`);
    }
  }
  if (!sawEof) throw new AvrUploadError('input', 'The HEX file has no end-of-file record; it may be truncated.');
  if (bytes === 0) throw new AvrUploadError('input', 'The HEX file contains no program data.');

  // Erased flash reads 0xFF, and the protocols send whole pages from address 0
  // upward, so gaps inside the program are filled with 0xFF here. Records
  // later in the file win, which is what a linker emitting an overlap expects.
  const data = new Uint8Array(allocation(dataEnd)).fill(0xff);
  for (const chunk of chunks) data.set(chunk.bytes, chunk.at);
  return { data, dataEnd };
}

/** Number of pages from address 0 up to the last programmed byte. */
export function pagesToWrite(dataEnd: number, pageSize: number): number {
  return Math.ceil(dataEnd / pageSize);
}