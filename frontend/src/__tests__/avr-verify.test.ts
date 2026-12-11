/**
 * The readback that follows every write, and the port handover the dialogs do
 * before opening.
 *
 * Both exist because the browser is not the desktop: avrdude opens its own
 * port and verifies as a matter of course, while a web page has to reuse the
 * one session it was granted. These tests pin the behaviour that makes that
 * safe — a mismatch is reported with its address, a too-large image is skipped
 * on purpose, and a port is only closed when the page really holds it.
 */
import { describe, expect, it, vi } from 'vitest';
import { AvrUploadError, type FlashReader } from '../lib/avrUpload/avrLink';
import { releasePort, type SerialWithPorts } from '../lib/avrUpload/grantedPort';
import { VERIFY_BYTE_BUDGET, verifyFlash } from '../lib/avrUpload/verify';
import type { SerialPortLike } from '../lib/avrUpload/webSerialLink';

function readerOf(flash: Uint8Array, opts: { failAt?: number } = {}): FlashReader {
  return {
    async readFlash(address, count) {
      if (opts.failAt !== undefined && address >= opts.failAt) {
        throw new Error('the board stopped answering');
      }
      return flash.slice(address, address + count);
    },
  };
}

describe('verifyFlash', () => {
  const image = Uint8Array.from({ length: 512 }, (_, i) => (i * 3 + 7) & 0xff);

  it('passes when the board reads back exactly what was sent', async () => {
    const result = await verifyFlash(readerOf(image.slice()), image, image.length, { chunkSize: 128 });
    expect(result).toEqual({ ran: true, bytes: 512, mismatchAt: null });
  });

  it('reports the first byte that differs, with its address', async () => {
    const board = image.slice();
    board[301] = board[301] === 0x00 ? 0x01 : 0x00;
    const error = await verifyFlash(readerOf(board), image, image.length, { chunkSize: 128 }).catch((e) => e);
    expect(error).toBeInstanceOf(AvrUploadError);
    expect(error.kind).toBe('verify');
    // Address in decimal-as-hex is what the message shows the user.
    expect(error.message).toContain('0x12d');
    // A wrong program on the board is worse than a failed upload: retry it.
    expect(error.written).toBe(true);
  });

  it('treats a read failure as a failed verification, not a clean upload', async () => {
    const error = await verifyFlash(readerOf(image.slice(), { failAt: 128 }), image, image.length, {
      chunkSize: 128,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(AvrUploadError);
    expect(error.kind).toBe('verify');
    expect(error.written).toBe(true);
  });

  it('skips the readback for an image above the budget unless forced', async () => {
    const big = new Uint8Array(VERIFY_BYTE_BUDGET + 128);
    const spy = vi.fn(async (address: number, count: number) => big.slice(address, address + count));
    const skipped = await verifyFlash({ readFlash: spy }, big, big.length);
    expect(skipped.ran).toBe(false);
    expect(spy).not.toHaveBeenCalled();

    const forced = await verifyFlash({ readFlash: spy }, big, big.length, { force: true, chunkSize: 1024 });
    expect(forced.ran).toBe(true);
    expect(spy).toHaveBeenCalled();
  });
});

/** A port stub the page may open, or may not. */
function port(usbVendorId?: number, usbProductId?: number) {
  const close = vi.fn(async () => undefined);
  return {
    close,
    readable: null,
    writable: null,
    open: vi.fn(async () => undefined),
    setSignals: vi.fn(async () => undefined),
    getInfo: () => ({ usbVendorId, usbProductId }),
  } as unknown as SerialPortLike & { close: ReturnType<typeof vi.fn> };
}

function serialGranting(ports: SerialPortLike[]): SerialWithPorts {
  return {
    requestPort: async () => ports[0],
    getPorts: async () => ports,
  } as unknown as SerialWithPorts;
}

describe('releasePort', () => {
  it('closes a port this page still holds, so open() cannot fail on it', async () => {
    const held = port(0x2341, 0x0043);
    await releasePort(serialGranting([held]), held);
    expect(held.close).toHaveBeenCalled();
  });

  it('leaves a port alone when the page was never granted it', async () => {
    // Another tab holds it: closing here would be both futile and rude.
    const other = port(0x2341, 0x0043);
    await releasePort(serialGranting([]), other);
    expect(other.close).not.toHaveBeenCalled();
  });

  it('does not throw when closing fails, which it does for a closed port', async () => {
    const held = port();
    (held.close as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new DOMException('The port is not open.', 'InvalidStateError'),
    );
    await expect(releasePort(serialGranting([held]), held)).resolves.toBeUndefined();
  });
});