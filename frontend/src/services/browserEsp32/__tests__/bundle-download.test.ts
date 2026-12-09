// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  digest: '' as string,
  get: vi.fn(),
  open: vi.fn(),
}));
vi.mock('../vendor/js-sha256.js', () => ({
  default: { create: () => ({ update: () => {}, hex: () => mock.digest }) },
}));
vi.mock('../archiveValidation', () => ({ validateArchive: vi.fn() }));
vi.mock('axios', () => ({ default: { get: mock.get, isAxiosError: () => false } }));
vi.mock('../archiveImporter', async (orig) => ({
  ...(await orig<typeof import('../archiveImporter')>()),
  openVerifiedExperimentalArchive: mock.open,
}));

import { ARCHIVE_BYTES, ARCHIVE_SHA256 } from '../archiveImporter';
import { downloadExperimentalBundle, fetchBundleTicket, type BundleTicket } from '../bundleDownload';

const MB = 1024 * 1024;
const good: BundleTicket = {
  url: 'https://example.r2.cloudflarestorage.com/minis/esp32wasm.tar?X-Amz-Signature=abc',
  sha256: ARCHIVE_SHA256,
  sizeBytes: ARCHIVE_BYTES,
  expiresInSeconds: 300,
};

function bodyOf(totalBytes: number): ReadableStream<Uint8Array> {
  const piece = new Uint8Array(MB); // shared buffer; keeps the test light
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) return controller.close();
      const n = Math.min(MB, totalBytes - sent);
      sent += n;
      controller.enqueue(n === MB ? piece : piece.subarray(0, n));
    },
  });
}

const writer = { write: vi.fn(), close: vi.fn(), abort: vi.fn() };
const root = { getFileHandle: vi.fn(), removeEntry: vi.fn() };
const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  mock.digest = ARCHIVE_SHA256;
  writer.write.mockResolvedValue(undefined);
  writer.close.mockResolvedValue(undefined);
  writer.abort.mockResolvedValue(undefined);
  root.getFileHandle.mockResolvedValue({ createWritable: async () => writer });
  root.removeEntry.mockResolvedValue(undefined);
  mock.open.mockResolvedValue({ file: new File([], 'x'), entries: 3 });
  vi.stubGlobal('navigator', {
    storage: { getDirectory: vi.fn().mockResolvedValue(root) },
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('fetchBundleTicket', () => {
  it('returns the ticket when digest, size and scheme match', async () => {
    mock.get.mockResolvedValue({ data: good });
    await expect(fetchBundleTicket()).resolves.toEqual(good);
    expect(mock.get).toHaveBeenCalledWith(
      expect.stringMatching(/\/compile\/esp32-browser-bundle$/),
      expect.objectContaining({ withCredentials: true }),
    );
  });
  it('rejects a digest the client did not pin', async () => {
    mock.get.mockResolvedValue({ data: { ...good, sha256: '0'.repeat(64) } });
    await expect(fetchBundleTicket()).rejects.toThrow('digest');
  });
  it('rejects a size the client did not pin', async () => {
    mock.get.mockResolvedValue({ data: { ...good, sizeBytes: 1 } });
    await expect(fetchBundleTicket()).rejects.toThrow('size');
  });
  it('rejects a non-HTTPS URL', async () => {
    mock.get.mockResolvedValue({ data: { ...good, url: 'http://example.com/a.tar' } });
    await expect(fetchBundleTicket()).rejects.toThrow('HTTPS');
  });
  it('rejects an unparseable URL', async () => {
    mock.get.mockResolvedValue({ data: { ...good, url: 'not a url' } });
    await expect(fetchBundleTicket()).rejects.toThrow('invalid');
  });
});

describe('downloadExperimentalBundle', () => {
  it('requires explicit true before any network or storage call', async () => {
    await expect(downloadExperimentalBundle(good)).rejects.toThrow('disabled');
    await expect(downloadExperimentalBundle(good, 1 as unknown as boolean)).rejects.toThrow('disabled');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(root.getFileHandle).not.toHaveBeenCalled();
  });

  it('fetches cross-origin without credentials, no redirects, no cache', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, body: bodyOf(ARCHIVE_BYTES) });
    await downloadExperimentalBundle(good, true);
    expect(fetchMock).toHaveBeenCalledWith(good.url, {
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
  });

  it('stores under the experiment prefix and re-verifies the stored copy', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, body: bodyOf(ARCHIVE_BYTES) });
    const out = await downloadExperimentalBundle(good, true);
    expect(out.storageName).toMatch(/^experimental-esp32-archive-[0-9a-f-]{36}\.tar$/);
    expect(out.entries).toBe(3);
    expect(mock.open).toHaveBeenCalledWith(out.storageName, true);
    expect(writer.close).toHaveBeenCalledTimes(1);
    expect(root.removeEntry).not.toHaveBeenCalled();
    const written = writer.write.mock.calls.reduce((n, [c]) => n + (c as Uint8Array).length, 0);
    expect(written).toBe(ARCHIVE_BYTES);
  });

  it('removes the partial file on a digest mismatch and never closes the writer', async () => {
    mock.digest = 'f'.repeat(64);
    fetchMock.mockResolvedValue({ ok: true, status: 200, body: bodyOf(ARCHIVE_BYTES) });
    await expect(downloadExperimentalBundle(good, true)).rejects.toThrow('SHA-256 mismatch');
    expect(writer.close).not.toHaveBeenCalled();
    expect(writer.abort).toHaveBeenCalledTimes(1);
    expect(root.removeEntry).toHaveBeenCalledTimes(1);
    expect(mock.open).not.toHaveBeenCalled();
  });

  it('aborts when the body is longer than the pinned size', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, body: bodyOf(ARCHIVE_BYTES + MB) });
    await expect(downloadExperimentalBundle(good, true)).rejects.toThrow('larger than expected');
    expect(writer.abort).toHaveBeenCalledTimes(1);
    expect(root.removeEntry).toHaveBeenCalledTimes(1);
  });

  it('aborts when the body is shorter than the pinned size', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, body: bodyOf(ARCHIVE_BYTES - 1) });
    await expect(downloadExperimentalBundle(good, true)).rejects.toThrow('size mismatch');
    expect(root.removeEntry).toHaveBeenCalledTimes(1);
  });

  it('fails on a non-OK HTTP response without creating a file', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, body: null });
    await expect(downloadExperimentalBundle(good, true)).rejects.toThrow('HTTP 403');
    expect(root.getFileHandle).not.toHaveBeenCalled();
  });

  it('removes the stored file when re-verification fails', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, body: bodyOf(ARCHIVE_BYTES) });
    mock.open.mockRejectedValue(new Error('unsafe tar'));
    await expect(downloadExperimentalBundle(good, true)).rejects.toThrow('unsafe tar');
    expect(root.removeEntry).toHaveBeenCalledTimes(1);
  });
});
