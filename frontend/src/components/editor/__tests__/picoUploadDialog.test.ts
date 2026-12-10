// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PicoUploadDialog } from '../PicoUploadDialog';
import { MAX_PICO_UF2_BYTES } from '../../../services/validatePicoUf2';
import { Uf2DestinationExistsError } from '../../../utils/uf2Download';

const data = vi.hoisted(() => ({
  pick: vi.fn(), write: vi.fn(),
}));
vi.mock('../../../utils/uf2Download', async (original) => ({ ...(await original<typeof import('../../../utils/uf2Download')>()), pickBootselDrive: data.pick, writeUf2BytesToDrive: data.write }));
vi.mock('../../../hooks/useDialogFocus', () => ({ useDialogFocus: () => {} }));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const click = async (label: string) => {
  const button = Array.from(host.querySelectorAll('button')).find((el) => el.textContent?.includes(label));
  expect(button, `Missing ${label}`).toBeTruthy();
  await act(async () => { button!.click(); });
};
const selectBoard = async (board = 'raspberry-pi-pico') => {
  const select = host.querySelector('select')!;
  await act(async () => { select.value = board; select.dispatchEvent(new Event('change', { bubbles: true })); });
};
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  data.pick.mockReset(); data.write.mockReset();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

const uf2 = (family = 0xe48bff56) => {
  const bytes = new Uint8Array(512);
  const view = new DataView(bytes.buffer);
  for (const [offset, value] of [[0, 0x0a324655], [4, 0x9e5d5157], [8, 0x2000], [12, 0x10000100], [16, 256], [20, 0], [24, 1], [28, family], [508, 0x0ab16f30]]) view.setUint32(offset, value, true);
  return bytes;
};
const chooseFile = async (file: { name: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> }) => {
  const input = host.querySelector<HTMLInputElement>('#local-pico-uf2')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
};
const validFile = (bytes = uf2()) => ({ name: 'local.uf2', size: bytes.byteLength, arrayBuffer: vi.fn().mockResolvedValue(bytes.buffer) });
const pico = 'raspberry-pi-pico';
const picoW = 'pi-pico-w';
const localButton = () => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Choose BOOTSEL folder'))!;

