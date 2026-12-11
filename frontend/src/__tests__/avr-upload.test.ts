import { describe, expect, it } from 'vitest';
import { AvrUploadError, type AvrLink } from '../lib/avrUpload/avrLink';
import { AVR_BOARDS, type AvrBoardKind, type AvrBoardSpec } from '../lib/avrUpload/boards';
import { parseIntelHex, pagesToWrite } from '../lib/avrUpload/intelHex';
import { uploadAvrHex, type UploadInfo } from '../lib/avrUpload/uploadAvr';
import { WebSerialLink, type SerialPortLike } from '../lib/avrUpload/webSerialLink';

// ---- Intel HEX helpers -------------------------------------------------------

function record(type: number, address: number, data: number[]): string {
  const bytes = [data.length, (address >> 8) & 0xff, address & 0xff, type, ...data];
  const sum = bytes.reduce((a, b) => (a + b) & 0xff, 0);
  return ':' + [...bytes, (0x100 - sum) & 0xff].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

const EOF = ':00000001FF';

function toHex(program: Uint8Array, base = 0): string {
  const lines: string[] = [];
  for (let i = 0; i < program.length; i += 16) {
    lines.push(record(0x00, base + i, [...program.subarray(i, i + 16)]));
  }
  lines.push(EOF);
  return lines.join('\n');
}

const program = Uint8Array.from({ length: 300 }, (_, i) => (i * 7 + 3) & 0xff);

// ---- Simulated boards --------------------------------------------------------

interface SimBoard {
  spec: AvrBoardSpec;
  sig: number[];
  /** The only baud rate at which this board answers. */
  baud: number;
  /** Stop answering page writes (simulates the cable dropping mid-upload). */
  dropPages: boolean;
  loadWord: number;
  writes: Array<{ address: number; data: number[] }>;
  running: boolean;
}

type Handler = (bytes: Uint8Array) => number[] | null;

class FakeLink implements AvrLink {
  rx: number[] = [];
  closed = false;
  resets = 0;
  handler: Handler;

  constructor(handler: Handler) {
    this.handler = handler;
  }

  async write(bytes: Uint8Array): Promise<void> {
    const reply = this.handler(bytes);
    if (reply) this.rx.push(...reply);
  }
  async read(n: number): Promise<Uint8Array | null> {
    if (this.rx.length < n) return null;
    return Uint8Array.from(this.rx.splice(0, n));
  }
  drain(): void {
    this.rx.length = 0;
  }
  async resetBoard(): Promise<void> {
    this.resets++;
  }
  async sleep(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
  }
}

function v1Respond(board: SimBoard, b: Uint8Array): number[] | null {
  const ok = [0x14, 0x10];
  if (b.length === 2 && b[0] === 0x30 && b[1] === 0x20) return ok;
  if (b[0] === 0x50) return ok;
  if (b[0] === 0x75) return [0x14, ...board.sig, 0x10];
  if (b[0] === 0x55) {
    board.loadWord = b[1] | (b[2] << 8);
    return ok;
  }
  if (b[0] === 0x64) {
    if (board.dropPages) return null;
    const size = (b[1] << 8) | b[2];
    board.writes.push({ address: board.loadWord * 2, data: [...b.subarray(4, 4 + size)] });
    return ok;
  }
  // STK_READ_PAGE (0x74), which optiboot answers: INSYNC, the bytes, OK.
  if (b[0] === 0x74) {
    const size = (b[1] << 8) | b[2];
    const flash = flashFrom(board);
    const at = board.loadWord * 2;
    return [0x14, ...Array.from(flash.subarray(at, at + size)), 0x10];
  }
  if (b[0] === 0x51) {
    board.running = true;
    return ok;
  }
  return null;
}

function v2Frame(seq: number, body: number[]): number[] {
  const out = [0x1b, seq, (body.length >> 8) & 0xff, body.length & 0xff, 0x0e, ...body];
  let check = 0;
  for (const b of out) check ^= b;
  return [...out, check];
}

function v2Respond(board: SimBoard, b: Uint8Array): number[] | null {
  if (b[0] !== 0x1b || b[4] !== 0x0e) throw new Error('host sent a malformed frame');
  let check = 0;
  for (let i = 0; i < b.length - 1; i++) check ^= b[i];
  if (check !== b[b.length - 1]) throw new Error('host sent a bad checksum');
  const size = (b[2] << 8) | b[3];
  const body = b.subarray(5, 5 + size);
  const reply = (rb: number[]) => v2Frame(1, rb);
  switch (body[0]) {
    case 0x01:
      return reply([0x01, 0x00, 8, ...Array.from('AVRISP_2', (c) => c.charCodeAt(0))]);
    case 0x10:
      return reply([0x10, 0x00]);
    case 0x1b:
      return reply([0x1b, 0x00, board.sig[body[4]], 0x00]);
    case 0x06:
      board.loadWord = ((body[1] << 24) | (body[2] << 16) | (body[3] << 8) | body[4]) >>> 0;
      return reply([0x06, 0x00]);
    case 0x13: {
      if (board.dropPages) return null;
      const n = (body[1] << 8) | body[2];
      board.writes.push({ address: board.loadWord * 2, data: [...body.subarray(10, 10 + n)] });
      return reply([0x13, 0x00]);
    }
    // CMD_READ_FLASH_ISP (0x14): cmd, status, size hi, size lo, then the bytes.
    case 0x14: {
      const n = (body[1] << 8) | body[2];
      const flash = flashFrom(board);
      const at = board.loadWord * 2;
      return reply([0x14, 0x00, (n >> 8) & 0xff, n & 0xff, ...Array.from(flash.subarray(at, at + n))]);
    }
    case 0x11:
      board.running = true;
      return reply([0x11, 0x00]);
    default:
      return null;
  }
}

function makeBoard(kind: AvrBoardKind, opts: { sig?: number[]; baud?: number; dropPages?: boolean } = {}) {
  const spec = AVR_BOARDS[kind];
  const board: SimBoard = {
    spec,
    sig: opts.sig ?? [...spec.signature],
    baud: opts.baud ?? spec.bauds[0],
    dropPages: opts.dropPages ?? false,
    loadWord: 0,
    writes: [],
    running: false,
  };
  const links: FakeLink[] = [];
  const openedBauds: number[] = [];
  const openLink = async (baud: number): Promise<AvrLink> => {
    openedBauds.push(baud);
    const link = new FakeLink((bytes) => {
      if (board.baud !== baud) return null;
      return spec.protocol === 'stk500v2' ? v2Respond(board, bytes) : v1Respond(board, bytes);
    });
    links.push(link);
    return link;
  };
  return { board, links, openedBauds, openLink };
}

/** Rebuild the flash from the recorded page writes, 0xFF where nothing was written. */
function flashFrom(board: SimBoard): Uint8Array {
  const flash = new Uint8Array(board.spec.flashSize).fill(0xff);
  for (const w of board.writes) flash.set(w.data, w.address);
  return flash;
}

// ---- Tests -------------------------------------------------------------------

describe('Intel HEX parser', () => {
  const uno = AVR_BOARDS['arduino-uno'];
  const parse = (text: string) => parseIntelHex(text, uno.flashSize, uno.protectedFrom, uno.pageSize);

  it('parses a valid program and reports its end', () => {
    const image = parse(toHex(program));
    expect(image.dataEnd).toBe(300);
    expect(Array.from(image.data.subarray(0, 300))).toEqual(Array.from(program));
    // Only the pages the program needs are allocated, and the rest of the last
    // page is erased 0xFF, which is what the chip holds anyway.
    expect(image.data.length).toBe(3 * uno.pageSize);
    expect(image.data[300]).toBe(0xff);
    expect(pagesToWrite(image.dataEnd, uno.pageSize)).toBe(3);
  });

  it('rejects a record with a bad checksum', () => {
    const good = record(0x00, 0, [1, 2, 3]);
    const bad = good.slice(0, -2) + (good.slice(-2) === '00' ? '01' : '00');
    expect(() => parse(`${bad}\n${EOF}`)).toThrow(/checksum/);
  });

  it('rejects a file with no end-of-file record', () => {
    expect(() => parse(record(0x00, 0, [1, 2, 3]))).toThrow(/end-of-file/);
  });

  it('rejects data after the end-of-file record', () => {
    expect(() => parse(`${record(0x00, 0, [1])}\n${EOF}\n${record(0x00, 4, [2])}`)).toThrow(/after end-of-file/);
  });

  it('rejects data inside the bootloader area', () => {
    expect(() => parse(`${record(0x00, 0x7e00, [1])}\n${EOF}`)).toThrow(/bootloader area/);
  });

  it('rejects an empty program', () => {
    expect(() => parse(EOF)).toThrow(/no program data/);
  });

  it('rejects unsupported record types and bad characters', () => {
    expect(() => parse(`${record(0x09, 0, [0, 0, 0, 0])}\n${EOF}`)).toThrow(/unsupported record type/);
    expect(() => parse(`:0G000000FF\n${EOF}`)).toThrow(/not a valid Intel HEX/);
  });

  it('honours extended linear addresses for the Mega', () => {
    const mega = AVR_BOARDS['arduino-mega'];
    const image = parseIntelHex(`${record(0x04, 0, [0x00, 0x03])}\n${record(0x00, 0, [0xaa])}\n${EOF}`, mega.flashSize, mega.protectedFrom, mega.pageSize);
    expect(image.data[0x30000]).toBe(0xaa);
    expect(image.dataEnd).toBe(0x30001);
  });

  it('refuses Mega data at or above the bootloader limit', () => {
    const mega = AVR_BOARDS['arduino-mega'];
    // The shipped stk500boot_v2_mega2560.hex starts at 0x3E000, which is the
    // core's upload.maximum_size (253952). A byte at the boundary is refused.
    const text = `${record(0x04, 0, [0x00, 0x03])}\n${record(0x00, 0xe000, [1])}\n${EOF}`;
    expect(() => parseIntelHex(text, mega.flashSize, mega.protectedFrom, mega.pageSize)).toThrow(/bootloader area/);
  });

  it('still accepts Mega data just below the bootloader', () => {
    const mega = AVR_BOARDS['arduino-mega'];
    // 0x3DFFF is the last program byte; it must parse. This is the 8 KiB the
    // old 0x3C000 limit wrongly refused.
    const text = `${record(0x04, 0, [0x00, 0x03])}\n${record(0x00, 0xdff0, [0xaa])}\n${EOF}`;
    const image = parseIntelHex(text, mega.flashSize, mega.protectedFrom, mega.pageSize);
    expect(image.data[0x3dff0]).toBe(0xaa);
  });

  it('reserves 2 KiB on the Nano and only 512 B on the Uno', () => {
    const uno = AVR_BOARDS['arduino-uno'];
    const nano = AVR_BOARDS['arduino-nano'];
    // Uno BOOTSZ reserves 512 B (boot at 0x7E00); the Nano's 2 KiB fuses put it
    // at 0x7800, so the Nano actually has LESS program space despite the same
    // chip and bootloader hex. A byte at 0x7A00 fits the Uno and overruns the Nano.
    expect(uno.protectedFrom).toBe(0x7e00);
    expect(nano.protectedFrom).toBe(0x7800);
    expect(uno.flashSize - uno.protectedFrom).toBe(512);
    expect(nano.flashSize - nano.protectedFrom).toBe(2048);
    const text = `${record(0x00, 0x7a00, [0xaa])}\n${EOF}`;
    expect(parseIntelHex(text, uno.flashSize, uno.protectedFrom, uno.pageSize).data[0x7a00]).toBe(0xaa);
    expect(() => parseIntelHex(text, nano.flashSize, nano.protectedFrom, nano.pageSize)).toThrow(/bootloader area/);
  });

  it('matches the core upload.maximum_size for every AVR board', () => {
    // Values from ArduinoCore-avr boards.txt: 32256 / 30720 / 253952.
    expect(AVR_BOARDS['arduino-uno'].protectedFrom).toBe(32256);
    expect(AVR_BOARDS['arduino-nano'].protectedFrom).toBe(30720);
    expect(AVR_BOARDS['arduino-mega'].protectedFrom).toBe(253952);
  });

  it('allocates only the pages the program reaches', () => {
    // A sparse hex is what costs memory: a 300-byte program on the Mega used to
    // mean a 256 KiB Uint8Array up front. It now stops at the last page written.
    const mega = AVR_BOARDS['arduino-mega'];
    const image = parseIntelHex(`${record(0x00, 0x200, [0xaa])}\n${EOF}`, mega.flashSize, mega.protectedFrom, mega.pageSize);
    expect(image.dataEnd).toBe(0x201);
    // 0x201 is past the second page, so three pages are needed — not all 1024.
    expect(image.data.length).toBe(3 * mega.pageSize);
    expect(image.data[0x200]).toBe(0xaa);
    // Everything the program does not cover still reads as erased flash.
    expect(image.data[0]).toBe(0xff);
  });
});

describe('uploadAvrHex', () => {
  it('programs an Uno over STK500 v1 and starts the program', async () => {
    const sim = makeBoard('arduino-uno');
    const infos: UploadInfo[] = [];
    const result = await uploadAvrHex('arduino-uno', toHex(program), {
      openLink: sim.openLink,
      confirm: async (info) => { infos.push(info); return true; },
    });
    expect(result).toEqual({ baud: 115200, pages: 3, bytes: 300, verified: true });
    expect(infos).toEqual([{ board: 'arduino-uno', label: 'Arduino Uno', pages: 3, bytes: 300 }]);
    expect(sim.board.writes.map((w) => w.address)).toEqual([0, 128, 256]);
    expect(sim.board.writes.every((w) => w.data.length === 128)).toBe(true);
    expect(Array.from(flashFrom(sim.board).subarray(0, 300))).toEqual(Array.from(program));
    expect(sim.board.running).toBe(true);
    expect(sim.links[0].resets).toBe(1);
    expect(sim.links[0].closed).toBe(true);
  });

  it('programs a Mega over STK500 v2 in 256-byte pages', async () => {
    const sim = makeBoard('arduino-mega');
    const result = await uploadAvrHex('arduino-mega', toHex(program), {
      openLink: sim.openLink,
      confirm: async () => true,
    });
    expect(result).toEqual({ baud: 115200, pages: 2, bytes: 300, verified: true });
    expect(sim.board.writes.map((w) => w.address)).toEqual([0, 256]);
    expect(sim.board.writes.every((w) => w.data.length === 256)).toBe(true);
    expect(Array.from(flashFrom(sim.board).subarray(0, 300))).toEqual(Array.from(program));
    expect(sim.board.running).toBe(true);
  });

  it('refuses a board whose signature does not match, before any write', async () => {
    const sim = makeBoard('arduino-uno', { sig: [0x1e, 0x98, 0x01] });
    const error = await uploadAvrHex('arduino-uno', toHex(program), {
      openLink: sim.openLink,
      confirm: async () => true,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AvrUploadError);
    expect((error as AvrUploadError).kind).toBe('signature');
    expect((error as AvrUploadError).written).toBe(false);
    expect(sim.board.writes).toEqual([]);
  });

  it('refuses a Mega signature mismatch with nothing written', async () => {
    const sim = makeBoard('arduino-mega', { sig: [0x1e, 0x95, 0x0f] });
    const error = await uploadAvrHex('arduino-mega', toHex(program), { openLink: sim.openLink, confirm: async () => true })
      .catch((e: unknown) => e);
    expect((error as AvrUploadError).kind).toBe('signature');
    expect(sim.board.writes).toEqual([]);
  });

  it('writes nothing when the user declines at the final prompt', async () => {
    const sim = makeBoard('arduino-uno');
    const error = await uploadAvrHex('arduino-uno', toHex(program), { openLink: sim.openLink, confirm: async () => false })
      .catch((e: unknown) => e);
    expect((error as AvrUploadError).kind).toBe('cancelled');
    expect((error as AvrUploadError).written).toBe(false);
    // Never reset: the board was not touched at all.
    expect(sim.links).toHaveLength(0);
    expect(sim.board.writes).toEqual([]);
    expect(sim.board.running).toBe(false);
  });

  it('falls back to 57600 for a Nano whose bootloader is the older one', async () => {
    const sim = makeBoard('arduino-nano', { baud: 57600 });
    const result = await uploadAvrHex('arduino-nano', toHex(program), { openLink: sim.openLink, confirm: async () => true });
    expect(result).toEqual({ baud: 57600, pages: 3, bytes: 300, verified: true });
    expect(sim.openedBauds).toEqual([115200, 57600]);
    expect(sim.links[0].closed).toBe(true);
    expect(Array.from(flashFrom(sim.board).subarray(0, 300))).toEqual(Array.from(program));
  });

  it('does not fall back to another baud once a write has started', async () => {
    const sim = makeBoard('arduino-nano', { baud: 115200, dropPages: true });
    const error = await uploadAvrHex('arduino-nano', toHex(program), { openLink: sim.openLink, confirm: async () => true })
      .catch((e: unknown) => e);
    expect((error as AvrUploadError).written).toBe(true);
    expect(sim.openedBauds).toEqual([115200]);
  });

  it('reports a sync failure with nothing written when no baud answers', async () => {
    const sim = makeBoard('arduino-nano', { baud: 9600 });
    const error = await uploadAvrHex('arduino-nano', toHex(program), { openLink: sim.openLink, confirm: async () => true })
      .catch((e: unknown) => e);
    expect((error as AvrUploadError).kind).toBe('sync');
    expect((error as AvrUploadError).written).toBe(false);
    expect(sim.openedBauds).toEqual([115200, 57600]);
    expect(sim.board.writes).toEqual([]);
  });

  it('validates the HEX before opening the port', async () => {
    const sim = makeBoard('arduino-uno');
    await expect(uploadAvrHex('arduino-uno', record(0x00, 0, [1]), { openLink: sim.openLink, confirm: async () => true }))
      .rejects.toThrow(/end-of-file/);
    expect(sim.openedBauds).toEqual([]);
  });
});

describe('WebSerialLink', () => {
  it('keeps bytes that arrive before a read times out', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    const written: Uint8Array[] = [];
    const writable = new WritableStream<Uint8Array>({ write(chunk) { written.push(chunk); } });
    const port: SerialPortLike = {
      readable,
      writable,
      open: async () => undefined,
      close: async () => undefined,
      setSignals: async () => undefined,
    };
    const link = await WebSerialLink.open(port, 115200);
    controller.enqueue(Uint8Array.of(1, 2));
    expect(await link.read(4, 30)).toBeNull();
    controller.enqueue(Uint8Array.of(3, 4));
    expect(await link.read(4, 500)).toEqual(Uint8Array.of(1, 2, 3, 4));
    await link.write(Uint8Array.of(9));
    expect(written).toEqual([Uint8Array.of(9)]);
    await link.close();
  });
});

describe('WebSerialLink reset and open', () => {
  it('pulses DTR low-high-low with RTS low around the reset', async () => {
    const calls: Array<{ dtr?: boolean; rts?: boolean }> = [];
    const port: SerialPortLike = {
      readable: new ReadableStream<Uint8Array>(),
      writable: new WritableStream<Uint8Array>(),
      open: async () => undefined,
      close: async () => undefined,
      setSignals: async (signals) => {
        calls.push({ dtr: signals.dataTerminalReady, rts: signals.requestToSend });
      },
    };
    const link = await WebSerialLink.open(port, 115200);
    await link.resetBoard();
    expect(calls).toEqual([
      { dtr: false, rts: false },
      { dtr: true, rts: undefined },
      { dtr: false, rts: undefined },
    ]);
    await link.close();
  });

  it('closes the port when the streams are missing', async () => {
    let closed = 0;
    const port: SerialPortLike = {
      readable: null,
      writable: null,
      open: async () => undefined,
      close: async () => {
        closed++;
      },
      setSignals: async () => undefined,
    };
    await expect(WebSerialLink.open(port, 115200)).rejects.toMatchObject({ kind: 'input' });
    expect(closed).toBe(1);
  });
});
