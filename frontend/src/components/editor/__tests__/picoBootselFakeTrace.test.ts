// @vitest-environment jsdom
/**
 * Pico UF2 write against a FAKE BOOTSEL drive and a FAKE RP2040 flash model.
 *
 * Nothing here touched a real Pico. The bootloader model is written from the
 * validator's documented rules (512-byte blocks, 256-byte pages, the blockNo/16
 * erase grouping, whole 4 KiB sector erase). A pass shows the host, the writer
 * and the model agree. It does not show the real ROM, Chrome's File System
 * Access swap-file behaviour on the RPI-RP2 volume, or that the board boots.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PicoUploadDialog } from '../PicoUploadDialog';
import { NotBootselDriveError, Uf2DestinationExistsError, writeUf2BytesToDrive } from '../../../utils/uf2Download';

const FLASH_BASE = 0x10000000;
const SECTOR = 4096;
const PAGE = 256;
const FAMILY = 0xe48bff56;
const USER_MARK = 0xa5; // prior firmware / user data the image does not mention

// ---------- UF2 builder (independent of the validator's code) ----------
function uf2Block(address: number, blockNo: number, numBlocks: number, payload: Uint8Array): Uint8Array {
  const b = new Uint8Array(512);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x0a324655, true); v.setUint32(4, 0x9e5d5157, true);
  v.setUint32(8, 0x2000, true); v.setUint32(12, address, true);
  v.setUint32(16, PAGE, true); v.setUint32(20, blockNo, true); v.setUint32(24, numBlocks, true);
  v.setUint32(28, FAMILY, true); b.set(payload, 32); v.setUint32(508, 0x0ab16f30, true);
  return b;
}
const pagePayload = (seed: number) => Uint8Array.from({ length: PAGE }, (_, i) => (seed * 31 + i * 7 + 1) & 0xff);

/** Full sectors at the given base addresses. Block numbers 16*i..16*i+15 belong
 *  to sector i, so every erase group maps to one sector (what the validator
 *  requires). `order` shuffles the on-disk block order. */
function buildImage(sectors: number[], order: 'sequential' | 'reversed' = 'sequential') {
  const total = sectors.length * 16;
  const blocks: Uint8Array[] = [];
  const pages = new Map<number, Uint8Array>();
  sectors.forEach((base, i) => {
    for (let k = 0; k < 16; k++) {
      const address = base + k * PAGE;
      const payload = pagePayload(i * 16 + k + 1);
      pages.set(address, payload);
      blocks.push(uf2Block(address, i * 16 + k, total, payload));
    }
  });
  if (order === 'reversed') blocks.reverse();
  const bytes = new Uint8Array(blocks.length * 512);
  blocks.forEach((b, i) => bytes.set(b, i * 512));
  return { bytes, pages };
}

// ---------- Fake flash ----------
class FakeFlash {
  private sectors = new Map<number, Uint8Array>();
  private erased = new Set<number>();
  /** Every erase and program, in order, for trace assertions. */
  log: Array<{ op: 'erase' | 'program'; address: number }> = [];
  private sector(base: number): Uint8Array {
    let s = this.sectors.get(base);
    if (!s) { s = new Uint8Array(SECTOR).fill(USER_MARK); this.sectors.set(base, s); }
    return s;
  }
  read(address: number, length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
      const a = address + i;
      const base = a - (a % SECTOR);
      out[i] = this.sector(base)[a - base];
    }
    return out;
  }
  eraseSector(base: number) { this.sector(base).fill(0xff); this.erased.add(base); this.log.push({ op: 'erase', address: base }); }
  program(address: number, data: Uint8Array) {
    const base = address - (address % SECTOR);
    this.sector(base).set(data, address - base);
    this.log.push({ op: 'program', address });
  }
  /** Sectors the bootloader erased. Reads do not count. */
  touchedSectors(): number[] { return [...this.erased].sort((a, b) => a - b); }
}

/** The fake RP2040 ROM as the model: a block whose erase group is new erases its
 *  whole sector, then programs the page. Applied when the file is closed. */
