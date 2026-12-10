// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  me: vi.fn(),
  list: vi.fn(),
  publish: vi.fn(),
  retract: vi.fn(),
}));
vi.mock('../lib/authApi', () => ({ authApi: { me: mocks.me } }));
vi.mock('../lib/announcements', () => ({
  listAnnouncements: mocks.list,
  publishAnnouncement: mocks.publish,
  retractAnnouncement: mocks.retract,
}));
import { AnnouncementsAdminPage } from '../pages/AnnouncementsAdminPage';
import { NewsAnnouncer } from '../components/layout/NewsAnnouncer';
import { getNextNews, markNewsSeen, registerNewsSource } from '../lib/newsSource';

let root: Root;
let host: HTMLDivElement;
const post = {
  id: '1',
  title: '<img src=x onerror=alert(1)>',
  body: '<script>alert(1)</script>\n[click](javascript:alert(1))',
  created_at: '2026-01-01T00:00:00Z',
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  mocks.list.mockResolvedValue([]);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

async function renderAdmin() {
  await act(async () =>
    root.render(createElement(MemoryRouter, null, createElement(AnnouncementsAdminPage))),
  );
}
function change(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('announcements', () => {
  it('shows sign-in guidance rather than a form for non-admins', async () => {
    mocks.me.mockResolvedValue({ user: { role: 'user' } });
    await renderAdmin();
    expect(host.textContent).toContain('administrator account is required');
    expect(host.querySelector('form')).toBeNull();
  });
  it('publishes with success and preserves inputs on failure', async () => {
    mocks.me.mockResolvedValue({ user: { role: 'admin' } });
    mocks.publish
      .mockRejectedValueOnce(new Error('Admin access required'))
      .mockResolvedValueOnce(post);
    await renderAdmin();
    const title = host.querySelector('input')!;
    const body = host.querySelector('textarea')!;
    await act(async () => {
      change(title, 'Example');
      change(body, 'Hello');
    });
    const form = host.querySelector('form')!;
    await act(async () =>
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Admin access required');
    expect(title.value).toBe('Example');
    await act(async () =>
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(mocks.publish).toHaveBeenCalledWith('Example', 'Hello');
    expect(host.querySelector('[role=status]')?.textContent).toContain('published');
    expect(title.value).toBe('');
    expect(host.querySelector('script')).toBeNull();
    expect(host.textContent).toContain('<script>alert(1)</script>');
  });
  it('falls back to product news when the local request times out without marking a late post seen', async () => {
    vi.useFakeTimers();
    let finish!: (value: (typeof post)[]) => void;
    mocks.list.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    registerNewsSource(async () => ({
      id: 'upstream',
      title: 'News',
      body_md: 'Text',
      publish_date: '2026-01-01',
    }));
    const result = getNextNews();
    await vi.advanceTimersByTimeAsync(2000);
    expect((await result)?.id).toBe('upstream');
    finish([post]);
    await Promise.resolve();
    expect(
      Object.keys(localStorage).filter((key) => key.startsWith('powerx_announcement_seen')),
    ).toHaveLength(0);
  });
  it('retracts only after confirmation and retains the post on failure', async () => {
    mocks.me.mockResolvedValue({ user: { role: 'admin' } });
    mocks.list.mockResolvedValue([post]);
    mocks.retract.mockRejectedValueOnce(new Error('failed')).mockResolvedValueOnce(undefined);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    await renderAdmin();
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Retract')!;
    await act(async () => button.click());
    expect(mocks.retract).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(host.textContent).toContain('Could not retract');
    expect(host.textContent).toContain(post.body);
    await act(async () => button.click());
    expect(mocks.retract).toHaveBeenCalledWith('1');
    expect(host.textContent).not.toContain(post.body);
    confirm.mockRestore();
  });
  it('namespaces read state by API base and marks only when displayed', async () => {
    mocks.list.mockResolvedValue([post]);
    window.__VELXIO_API_BASE__ = 'https://one.example/api';
    const selected = await getNextNews();
    expect((await getNextNews())?.id).toBe('local:1');
    markNewsSeen(selected!);
    registerNewsSource(async () => null);
    expect(await getNextNews()).toBeNull();
    window.__VELXIO_API_BASE__ = 'https://two.example/api';
    expect((await getNextNews())?.id).toBe('local:1');
    delete window.__VELXIO_API_BASE__;
  });
  it('delivers each instance announcement once and renders it as text', async () => {
    vi.useFakeTimers();
    mocks.list.mockResolvedValue([post]);
    registerNewsSource(async () => null);
    await act(async () => root.render(createElement(NewsAnnouncer)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    const dialog = document.querySelector('[role=dialog]')!;
    expect(dialog.textContent).toContain(post.body);
    expect(dialog.querySelector('script, img, a')).toBeNull();
    expect(await getNextNews()).toBeNull();
  });
});

it('does not call a potentially consuming registered source when local news wins', async () => {
  mocks.list.mockResolvedValue([post]);
  const source = vi
    .fn()
    .mockResolvedValue({
      id: 'product',
      title: 'Product',
      body_md: 'Hi',
      publish_date: '2000-01-01',
    });
  registerNewsSource(source);
  expect((await getNextNews())?.id).toBe('local:1');
  expect(source).not.toHaveBeenCalled();
});
