// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('../lib/announcements', () => ({ listAnnouncements: mocks.list }));
import { NewsAnnouncer } from '../components/layout/NewsAnnouncer';
import { whenNewsClear } from '../lib/newsGate';
import { getNextNews, markNewsSeen } from '../lib/newsSource';
const post = { id: '1', title: 'Notice', body: 'Hello', created_at: '2026-01-01' };
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => vi.useRealTimers());
it('does not mark a post seen when unmounted while the request is pending', async () => {
  let resolve!: (posts: (typeof post)[]) => void;
  mocks.list.mockReturnValue(
    new Promise((r) => {
      resolve = r;
    }),
  );
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(NewsAnnouncer)));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  await act(async () => root.unmount());
  await act(async () => {
    resolve([post]);
    await Promise.resolve();
  });
  expect(
    Object.keys(localStorage).filter((k) => k.startsWith('powerx_announcement_seen')),
  ).toHaveLength(0);
  expect(document.querySelector('[role=dialog]')).toBeNull();
  host.remove();
});
it('does not display or mark late announcements after the startup gate times out', async () => {
  let resolve!: (posts: (typeof post)[]) => void;
  mocks.list.mockReturnValue(
    new Promise((r) => {
      resolve = r;
    }),
  );
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(NewsAnnouncer)));
  const clear = whenNewsClear(300);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  await clear;
  await act(async () => {
    resolve([post]);
    await Promise.resolve();
  });
  expect(document.querySelector('[role=dialog]')).toBeNull();
  expect(
    Object.keys(localStorage).filter((k) => k.startsWith('powerx_announcement_seen')),
  ).toHaveLength(0);
  await act(async () => root.unmount());
  host.remove();
});

it('does not consume the OSS news quota until a selected post is displayed', async () => {
  mocks.list.mockResolvedValue([]);
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => [
      { id: 'oss-1', title: 'Product news', body_md: 'Hi', publish_date: '2000-01-01' },
    ],
  });
  vi.stubGlobal('fetch', fetchMock);
  try {
    const selected = await getNextNews();
    expect(selected?.id).toBe('oss-1');
    expect(localStorage.getItem('velxio_news_seen')).toBeNull();
    expect(localStorage.getItem('velxio_news_last_shown')).toBeNull();
    markNewsSeen(selected!);
    expect(JSON.parse(localStorage.getItem('velxio_news_seen')!)).toContain('oss-1');
    expect(await getNextNews()).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('starts a fresh gate on editor re-entry and never overlaps its starter waiter', async () => {
  let finishFirst!: (posts: (typeof post)[]) => void;
  mocks.list.mockReturnValueOnce(
    new Promise((resolve) => {
      finishFirst = resolve;
    }),
  );
  mocks.list.mockResolvedValueOnce([post]);
  const host = document.createElement('div');
  document.body.appendChild(host);
  let root = createRoot(host);
  await act(async () => root.render(createElement(NewsAnnouncer)));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  // The first visit times out, and its eventual result must not affect the next.
  const firstClear = whenNewsClear(50);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
  await firstClear;
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(createElement(NewsAnnouncer)));
  let starterReady = false;
  void whenNewsClear(300).then(() => {
    starterReady = true;
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('Notice');
  await act(async () => {
    finishFirst([post]);
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(starterReady).toBe(false);
  await act(async () => {
    (document.querySelector('[aria-label="Close"]') as HTMLButtonElement).click();
  });
  expect(starterReady).toBe(true);
  await act(async () => root.unmount());
  host.remove();
});

it('starts read-only OSS news fetch while the local feed is pending', async () => {
  let finishLocal!: (posts: (typeof post)[]) => void;
  mocks.list.mockReturnValue(
    new Promise((resolve) => {
      finishLocal = resolve;
    }),
  );
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => [
      { id: 'oss-parallel', title: 'Product', body_md: 'Hi', publish_date: '2000-01-01' },
    ],
  });
  vi.stubGlobal('fetch', fetchMock);
  try {
    const result = getNextNews();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finishLocal([]);
    expect((await result)?.id).toBe('oss-parallel');
    expect(localStorage.getItem('velxio_news_seen')).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('shows another unseen announcement on re-entry after the first was closed', async () => {
  const next = { ...post, id: '2', title: 'Second notice' };
  mocks.list.mockResolvedValueOnce([post]).mockResolvedValueOnce([next, post]);
  const host = document.createElement('div');
  document.body.appendChild(host);
  let root = createRoot(host);
  await act(async () => root.render(createElement(NewsAnnouncer)));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('Notice');
  await act(async () =>
    (document.querySelector('[aria-label="Close"]') as HTMLButtonElement).click(),
  );
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(createElement(NewsAnnouncer)));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('Second notice');
  await act(async () => root.unmount());
  host.remove();
});

it('settles the old pending waiter so its timer cannot clear the new visit', async () => {
  mocks.list.mockReturnValueOnce(new Promise(() => {}));
  mocks.list.mockResolvedValueOnce([post]);
  const host = document.createElement('div');
  document.body.appendChild(host);
  let root = createRoot(host);
  await act(async () => root.render(createElement(NewsAnnouncer)));
  const oldWait = whenNewsClear(300);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  await act(async () => root.unmount());
  await oldWait;
  root = createRoot(host);
  await act(async () => root.render(createElement(NewsAnnouncer)));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('Notice');
  await act(async () => root.unmount());
  host.remove();
});