function bootloaderApply(flash: FakeFlash, file: Uint8Array) {
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const erasedGroups = new Set<number>();
  for (let off = 0; off < file.byteLength; off += 512) {
    const address = v.getUint32(off + 12, true);
    const blockNo = v.getUint32(off + 20, true);
    const group = blockNo >> 4;
    if (!erasedGroups.has(group)) {
      erasedGroups.add(group);
      flash.eraseSector(address - (address % SECTOR));
    }
    flash.program(address, file.subarray(off + 32, off + 32 + PAGE));
  }
}

/** Expected flash for an image: touched sectors are 0xFF except the image's
 *  pages; untouched sectors keep USER_MARK. Computed without the model code. */
function expectedFlash(image: Map<number, Uint8Array>, sectorBases: number[]) {
  const sectors = new Map<number, Uint8Array>();
  for (const base of sectorBases) sectors.set(base, new Uint8Array(SECTOR).fill(0xff));
  for (const [address, data] of image) {
    const base = address - (address % SECTOR);
    sectors.get(base)!.set(data, address - base);
  }
  return sectors;
}

// ---------- Fake BOOTSEL drive with an operation trace ----------
type Op = { op: string; name?: string; bytes?: number; create?: boolean };
class FakeBootsel {
  trace: Op[] = [];
  /** Closed files, as the RP2040 ROM would see them. */
  files = new Map<string, Uint8Array>();
  /** Files opened for writing but not yet closed. */
  pending = new Set<string>();
  writeHang = false;
  failWrite = false;
  failClose: 'before-apply' | 'after-apply' | null = null;
  abortCalls = 0;
  readonly flash: FakeFlash;
  readonly name: string;
  readonly hasInfo: boolean;
  constructor(flash: FakeFlash, name = 'RPI-RP2', hasInfo = true, existing: string[] = []) {
    this.flash = flash; this.name = name; this.hasInfo = hasInfo;
    for (const n of existing) this.files.set(n, new Uint8Array(0));
  }
  asHandle() { return this as unknown as FileSystemDirectoryHandle; }
  async getFileHandle(name: string, opts?: { create?: boolean }) {
    this.trace.push({ op: 'getFileHandle', name, create: !!opts?.create });
    if (name === 'INFO_UF2.TXT' && this.hasInfo) return { name } as unknown as FileSystemFileHandle;
    if (this.files.has(name) || this.pending.has(name)) return { name } as unknown as FileSystemFileHandle;
    if (opts?.create) return { name, createWritable: () => this.createWritable(name) } as unknown as FileSystemFileHandle;
    throw new DOMException(`${name} not found`, 'NotFoundError');
  }
  createWritable(name: string) {
    this.trace.push({ op: 'createWritable', name });
    this.pending.add(name);
    let buffered = new Uint8Array(0);
    return Promise.resolve({
      write: async (data: ArrayBuffer) => {
        this.trace.push({ op: 'write', name, bytes: data.byteLength });
        if (this.writeHang) return new Promise<never>(() => {});
        if (this.failWrite) throw new Error('I/O error');
        buffered = new Uint8Array(data.slice(0));
      },
      close: async () => {
        this.trace.push({ op: 'close', name });
        this.pending.delete(name);
        if (this.failClose === 'before-apply') throw new Error('close failed');
        this.files.set(name, buffered);
        bootloaderApply(this.flash, buffered);
        if (this.failClose === 'after-apply') throw new Error('close failed after the board rebooted');
      },
      abort: async () => { this.trace.push({ op: 'abort', name }); this.abortCalls++; this.pending.delete(name); },
    });
  }
  opsAfterWrite(): string[] { return this.trace.map((t) => t.op); }
}

const freshFlash = () => new FakeFlash();

