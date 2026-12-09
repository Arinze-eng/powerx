/** @vitest-environment jsdom */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantTaskMenu } from '../components/assistant/AssistantTaskMenu';
import { OPEN_ASSISTANT_TASK, clearAssistantTaskSnapshot, setAssistantTaskSnapshot } from '../components/assistant/assistantTaskStatus';

let node: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  clearAssistantTaskSnapshot();
  node = document.createElement('div'); document.body.appendChild(node);
  root = createRoot(node);
  await act(async () => { root.render(createElement(AssistantTaskMenu)); });
});
afterEach(async () => { await act(async () => root.unmount()); node.remove(); clearAssistantTaskSnapshot(); });

describe('assistant task hamburger', () => {
  it('opens a running task with the same assistant panel event', async () => {
    const open = vi.fn(); window.addEventListener(OPEN_ASSISTANT_TASK, open);
    await act(async () => { setAssistantTaskSnapshot({ status: 'running', checking: false, error: false }); });
    await act(async () => { (node.querySelector('[aria-label="Assistant tasks"]') as HTMLButtonElement).click(); });
    expect(node.textContent).toContain('Assistant task · Running');
    await act(async () => { (node.querySelector('[role="menuitem"]') as HTMLButtonElement).click(); });
    expect(open).toHaveBeenCalledOnce();
    expect(node.querySelector('[role="menu"]')).toBeNull();
    window.removeEventListener(OPEN_ASSISTANT_TASK, open);
  });
  it('shows the latest terminal task after a reload and offers recovery', async () => {
    await act(async () => { setAssistantTaskSnapshot({ status: 'completed', checking: false, error: false }); });
    await act(async () => { (node.querySelector('[aria-label="Assistant tasks"]') as HTMLButtonElement).click(); });
    expect(node.textContent).toContain('Last assistant task · Completed');
    expect(node.textContent).toContain('recover the latest result');
  });
  it('clears status on account change and lets users retry errors', async () => {
    await act(async () => { setAssistantTaskSnapshot({ status: 'failed', checking: false, error: false }); clearAssistantTaskSnapshot(); });
    await act(async () => { (node.querySelector('[aria-label="Assistant tasks"]') as HTMLButtonElement).click(); });
    expect(node.textContent).toContain('Open assistant tasks');
    expect(node.textContent).not.toContain('Failed');
    await act(async () => { setAssistantTaskSnapshot({ status: null, checking: false, error: true }); });
    expect(node.textContent).toContain('Check assistant task');
  });
  it('invokes the new blank project action and closes the menu', async () => {
    const onNewBlankProject = vi.fn();
    await act(async () => { root.render(createElement(AssistantTaskMenu, { onNewBlankProject })); });
    await act(async () => { (node.querySelector('[aria-label="Assistant tasks"]') as HTMLButtonElement).click(); });
    const item = Array.from(node.querySelectorAll('button')).find((b) => b.textContent?.includes('New blank project'))!;
    await act(async () => { item.click(); });
    expect(onNewBlankProject).toHaveBeenCalledOnce();
    expect(node.querySelector('[role="menu"]')).toBeNull();
  });
  it('closes on Escape', async () => {
    await act(async () => { (node.querySelector('[aria-label="Assistant tasks"]') as HTMLButtonElement).click(); });
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(node.querySelector('[role="menu"]')).toBeNull();
  });
});
