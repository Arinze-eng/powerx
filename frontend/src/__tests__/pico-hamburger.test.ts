// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { AssistantTaskMenu } from '../components/assistant/AssistantTaskMenu';

describe('Pico upload hamburger entry', () => {
  it('opens the Pico upload action and keeps the assistant action available', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const node = document.createElement('div'); document.body.append(node);
    const root = createRoot(node); const onUploadPicoUf2 = vi.fn();
    try {
      await act(async () => root.render(createElement(AssistantTaskMenu, { onUploadPicoUf2 })));
      const menu = node.querySelector<HTMLButtonElement>('[aria-label="Main menu"]');
      expect(menu).toBeTruthy();
      await act(async () => { menu!.click(); });
      expect(node.textContent).toContain('Open assistant tasks');
      const item = [...node.querySelectorAll('button')].find((button) => button.textContent?.includes('Upload Pico UF2'));
      expect(item).toBeTruthy();
      await act(async () => { item!.click(); });
      expect(onUploadPicoUf2).toHaveBeenCalledOnce();
      expect(node.querySelector('[role="menu"]')).toBeNull();
    } finally { await act(async () => root.unmount()); node.remove(); }
  });
});
