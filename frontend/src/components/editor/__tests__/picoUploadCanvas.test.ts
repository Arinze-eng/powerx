// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PicoUploadDialog } from '../PicoUploadDialog';
import { useSimulatorStore } from '../../../store/useSimulatorStore';
import type { BoardInstance } from '../../../types/board';

const data = vi.hoisted(() => ({
  compile: vi.fn(), fingerprint: { value: 'fp-1' }, pick: vi.fn(), write: vi.fn(),
}));
vi.mock('../../../utils/boardCompile', async (original) => ({
  ...(await original<typeof import('../../../utils/boardCompile')>()),
  compileBoardForFlash: data.compile,
  currentSourceFingerprint: () => data.fingerprint.value,
}));
vi.mock('../../../utils/uf2Download', async (original) => ({
  ...(await original<typeof import('../../../utils/uf2Download')>()),
  pickBootselDrive: data.pick, writeUf2BytesToDrive: data.write,
}));
vi.mock('../../../hooks/useDialogFocus', () => ({ useDialogFocus: () => {} }));

const uf2 = (family = 0xe48bff56) => {
  const bytes = new Uint8Array(512);
  const view = new DataView(bytes.buffer);
  for (const [offset, value] of [[0, 0x0a324655], [4, 0x9e5d5157], [8, 0x2000], [12, 0x10000100], [16, 256], [20, 0], [24, 1], [28, family], [508, 0x0ab16f30]]) view.setUint32(offset, value, true);
  return bytes;
};
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

const picoBoard = (over: Partial<BoardInstance> = {}): BoardInstance => ({
  id: 'pico-1', name: 'Bench Pico', boardKind: 'raspberry-pi-pico', x: 0, y: 0, languageMode: 'arduino', ...over,
} as BoardInstance);

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  data.compile.mockReset(); data.pick.mockReset(); data.write.mockReset();
  data.fingerprint.value = 'fp-1';
  useSimulatorStore.setState({ boards: [picoBoard()], components: [], wires: [] } as never);
  vi.stubGlobal('showDirectoryPicker', vi.fn());
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
  useSimulatorStore.setState({ boards: [], components: [], wires: [] } as never);
});

const render = () => act(async () => root.render(createElement(PicoUploadDialog, { onClose: () => {} })));
const pickBoard = async (board: string) => {
  const select = host.querySelector('select')!;
  await act(async () => { select.value = board; select.dispatchEvent(new Event('change', { bubbles: true })); });
};
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(label))!;
const click = async (label: string) => { await act(async () => { button(label).click(); }); };
const compileOk = (bytes = uf2()) => data.compile.mockResolvedValue({ ok: true, program: 'hex', uf2: b64(bytes), wifiRewritten: false, elapsedMs: 1 });
const confirmSpy = (value = true) => vi.spyOn(window, 'confirm').mockReturnValue(value);
const writeButton = () => button('Choose BOOTSEL folder');

