// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArduinoUploadDialog } from '../ArduinoUploadDialog';
import { confirmText } from '../../../lib/avrUpload/uploadPrompt';
import { identifyPort } from '../../../lib/avrUpload/usbPortIdentity';

function mount(onClose = vi.fn()) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const node = document.createElement('div'); document.body.append(node);
  const root = createRoot(node);
  return { node, root, onClose, render: () => act(async () => root.render(createElement(ArduinoUploadDialog, { onClose }))) };
}

describe('ArduinoUploadDialog', () => {
  afterEach(() => {
    delete (navigator as { serial?: unknown }).serial;
    document.body.innerHTML = '';
  });

  it('refuses to upload and says so when Web Serial is missing', async () => {
    const m = mount();
    try {
      await m.render();
      expect(m.node.textContent).toContain('no Web Serial support');
      expect(m.node.querySelector('.arduino-upload-footer')?.textContent).toContain('Web Serial unavailable');
      const select = m.node.querySelector<HTMLSelectElement>('#arduino-upload-board')!;
      await act(async () => {
        select.value = 'arduino-uno';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const button = m.node.querySelector<HTMLButtonElement>('.arduino-upload-primary')!;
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

  it('stays enabled only once a board is chosen and a source exists', async () => {
    (navigator as { serial?: unknown }).serial = { requestPort: vi.fn() };
    const m = mount();
    try {
      await m.render();
      const button = m.node.querySelector<HTMLButtonElement>('.arduino-upload-primary')!;
      expect(button.disabled).toBe(true);
      const select = m.node.querySelector<HTMLSelectElement>('#arduino-upload-board')!;
      await act(async () => {
        select.value = 'arduino-mega';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      // Canvas is empty in this test: no Mega to compile, so still disabled.
      expect(m.node.textContent).toContain('No Arduino Mega 2560 on the canvas yet');
      expect(button.disabled).toBe(true);
    } finally { await act(async () => m.root.unmount()); m.node.remove(); }
  });

  it('puts the port identity and any board mismatch in the final confirm text', () => {
    const info = { board: 'arduino-mega' as const, label: 'Arduino Mega 2560', pages: 3, bytes: 600 };
    const uno = identifyPort({ usbVendorId: 0x2341, usbProductId: 0x0043 });
    const text = confirmText(info, 'sketch.hex', uno);
    expect(text).toContain('Port: Arduino Uno R3 (USB 2341:0043)');
    expect(text).toContain('The port reports an Arduino Uno R3, but Arduino Mega 2560 is selected');

    const bridge = identifyPort({ usbVendorId: 0x1a86, usbProductId: 0x7523 });
    const quiet = confirmText({ ...info, board: 'arduino-nano', label: 'Arduino Nano' }, 'sketch.hex', bridge);
    expect(quiet).toContain('CH340');
    expect(quiet).not.toContain('is selected');
  });
});
