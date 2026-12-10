// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { AssistantTaskMenu } from '../components/assistant/AssistantTaskMenu';

describe('Arduino upload hamburger entry', () => {
  it('opens the Arduino upload action alongside the Pico one', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const node = document.createElement('div'); document.body.append(node);
    const root = createRoot(node); const onUploadArduino = vi.fn(); const onUploadPicoUf2 = vi.fn();
    try {
      await act(async () => root.render(createElement(AssistantTaskMenu, { onUploadArduino, onUploadPicoUf2 })));
      const menu = node.querySelector<HTMLButtonElement>('[aria-label="Main menu"]');
      expect(menu).toBeTruthy();
      await act(async () => { menu!.click(); });
      const items = [...node.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map((b) => b.textContent ?? '');
      expect(items.some((t) => t.includes('Upload Pico UF2'))).toBe(true);
      const item = [...node.querySelectorAll('button')].find((button) => button.textContent?.includes('Upload Arduino'));
      expect(item).toBeTruthy();
      await act(async () => { item!.click(); });
      expect(onUploadArduino).toHaveBeenCalledOnce();
      expect(onUploadPicoUf2).not.toHaveBeenCalled();
      expect(node.querySelector('[role="menu"]')).toBeNull();
    } finally { await act(async () => root.unmount()); node.remove(); }
  });

  it('shows no Arduino entry when the prop is absent', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const node = document.createElement('div'); document.body.append(node);
    const root = createRoot(node);
    try {
      await act(async () => root.render(createElement(AssistantTaskMenu, {})));
      const menu = node.querySelector<HTMLButtonElement>('[aria-label="Assistant tasks"]');
      await act(async () => { menu!.click(); });
      expect(node.textContent).not.toContain('Upload Arduino');
    } finally { await act(async () => root.unmount()); node.remove(); }
  });
});
