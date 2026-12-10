// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { AssistantTaskMenu } from '../components/assistant/AssistantTaskMenu';

describe('ESP32 upload hamburger entry', () => {
  it('opens the ESP32 upload action alongside the Arduino and Pico ones', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const node = document.createElement('div'); document.body.append(node);
    const root = createRoot(node);
    const onUploadArduino = vi.fn(); const onUploadPicoUf2 = vi.fn(); const onUploadEsp32 = vi.fn();
    try {
      await act(async () => root.render(createElement(AssistantTaskMenu, { onUploadArduino, onUploadPicoUf2, onUploadEsp32 })));
      const menu = node.querySelector<HTMLButtonElement>('[aria-label="Main menu"]');
      expect(menu).toBeTruthy();
      await act(async () => { menu!.click(); });
      const items = [...node.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map((b) => b.textContent ?? '');
      expect(items.some((t) => t.includes('Upload Arduino'))).toBe(true);
      expect(items.some((t) => t.includes('Upload Pico UF2'))).toBe(true);
      const item = [...node.querySelectorAll('button')].find((button) => button.textContent?.includes('Upload ESP32'));
      expect(item).toBeTruthy();
      await act(async () => { item!.click(); });
      expect(onUploadEsp32).toHaveBeenCalledOnce();
      expect(onUploadArduino).not.toHaveBeenCalled();
      expect(onUploadPicoUf2).not.toHaveBeenCalled();
      expect(node.querySelector('[role="menu"]')).toBeNull();
    } finally { await act(async () => root.unmount()); node.remove(); }
  });

  it('shows no ESP32 entry when the prop is absent', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const node = document.createElement('div'); document.body.append(node);
    const root = createRoot(node);
    try {
      await act(async () => root.render(createElement(AssistantTaskMenu, {})));
      const menu = node.querySelector<HTMLButtonElement>('[aria-label="Assistant tasks"]');
      await act(async () => { menu!.click(); });
      expect(node.textContent).not.toContain('Upload ESP32');
    } finally { await act(async () => root.unmount()); node.remove(); }
  });
});
