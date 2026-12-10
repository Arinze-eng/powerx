// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Esp32UploadDialog } from '../Esp32UploadDialog';
import { ESP32_BOARDS } from '../../../lib/esp32Upload/boards';

function mount(onClose = vi.fn()) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const node = document.createElement('div'); document.body.append(node);
  const root = createRoot(node);
  return { node, root, onClose, render: () => act(async () => root.render(createElement(Esp32UploadDialog, { onClose }))) };
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('Esp32UploadDialog', () => {
  afterEach(() => {
    delete (navigator as { serial?: unknown }).serial;
    document.body.innerHTML = '';
  });

  it('refuses to upload and says so when Web Serial is missing', async () => {
    const m = mount();
    try {
      await m.render();
      expect(m.node.textContent).toContain('no Web Serial support');
      expect(m.node.querySelector('.esp32-upload-footer')?.textContent).toContain('Web Serial unavailable');
      await choose(m.node.querySelector<HTMLSelectElement>('#esp32-upload-board')!, 'esp32-devkit-c-v4');
      const button = m.node.querySelector<HTMLButtonElement>('.esp32-upload-primary')!;
      expect(button.disabled).toBe(true);
    } finally { await act(async () => m.root.unmount()); m.node.remove(); }
  });

  it('closes on Escape when idle', async () => {
    const m = mount();
    try {
      await m.render();
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
      expect(m.onClose).toHaveBeenCalledOnce();
    } finally { await act(async () => m.root.unmount()); m.node.remove(); }
  });

  it('offers a placeholder and all ten ESP32 board kinds', async () => {
    const m = mount();
    try {
      await m.render();
      const options = [...m.node.querySelectorAll<HTMLOptionElement>('#esp32-upload-board option')];
      expect(options).toHaveLength(11);
      expect(options[0].value).toBe('');
      const labels = options.slice(1).map((o) => o.textContent);
      expect(labels).toEqual(Object.values(ESP32_BOARDS).map((spec) => spec.label));
    } finally { await act(async () => m.root.unmount()); m.node.remove(); }
  });

  it('sets the reset mode to the board default, so the ESP32-CAM starts on Manual', async () => {
    const m = mount();
    try {
      await m.render();
      const board = m.node.querySelector<HTMLSelectElement>('#esp32-upload-board')!;
      const reset = m.node.querySelector<HTMLSelectElement>('#esp32-upload-reset')!;
      await choose(board, 'esp32-cam');
      expect(reset.value).toBe('manual');
      await choose(board, 'xiao-esp32-s3');
      expect(reset.value).toBe('native-usb');
    } finally { await act(async () => m.root.unmount()); m.node.remove(); }
  });

  it('says there is no board on the canvas and keeps upload disabled', async () => {
    (navigator as { serial?: unknown }).serial = { requestPort: vi.fn() };
    const m = mount();
    try {
      await m.render();
      const button = m.node.querySelector<HTMLButtonElement>('.esp32-upload-primary')!;
      expect(button.disabled).toBe(true);
      await choose(m.node.querySelector<HTMLSelectElement>('#esp32-upload-board')!, 'esp32-s3');
      expect(m.node.textContent).toContain(`No ${ESP32_BOARDS['esp32-s3'].label} on the canvas yet.`);
      expect(button.disabled).toBe(true);
    } finally { await act(async () => m.root.unmount()); m.node.remove(); }
  });
});