describe('Pico upload dialog: sketch on the canvas', () => {
  it('defaults to the canvas source and waits for a board choice', async () => {
    await render();
    const canvas = host.querySelector<HTMLInputElement>('input[value="canvas"]')!;
    expect(canvas.checked).toBe(true);
    expect(button('Compile sketch from canvas').disabled).toBe(true);
    expect(host.querySelector('#local-pico-uf2')).toBeNull();
    await pickBoard('raspberry-pi-pico');
    expect(button('Compile sketch from canvas').disabled).toBe(false);
    expect(host.textContent).toContain('Uses Bench Pico');
  });

  it('says so when no matching board is on the canvas', async () => {
    useSimulatorStore.setState({ boards: [picoBoard({ boardKind: 'pi-pico-w' })] } as never);
    await render();
    await pickBoard('raspberry-pi-pico');
    expect(host.textContent).toContain('No Raspberry Pi Pico on the canvas yet.');
    expect(button('Compile sketch from canvas').disabled).toBe(true);
  });

  it('compiles the canvas sketch for hardware, validates it, and writes exactly those bytes after confirmation', async () => {
    const bytes = uf2();
    compileOk(bytes);
    const drive = { name: 'RPI-RP2' };
    data.pick.mockResolvedValue(drive); data.write.mockResolvedValue({ drive: 'RPI-RP2' });
    const confirm = confirmSpy(true);
    await render(); await pickBoard('raspberry-pi-pico');
    await click('Compile sketch from canvas');
    expect(data.compile).toHaveBeenCalledOnce();
    expect(data.compile.mock.calls[0][0].id).toBe('pico-1');
    expect(data.compile.mock.calls[0][2]).toEqual({ record: false, forHardware: true });
    expect(host.textContent).toContain('Compiled Bench Pico on the canvas');
    await click('Choose BOOTSEL folder');
    expect(data.pick.mock.invocationCallOrder[0]).toBeLessThan(confirm.mock.invocationCallOrder[0]);
    expect(confirm.mock.calls[0][0]).toContain('Source file: Bench Pico on the canvas');
    expect(data.write).toHaveBeenCalledOnce();
    expect([...data.write.mock.calls[0][1]]).toEqual([...bytes]);
    expect(host.textContent).toContain('verify manually');
  });

  it('does not record the program on the simulator board', async () => {
    compileOk();
    const record = vi.spyOn(useSimulatorStore.getState(), 'compileBoardProgram');
    await render(); await pickBoard('raspberry-pi-pico');
    await click('Compile sketch from canvas');
    expect(record).not.toHaveBeenCalled();
  });

  it('refuses MicroPython boards without compiling', async () => {
    useSimulatorStore.setState({ boards: [picoBoard({ languageMode: 'micropython' })] } as never);
    await render(); await pickBoard('raspberry-pi-pico');
    expect(host.textContent).toContain('Switch it to Arduino mode');
    expect(button('Compile sketch from canvas').disabled).toBe(true);
    expect(data.compile).not.toHaveBeenCalled();
  });

  it('shows the compile error and never offers a write when the build fails', async () => {
    data.compile.mockResolvedValue({ ok: false, error: 'undefined reference to setup', elapsedMs: 1 });
    await render(); await pickBoard('raspberry-pi-pico');
    await click('Compile sketch from canvas');
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('undefined reference');
    expect(host.textContent).toContain('no firmware was written');
    expect(writeButton().disabled).toBe(true);
    expect(data.pick).not.toHaveBeenCalled();
  });

  it('refuses a successful build that produced no UF2', async () => {
    data.compile.mockResolvedValue({ ok: true, program: 'hex', uf2: null, wifiRewritten: false, elapsedMs: 1 });
    await render(); await pickBoard('raspberry-pi-pico');
    await click('Compile sketch from canvas');
    expect(host.textContent).toContain('produced no .uf2 file');
    expect(writeButton().disabled).toBe(true);
  });

  it('refuses a compiled UF2 that fails validation, for example a wrong family ID', async () => {
    compileOk(uf2(0x12345678));
    await render(); await pickBoard('raspberry-pi-pico');
    await click('Compile sketch from canvas');
    expect(host.textContent).toContain('non-RP2040 family ID');
    expect(writeButton().disabled).toBe(true);
  });

  it('refuses to write when the sketch changes between the compile and the write', async () => {
    compileOk();
    await render(); await pickBoard('raspberry-pi-pico');
    await click('Compile sketch from canvas');
    data.fingerprint.value = 'fp-2';
    await click('Choose BOOTSEL folder');
    expect(host.textContent).toContain('The sketch changed since it was compiled');
    expect(data.pick).not.toHaveBeenCalled();
    expect(data.write).not.toHaveBeenCalled();
  });

  it('refuses when the sketch changes while the drive picker is open', async () => {
    compileOk();
    let resolvePick!: (value: unknown) => void;
    data.pick.mockImplementation(() => new Promise((r) => { resolvePick = r; }));
    const confirm = confirmSpy(true);
    await render(); await pickBoard('raspberry-pi-pico');
    await click('Compile sketch from canvas');
    await click('Choose BOOTSEL folder');
    data.fingerprint.value = 'fp-edited';
    await act(async () => { resolvePick({ name: 'RPI-RP2' }); });
    expect(host.textContent).toContain('The sketch changed since it was compiled');
    expect(confirm).not.toHaveBeenCalled();
    expect(data.write).not.toHaveBeenCalled();
  });

  it('refuses when the board is removed from the canvas after compiling', async () => {
    compileOk();
    await render(); await pickBoard('raspberry-pi-pico');
    await click('Compile sketch from canvas');
    await act(async () => { useSimulatorStore.setState({ boards: [] } as never); });
    await click('Choose BOOTSEL folder');
    expect(host.textContent).toContain('no longer on the canvas');
    expect(data.pick).not.toHaveBeenCalled();
  });

  it('drops a canvas build when the source radio changes to the file option', async () => {
    compileOk();
    await render(); await pickBoard('raspberry-pi-pico');
    await click('Compile sketch from canvas');
    expect(writeButton().disabled).toBe(false);
    const file = host.querySelector<HTMLInputElement>('input[value="file"]')!;
    await act(async () => { file.click(); });
    expect(writeButton().disabled).toBe(true);
    expect(host.querySelector('#local-pico-uf2')).not.toBeNull();
  });

  it('does not write when the user cancels the confirmation', async () => {
    compileOk();
    data.pick.mockResolvedValue({ name: 'RPI-RP2' });
    confirmSpy(false);
    await render(); await pickBoard('raspberry-pi-pico');
    await click('Compile sketch from canvas');
    await click('Choose BOOTSEL folder');
    expect(data.write).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Write cancelled');
  });
});
