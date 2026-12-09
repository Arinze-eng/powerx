/** @vitest-environment jsdom */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
const db = vi.hoisted(() => ({ value: null as unknown, get: vi.fn(), set: vi.fn(), del: vi.fn(), update: vi.fn() }));
vi.mock('idb-keyval', () => ({ get: db.get, set: db.set, del: db.del, update: db.update }));
import { clearLiveDraft, readLiveDraft, writeLiveDraft } from '../lib/assistantLiveDraft';
import { currentAssistantWorkspaceEpoch, detachAssistantWorkspace } from '../lib/assistantWorkspaceEpoch';

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  localStorage.clear(); db.value = null; vi.clearAllMocks();
  db.get.mockImplementation(async () => db.value);
  db.set.mockImplementation(async (_key, value) => { db.value = value; });
  db.del.mockImplementation(async () => { db.value = undefined; });
  db.update.mockImplementation(async (_key, updater) => { db.value = updater(db.value); });
});

afterEach(() => vi.unstubAllGlobals());

describe('durable assistant workspace fence', () => {
  it('rejects a legacy draft on reload and ignores late writes', async () => {
    const old = { requestId: 'old', jobId: 'job', projectId: null, expectedHash: 'same' };
    await writeLiveDraft('owner', old);
    expect(await readLiveDraft('owner')).toEqual(old);
    detachAssistantWorkspace();
    expect(await readLiveDraft('owner')).toBeNull();
    expect(await readLiveDraft('owner', { includeStale: true })).toEqual(old);
    await writeLiveDraft('owner', old);
    expect(await readLiveDraft('owner')).toBeNull();
    const fresh = { ...old, requestId: 'new', workspaceEpoch: currentAssistantWorkspaceEpoch() };
    await writeLiveDraft('owner', fresh);
    expect(await readLiveDraft('owner')).toEqual(fresh);
  });

  it('checks the epoch inside the write transaction and preserves a newer draft', async () => {
    const old = { requestId: 'old', jobId: 'old-job', projectId: null, expectedHash: 'x', workspaceEpoch: null };
    const write = writeLiveDraft('owner', old);
    // The transaction is delayed until after another tab detaches and writes.
    db.update.mockImplementationOnce(async (_key, updater) => {
      detachAssistantWorkspace();
      const fresh = { ...old, requestId: 'new', jobId: 'new-job', workspaceEpoch: currentAssistantWorkspaceEpoch() };
      db.value = fresh;
      db.value = updater(db.value);
      expect(db.value).toEqual(fresh);
    });
    await write;
    expect(db.set).not.toHaveBeenCalled();
    expect((await readLiveDraft('owner'))?.requestId).toBe('new');
  });

  it('preserves the stored draft if epoch storage becomes unavailable during the transaction', async () => {
    const stored = { requestId: 'other', jobId: 'job', projectId: null, expectedHash: 'x' };
    db.value = stored;
    db.update.mockImplementationOnce(async (_key, updater) => {
      const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
      try { db.value = updater(db.value); } finally { read.mockRestore(); }
    });
    await writeLiveDraft('owner', { ...stored, requestId: 'attempted' });
    expect(db.value).toEqual(stored);
  });

  it('compares the expected identity inside the atomic update, not in a separate read', async () => {
    const old = { requestId: 'old', jobId: 'old-job', projectId: null, expectedHash: 'x' };
    const fresh = { ...old, requestId: 'new', jobId: 'new-job' };
    await writeLiveDraft('owner', old);
    db.update.mockImplementationOnce(async (_key, updater) => {
      // Another tab commits the newer draft just before this transaction runs.
      db.value = fresh;
      db.value = updater(db.value);
    });
    await clearLiveDraft('owner', { jobId: 'old-job' });
    expect(db.update).toHaveBeenCalledTimes(2);
    expect(db.del).not.toHaveBeenCalled();
    expect(await readLiveDraft('owner')).toEqual(fresh);
    await clearLiveDraft('owner', { requestId: 'old', jobId: 'old-job' });
    expect(await readLiveDraft('owner')).toEqual(fresh);
    await clearLiveDraft('owner', { jobId: 'new-job' });
    expect(await readLiveDraft('owner')).toBeNull();
  });

  it('guards an unresolved request against linking and permits ordinary deletion', async () => {
    const draft = { requestId: 'req', jobId: 'linked', projectId: null, expectedHash: 'x' };
    await writeLiveDraft('owner', draft);
    await clearLiveDraft('owner', { requestId: 'req', jobId: null });
    expect(await readLiveDraft('owner')).toEqual(draft);
    await clearLiveDraft('owner', { requestId: 'req' });
    expect(await readLiveDraft('owner')).toBeNull();
    await writeLiveDraft('owner', draft);
    await clearLiveDraft('owner');
    expect(db.del).toHaveBeenCalledOnce();
    expect(await readLiveDraft('owner')).toBeNull();
  });
});
