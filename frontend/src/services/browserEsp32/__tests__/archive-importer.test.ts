// @vitest-environment node
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({ digests: [] as string[], validate: vi.fn() }));
vi.mock('../vendor/js-sha256.js', () => ({default: {create: () => ({update: () => {}, hex: () => mock.digests.shift() ?? 'bad'})}}));
vi.mock('../archiveValidation', () => ({validateArchive: mock.validate}));
import {ARCHIVE_BYTES, ARCHIVE_SHA256, importExperimentalArchive, openVerifiedExperimentalArchive, removeExperimentalArchive} from '../archiveImporter';

class FakeFile extends File {
  constructor() { super([], 'local.tar'); }
  override get size() { return ARCHIVE_BYTES; }
  override slice(start = 0, end = this.size): Blob {
    return {arrayBuffer: async () => new ArrayBuffer(end-start)} as Blob;
  }
}
const file = new FakeFile();
const writer = {write: vi.fn(), close: vi.fn(), abort: vi.fn()};
const root = {getFileHandle:vi.fn(), removeEntry:vi.fn()};
const getDirectory = vi.fn();
beforeEach(() => {
  vi.clearAllMocks(); mock.digests = []; mock.validate.mockResolvedValue({entries:2});
  writer.write.mockResolvedValue(undefined); writer.close.mockResolvedValue(undefined); writer.abort.mockResolvedValue(undefined);
  root.getFileHandle.mockResolvedValue({createWritable: async () => writer}); root.removeEntry.mockResolvedValue(undefined);
  getDirectory.mockResolvedValue(root); vi.stubGlobal('navigator', {storage:{getDirectory}});
});
afterEach(() => vi.unstubAllGlobals());

describe('archive import transaction', () => {
  it('requires explicit true and expected size before any storage or validation', async () => {
    await expect(importExperimentalArchive(file)).rejects.toThrow('disabled');
    await expect(importExperimentalArchive(file, 1 as unknown as boolean)).rejects.toThrow('disabled');
    await expect(importExperimentalArchive(new File([], 'wrong'), true)).rejects.toThrow('size');
    expect(getDirectory).not.toHaveBeenCalled(); expect(mock.validate).not.toHaveBeenCalled();
  });
  it('does not validate or persist on wrong digest', async () => {
    mock.digests = ['wrong'];
    await expect(importExperimentalArchive(file,true)).rejects.toThrow('SHA-256 mismatch');
    expect(mock.validate).not.toHaveBeenCalled(); expect(getDirectory).not.toHaveBeenCalled();
  });
  it('does not persist when tar validation fails', async () => {
    mock.digests = [ARCHIVE_SHA256]; mock.validate.mockRejectedValue(new Error('unsafe tar'));
    await expect(importExperimentalArchive(file,true)).rejects.toThrow('unsafe tar');
    expect(getDirectory).not.toHaveBeenCalled();
  });
  it('commits and returns only after second hash and close', async () => {
    mock.digests = [ARCHIVE_SHA256, ARCHIVE_SHA256];
    const result = await importExperimentalArchive(file,true);
    expect(result.entries).toBe(2); expect(result.storageName).toMatch(/^experimental-esp32-archive-.*\.tar$/);
    expect(writer.write).toHaveBeenCalledTimes(Math.ceil(ARCHIVE_BYTES / 1048576));
    expect(writer.close).toHaveBeenCalledOnce(); expect(root.removeEntry).not.toHaveBeenCalled();
    await removeExperimentalArchive(result.storageName); expect(root.removeEntry).toHaveBeenCalledWith(result.storageName);
  });
  it('aborts and removes the staged file if the file changed', async () => {
    mock.digests = [ARCHIVE_SHA256, 'wrong'];
    await expect(importExperimentalArchive(file,true)).rejects.toThrow('changed during import');
    expect(writer.close).not.toHaveBeenCalled(); expect(writer.abort).toHaveBeenCalledOnce(); expect(root.removeEntry).toHaveBeenCalledOnce();
  });
  it('cleans up on write or close failure', async () => {
    for (const method of ['write','close'] as const) {
      vi.clearAllMocks(); mock.digests = [ARCHIVE_SHA256, ARCHIVE_SHA256];
      writer.write.mockResolvedValue(undefined); writer.close.mockResolvedValue(undefined);
      writer[method].mockRejectedValueOnce(new Error('quota'));
      await expect(importExperimentalArchive(file,true)).rejects.toThrow('quota');
      expect(writer.abort).toHaveBeenCalledOnce(); expect(root.removeEntry).toHaveBeenCalledOnce();
    }
  });
  it('re-verifies stored bytes and returns only the verified snapshot', async () => {
    const name = 'experimental-esp32-archive-12345678-1234-4234-8234-123456789abc.tar';
    root.getFileHandle.mockResolvedValue({getFile: async () => file});
    await expect(openVerifiedExperimentalArchive(name)).rejects.toThrow('disabled');
    mock.digests = ['wrong'];
    await expect(openVerifiedExperimentalArchive(name,true)).rejects.toThrow('SHA-256 mismatch');
    expect(mock.validate).not.toHaveBeenCalled();
    mock.digests = [ARCHIVE_SHA256];
    expect(await openVerifiedExperimentalArchive(name,true)).toEqual({file,entries:2});
  });
  it('rejects arbitrary removal names', async () => {
    await expect(removeExperimentalArchive('../secret')).rejects.toThrow('Invalid storage name');
    expect(getDirectory).not.toHaveBeenCalled();
  });
});