describe('Pico BOOTSEL fake drive: flash contents after a write', () => {
  it('erases exactly the touched sectors, programs the image, and leaves other flash intact', async () => {
    const flash = freshFlash();
    const sectors = [FLASH_BASE + 0x0000, FLASH_BASE + 0x5000, FLASH_BASE + 0x1f000];
    const { bytes, pages } = buildImage(sectors, 'reversed');
    const drive = new FakeBootsel(flash);
    await writeUf2BytesToDrive(drive.asHandle(), bytes, 'minis-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.uf2');

    const expected = expectedFlash(pages, sectors);
    for (const base of sectors) expect([...flash.read(base, SECTOR)]).toEqual([...expected.get(base)!]);
    // Sectors the image does not touch keep their prior content.
    for (const base of [FLASH_BASE + 0x1000, FLASH_BASE + 0x10000, FLASH_BASE + 0x1ff000]) {
      expect(flash.read(base, SECTOR).every((b) => b === USER_MARK)).toBe(true);
    }
    expect(flash.touchedSectors()).toEqual([...sectors].sort((a, b) => a - b));
    // One erase per touched sector, no erase of any other sector.
    const erases = flash.log.filter((e) => e.op === 'erase').map((e) => e.address).sort((a, b) => a - b);
    expect(erases).toEqual([...sectors].sort((a, b) => a - b));
  });

  it('shows the entire-sector erase: bytes outside the image pages in a touched sector are lost', async () => {
    const flash = freshFlash();
    const base = FLASH_BASE + 0x2000;
    // Only one page of the sector is in the image; the rest of the sector is erased.
    const one = uf2Block(base, 0, 1, pagePayload(9));
    const drive = new FakeBootsel(flash);
    await writeUf2BytesToDrive(drive.asHandle(), one, 'minis-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.uf2');
    const after = flash.read(base, SECTOR);
    expect([...after.subarray(0, PAGE)]).toEqual([...pagePayload(9)]);
    expect(after.subarray(PAGE).every((b) => b === 0xff)).toBe(true);
  });

  it('refuses an existing destination without opening, erasing or programming anything', async () => {
    const flash = freshFlash();
    const sectors = [FLASH_BASE + 0x3000];
    const { bytes } = buildImage(sectors);
    const drive = new FakeBootsel(flash, 'RPI-RP2', true, ['minis-cccccccccccccccccccccccccccccccc.uf2']);
    await expect(writeUf2BytesToDrive(drive.asHandle(), bytes, 'minis-cccccccccccccccccccccccccccccccc.uf2')).rejects.toBeInstanceOf(Uf2DestinationExistsError);
    expect(flash.log).toEqual([]);
    expect(drive.trace.some((t) => t.op === 'createWritable')).toBe(false);
  });
});

describe('Pico BOOTSEL fake drive: operation trace', () => {
  it('checks the marker, probes the destination, creates, writes the exact bytes once, then closes', async () => {
    const flash = freshFlash();
    const { bytes } = buildImage([FLASH_BASE]);
    const drive = new FakeBootsel(flash);
    await writeUf2BytesToDrive(drive.asHandle(), bytes, 'minis-dddddddddddddddddddddddddddddddd.uf2');
    expect(drive.trace.map((t) => t.op)).toEqual([
      'getFileHandle', // INFO_UF2.TXT
      'getFileHandle', // destination probe: NotFound
      'getFileHandle', // create
      'createWritable',
      'write',
      'close',
    ]);
    expect(drive.trace[0].name).toBe('INFO_UF2.TXT');
    const writes = drive.trace.filter((t) => t.op === 'write');
    expect(writes).toEqual([{ op: 'write', name: 'minis-dddddddddddddddddddddddddddddddd.uf2', bytes: bytes.byteLength }]);
  });

  it('refuses a folder without INFO_UF2.TXT and writes nothing', async () => {
    const flash = freshFlash();
    const drive = new FakeBootsel(flash, 'Documents', false);
    await expect(writeUf2BytesToDrive(drive.asHandle(), buildImage([FLASH_BASE]).bytes, 'minis-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.uf2')).rejects.toBeInstanceOf(NotBootselDriveError);
    expect(flash.log).toEqual([]);
    expect(drive.trace.some((t) => t.op === 'createWritable')).toBe(false);
  });

  it('snapshots the bytes before any await, so a later change to the caller array does not reach the file', async () => {
    const flash = freshFlash();
    const { bytes, pages } = buildImage([FLASH_BASE + 0x7000]);
    const original = new Uint8Array(bytes);
    const drive = new FakeBootsel(flash);
    const pending = writeUf2BytesToDrive(drive.asHandle(), bytes, 'minis-ffffffffffffffffffffffffffffffff.uf2');
    bytes.fill(0);
    await pending;
    const expected = expectedFlash(pages, [FLASH_BASE + 0x7000]);
    expect([...flash.read(FLASH_BASE + 0x7000, SECTOR)]).toEqual([...expected.get(FLASH_BASE + 0x7000)!]);
    expect([...drive.files.values()][0]).toEqual(original);
  });
});