describe('standalone Pico upload dialog', () => {
  it('checks size before reading, rejects other boards and non-RP2040 files', async () => {
    vi.stubGlobal('showDirectoryPicker', vi.fn());
    try {
      await act(async () => root.render(createElement(PicoUploadDialog, { onClose: () => {} })));
      expect(host.textContent).toContain('Only the original Raspberry Pi Pico and Pico W');
      expect(host.querySelector<HTMLInputElement>('#local-pico-uf2')!.disabled).toBe(true);
      expect([...host.querySelectorAll<HTMLOptionElement>('select option')].map(o => o.value)).toEqual(['', pico, picoW]);
      await selectBoard(pico);
      const big = { name: 'huge.uf2', size: MAX_PICO_UF2_BYTES + 1, arrayBuffer: vi.fn() };
      await chooseFile(big); expect(big.arrayBuffer).not.toHaveBeenCalled();
      expect(host.textContent).toContain('no larger than');
      await chooseFile(validFile(uf2(0x12345678)));
      expect(host.textContent).toContain('non-RP2040 family ID');
      expect(localButton().disabled).toBe(true);
      expect(data.pick).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
  it('invalidates the selected file when the selected board changes, including pending reads', async () => {
    vi.stubGlobal('showDirectoryPicker', vi.fn());
    try {
      await act(async () => root.render(createElement(PicoUploadDialog, { onClose: () => {} })));
      await selectBoard(pico); await chooseFile(validFile());
      expect(localButton().disabled).toBe(false);
      await selectBoard(picoW); expect(localButton().disabled).toBe(true);
      let resolve!: (bytes: ArrayBuffer) => void;
      const pending = new Promise<ArrayBuffer>((r) => { resolve = r; });
      await chooseFile({ name: 'pending.uf2', size: 512, arrayBuffer: () => pending });
      await selectBoard(pico); await act(async () => { resolve(uf2().buffer); await pending; });
      expect(localButton().disabled).toBe(true); expect(data.pick).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
  it('ignores a stale file read after choosing a different file and rejects inconsistent lengths', async () => {
    vi.stubGlobal('showDirectoryPicker', vi.fn());
    try {
      await act(async () => root.render(createElement(PicoUploadDialog, { onClose: () => {} })));
      await selectBoard(pico);
      let resolve!: (bytes: ArrayBuffer) => void;
      const pending = new Promise<ArrayBuffer>((r) => { resolve = r; });
      await chooseFile({ name: 'old.uf2', size: 512, arrayBuffer: () => pending });
      await chooseFile(validFile());
      await act(async () => { resolve(uf2(0x12345678).buffer); await pending; });
      expect(localButton().disabled).toBe(false);
      expect(host.textContent).toContain('Selected local.uf2');
      await chooseFile({ name: 'changed.uf2', size: 513, arrayBuffer: async () => uf2().buffer });
      expect(host.textContent).toContain('size changed');
      expect(localButton().disabled).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });
  it('does not pick a folder when secure random filename generation fails', async () => {
    vi.stubGlobal('showDirectoryPicker', vi.fn());
    const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation(() => { throw new Error('unavailable'); });
    try {
      await act(async () => root.render(createElement(PicoUploadDialog, { onClose: () => {} })));
      await selectBoard(pico); await chooseFile(validFile());
      await click('Choose BOOTSEL folder');
      expect(host.textContent).toContain('Secure filename generation is unavailable');
      expect(data.pick).not.toHaveBeenCalled(); expect(data.write).not.toHaveBeenCalled();
    } finally { random.mockRestore(); vi.unstubAllGlobals(); }
  });
  it('never writes on picker or confirmation cancellation', async () => {
    vi.stubGlobal('showDirectoryPicker', vi.fn());
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      await act(async () => root.render(createElement(PicoUploadDialog, { onClose: () => {} })));
      await selectBoard(pico); await chooseFile(validFile());
      data.pick.mockRejectedValueOnce(new DOMException('cancel', 'AbortError'));
      await click('Choose BOOTSEL folder');
      expect(host.textContent).toContain('No drive selected'); expect(data.write).not.toHaveBeenCalled();
      data.pick.mockResolvedValueOnce({ name: 'RPI-RP2' });
      await click('Choose BOOTSEL folder');
      expect(confirm).toHaveBeenCalledOnce(); expect(data.write).not.toHaveBeenCalled();
      expect(host.textContent).toContain('Write cancelled');
      expect(confirm.mock.calls[0][0]).toContain('0x10000000–0x10000fff');
    } finally { confirm.mockRestore(); vi.unstubAllGlobals(); }
  });
  it('confirms exact destination, board, pages and sectors before writing the snapshot and requires manual verification', async () => {
    vi.stubGlobal('showDirectoryPicker', vi.fn());
    const drive = { name: 'RPI-RP2' }; const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    data.pick.mockResolvedValue(drive); data.write.mockResolvedValue({ drive: 'RPI-RP2' });
    try {
      await act(async () => root.render(createElement(PicoUploadDialog, { onClose: () => {} })));
      await selectBoard(picoW);
      const bytes = uf2(); await chooseFile(validFile(bytes)); bytes[0] = 0;
      expect(host.textContent).toContain('0x10000100–0x100001ff');
      expect(host.textContent).toContain('0x10000000–0x10000fff');
      await click('Choose BOOTSEL folder');
      expect(confirm.mock.calls[0][0]).toContain('Raspberry Pi Pico W');
      expect(confirm.mock.calls[0][0]).toContain('Selected folder name (full path hidden by browser): RPI-RP2');
      expect(confirm.mock.calls[0][0]).toContain('Source file: local.uf2');
      expect(confirm.mock.calls[0][0]).toContain('Entire affected sectors will be erased');
      expect(data.pick.mock.invocationCallOrder[0]).toBeLessThan(confirm.mock.invocationCallOrder[0]);
      expect(confirm.mock.invocationCallOrder[0]).toBeLessThan(data.write.mock.invocationCallOrder[0]);
      expect(data.write).toHaveBeenCalledWith(drive, expect.any(Uint8Array), expect.stringMatching(/^minis-[0-9a-f]{32}\.uf2$/));
      expect(confirm.mock.calls[0][0]).toContain(`New output name: ${data.write.mock.calls[0][2]}`);
      expect([...data.write.mock.calls[0][1]]).toEqual([...uf2()]);
      expect(host.textContent).toContain('verify manually');
    } finally { confirm.mockRestore(); vi.unstubAllGlobals(); }
  });
  it('keeps warnings ahead of bounded range summaries and sanitizes the source filename', async () => {
    vi.stubGlobal('showDirectoryPicker', vi.fn());
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    data.pick.mockResolvedValue({ name: 'RPI\nRP2' });
    const bytes = new Uint8Array(96 * 512); const view = new DataView(bytes.buffer);
    for (let i = 0; i < 96; i++) {
      const o = i * 512; const address = 0x10000000 + Math.floor(i / 16) * 8192 + (i % 16) * 256;
      for (const [off, value] of [[0, 0x0a324655], [4, 0x9e5d5157], [8, 0x2000], [12, address], [16, 256], [20, i], [24, 96], [28, 0xe48bff56], [508, 0x0ab16f30]]) view.setUint32(o + off, value, true);
    }
    try {
      await act(async () => root.render(createElement(PicoUploadDialog, { onClose: () => {} })));
      await selectBoard(pico);
      await chooseFile({ ...validFile(bytes), name: 'foo\nbar\u202e.uf2' });
      await click('Choose BOOTSEL folder');
      const message = confirm.mock.calls[0][0]!;
      expect(message).toContain('Source file: foo?bar?.uf2');
      expect(message).toContain('Selected folder name (full path hidden by browser): RPI?RP2');
      expect(message).toContain('2 more ranges shown in the dialog');
      expect(message.indexOf('Entire affected sectors will be erased')).toBeLessThan(message.indexOf('0x10000000'));
      expect(data.write).not.toHaveBeenCalled();
    } finally { confirm.mockRestore(); vi.unstubAllGlobals(); }
  });
  it('reports an existing-file refusal and write/close failures without claiming success', async () => {
    vi.stubGlobal('showDirectoryPicker', vi.fn());
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    data.pick.mockResolvedValue({ name: 'RPI-RP2' });
    data.write.mockRejectedValueOnce(new Uf2DestinationExistsError('minis-duplicate.uf2')).mockRejectedValueOnce(new Error('close failed')).mockRejectedValueOnce(new Error('Filesystem operation timed out'));
    try {
      await act(async () => root.render(createElement(PicoUploadDialog, { onClose: () => {} })));
      await selectBoard(pico); await chooseFile(validFile());
      await click('Choose BOOTSEL folder'); expect(host.textContent).toContain('already exists');
      expect(host.textContent).toContain('no firmware was written');
      await click('Choose BOOTSEL folder'); expect(host.textContent).toContain('close failed');
      expect(host.textContent).toContain('may have been partially written');
      expect(host.textContent).not.toContain('Firmware file sent');
      await click('Choose BOOTSEL folder'); expect(host.textContent).toContain('timed out');
      expect(host.textContent).toContain('may still be in progress');
      expect(data.pick).toHaveBeenCalledTimes(3);
    } finally { confirm.mockRestore(); vi.unstubAllGlobals(); }
  });

});
