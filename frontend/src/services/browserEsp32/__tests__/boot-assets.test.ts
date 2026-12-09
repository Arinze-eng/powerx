// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mergeFlashImage } from '../image';

const bootDir = join(__dirname, '..', 'boot');
const BOOT_SHA256 = '1294edb6fcd0721b55aec788eaf6b8ff41d766dd2e5b4e0df4522205ae259939';
const PARTS_SHA256 = 'aaae2888c5a6a348004b5b436f47abb25ae32e72d9003902955a998eda723edd';

const read = (name: string) => new Uint8Array(readFileSync(join(bootDir, name)));
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('vendored Arduino-ESP32 3.1.1 boot assets', () => {
  it('match the pinned SHA-256 digests and sizes in PROVENANCE.md', () => {
    const boot = read('bootloader_dio_40m.arduino-3.1.1.bin');
    const parts = read('huge_app.arduino-3.1.1.bin');
    expect(boot.length).toBe(23440);
    expect(sha(boot)).toBe(BOOT_SHA256);
    expect(parts.length).toBe(3072);
    expect(sha(parts)).toBe(PARTS_SHA256);
  });

  it('bootloader header is classic ESP32, DIO, 40 MHz, 4 MB', () => {
    const boot = read('bootloader_dio_40m.arduino-3.1.1.bin');
    expect(boot[0]).toBe(0xe9);
    expect(boot[2]).toBe(2); // DIO
    expect(boot[3]).toBe(0x20); // 4 MB, 40 MHz
    expect(boot[12]).toBe(0);
    expect(boot[13]).toBe(0);
  });

  it('partition table is the huge_app layout with an OTA app slot at 0x10000', () => {
    const parts = read('huge_app.arduino-3.1.1.bin');
    const view = new DataView(parts.buffer, parts.byteOffset, parts.byteLength);
    expect(view.getUint16(0, true)).toBe(0x50aa);
    const entries: { start: number; length: number; type: number; subtype: number }[] = [];
    for (let pos = 0; pos + 32 <= parts.length; pos += 32) {
      if (view.getUint16(pos, true) !== 0x50aa) break;
      entries.push({
        type: parts[pos + 2],
        subtype: parts[pos + 3],
        start: view.getUint32(pos + 4, true),
        length: view.getUint32(pos + 8, true),
      });
    }
    const app0 = entries.find((e) => e.type === 0 && e.start === 0x10000);
    expect(app0).toBeDefined();
    expect(app0!.subtype).toBe(0x10); // ota_0
    expect(app0!.length).toBe(0x300000);
  });

  it('merges with a compatible app header into a 4 MB flash image at the fixed offsets', () => {
    const boot = read('bootloader_dio_40m.arduino-3.1.1.bin');
    const parts = read('huge_app.arduino-3.1.1.bin');
    const app = new Uint8Array(24);
    app[0] = 0xe9;
    app[2] = 2;
    app[3] = 0x20;
    const image = mergeFlashImage(boot, parts, app);
    expect(image.length).toBe(4 * 1024 * 1024);
    expect(image.slice(0x1000, 0x1000 + boot.length)).toEqual(boot);
    expect(image.slice(0x8000, 0x8000 + parts.length)).toEqual(parts);
  });
});