describe('Pico BOOTSEL fake drive: failures never claim success', () => {
  it('a write error aborts, does not close, and leaves the flash untouched', async () => {
    const flash = freshFlash();
    const drive = new FakeBootsel(flash); drive.failWrite = true;
    await expect(writeUf2BytesToDrive(drive.asHandle(), buildImage([FLASH_BASE]).bytes, 'minis-11111111111111111111111111111111.uf2')).rejects.toThrow('may still be in progress');
    expect(drive.abortCalls).toBe(1);
    expect(drive.trace.some((t) => t.op === 'close')).toBe(false);
    expect(flash.log).toEqual([]);
  });

  it('a close error before the bootloader applies the file leaves flash untouched but is still reported as uncertain', async () => {
    const flash = freshFlash();
    const drive = new FakeBootsel(flash); drive.failClose = 'before-apply';
    await expect(writeUf2BytesToDrive(drive.asHandle(), buildImage([FLASH_BASE]).bytes, 'minis-22222222222222222222222222222222.uf2')).rejects.toThrow('could not be confirmed');
    expect(flash.log).toEqual([]);
  });

  it('a close error after the bootloader applied the file is reported as uncertain, never as success', async () => {
    const flash = freshFlash();
    const sectors = [FLASH_BASE + 0x9000];
    const { pages } = buildImage(sectors);
    const drive = new FakeBootsel(flash); drive.failClose = 'after-apply';
    await expect(writeUf2BytesToDrive(drive.asHandle(), buildImage(sectors).bytes, 'minis-33333333333333333333333333333333.uf2')).rejects.toThrow('could not be confirmed');
    // The flash did change: the message must not say it did not.
    const expected = expectedFlash(pages, sectors);
    expect([...flash.read(sectors[0], SECTOR)]).toEqual([...expected.get(sectors[0])!]);
  });

  it('a stalled write is bounded at 120 s, aborts, and reports the write as possibly in progress', async () => {
    vi.useFakeTimers();
    try {
      const flash = freshFlash();
      const drive = new FakeBootsel(flash); drive.writeHang = true;
      const pending = writeUf2BytesToDrive(drive.asHandle(), buildImage([FLASH_BASE]).bytes, 'minis-44444444444444444444444444444444.uf2');
      const outcome = pending.then(() => 'resolved', (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await outcome).toContain('may still be in progress');
      expect(drive.abortCalls).toBe(1);
      expect(flash.log).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});

// ---------- End to end: dialog -> real writer -> fake drive -> fake ROM ----------
describe('Pico upload dialog end to end against the fake drive', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('a file chosen in the dialog lands on the fake flash exactly as the image describes', async () => {
    const flash = freshFlash();
    const sectors = [FLASH_BASE + 0x4000, FLASH_BASE + 0x40000];
    const { bytes, pages } = buildImage(sectors, 'reversed');
    const drive = new FakeBootsel(flash, 'RPI-RP2');
    vi.stubGlobal('showDirectoryPicker', vi.fn().mockResolvedValue(drive.asHandle()));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);

    await act(async () => root.render(createElement(PicoUploadDialog, { onClose: () => {} })));
    const radio = host.querySelector<HTMLInputElement>('input[value="file"]')!;
    await act(async () => { radio.click(); });
    const select = host.querySelector('select')!;
    await act(async () => { select.value = 'raspberry-pi-pico'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const input = host.querySelector<HTMLInputElement>('#local-pico-uf2')!;
    const file = { name: 'blink.uf2', size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer };
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    const write = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Choose BOOTSEL folder'))!;
    await act(async () => { write.click(); });
    await vi.waitFor(() => expect(host.textContent).toContain('verify manually'));

    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0][0]).toContain('Selected folder name (full path hidden by browser): RPI-RP2');
    const expected = expectedFlash(pages, sectors);
    for (const base of sectors) expect([...flash.read(base, SECTOR)]).toEqual([...expected.get(base)!]);
    expect(flash.read(FLASH_BASE + 0x8000, SECTOR).every((b) => b === USER_MARK)).toBe(true);
    expect(flash.touchedSectors().length).toBe(2);
  });
});
