// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { publishAnnouncement, retractAnnouncement } from '../lib/announcements';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});
it('uses the account bearer token and reports server denials', async () => {
  localStorage.setItem('powerx.auth.token', 'account-token');
  const fetchMock = vi.fn().mockResolvedValue({
    ok: false,
    status: 403,
    json: async () => ({ detail: 'Admin access required' }),
  });
  vi.stubGlobal('fetch', fetchMock);
  await expect(publishAnnouncement('Title', 'Text')).rejects.toThrow('Admin access required');
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('/api/announcements');
  expect(init.headers.Authorization).toBe('Bearer account-token');
  expect(JSON.parse(init.body)).toEqual({ title: 'Title', body: 'Text' });
});

it('retracts with the account token and handles failures', async () => {
  localStorage.setItem('powerx.auth.token', 'account-token');
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({ ok: false })
    .mockResolvedValueOnce({ ok: true });
  vi.stubGlobal('fetch', fetchMock);
  await expect(retractAnnouncement('1')).rejects.toThrow('Could not retract');
  await expect(retractAnnouncement('1')).resolves.toBeUndefined();
  expect(fetchMock.mock.calls[0][0]).toBe('/api/announcements/1');
  expect(fetchMock.mock.calls[0][1]).toEqual({
    method: 'DELETE',
    headers: { Authorization: 'Bearer account-token' },
  });
});
