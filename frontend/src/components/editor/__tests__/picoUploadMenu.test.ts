// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AssistantTaskMenu } from '../../assistant/AssistantTaskMenu';

vi.mock('../../assistant/assistantTaskStatus', () => ({
  getAssistantTaskSnapshot: () => snapshot,
  subscribeAssistantTask: () => () => {},
  OPEN_ASSISTANT_TASK: 'open-assistant-task',
}));
const snapshot = { status: null, checking: false, error: false };
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
it('offers Pico upload from the top-left hamburger without losing existing actions', async () => {
  const upload = vi.fn(); const newProject = vi.fn();
  await act(async () => root.render(createElement(AssistantTaskMenu, { onNewBlankProject: newProject, onUploadPicoUf2: upload })));
  const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="Main menu"]')!;
  await act(async () => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent).toContain('New blank project');
  expect(host.textContent).toContain('Open assistant tasks');
  const item = [...host.querySelectorAll<HTMLButtonElement>('[role=menuitem]')].find(x => x.textContent?.includes('Upload Pico UF2'))!;
  expect(item).toBeTruthy();
  await act(async () => item.click());
  expect(upload).toHaveBeenCalledOnce(); expect(newProject).not.toHaveBeenCalled();
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  await act(async () => toggle.click());
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
});
