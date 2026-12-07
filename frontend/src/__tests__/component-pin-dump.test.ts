// @vitest-environment jsdom
/**
 * Opt-in dump of every part's and board's pin names, for the assistant's
 * component skill. Skipped unless POWERX_DUMP_DIR is set:
 *
 *   POWERX_DUMP_DIR=/tmp/pins npx vitest run src/__tests__/component-pin-dump.test.ts
 *   python3 backend/scripts/build_component_skill.py --pins-dir /tmp/pins
 *
 * Writes pins.json (parts) and board-pins.json (boards, with sizes). The
 * generator reads both. Boards with no pins (Linux-only QEMU boards) come back
 * with `defined: false`; the generator documents them as not wirable.
 */
import { describe, it } from 'vitest';
import fs from 'fs';
import path from 'path';

const dir = process.env.POWERX_DUMP_DIR;

describe.skipIf(!dir)('component pin dump', () => {
  it('writes pins.json and board-pins.json', async () => {
    const ImageDataShim = class {
      data: unknown;
      width: number;
      height: number;
      constructor(d: unknown, w: number, h?: number) {
        this.data = d;
        this.width = w;
        this.height = h ?? 0;
      }
    };
    (globalThis as any).ImageData ??= ImageDataShim;
    (globalThis as any).HTMLCanvasElement.prototype.getContext ??= () => null;

    // Register every custom element the pin lookup needs.
    await import('@wokwi/elements');
    await import('../components/velxio-components/IC74HC595');
    await import('../components/velxio-components/LogicGateElements');
    await import('../components/velxio-components/TransistorElements');
    await import('../components/velxio-components/OpAmpElements');
    await import('../components/velxio-components/PowerElements');
    await import('../components/velxio-components/DiodeElements');
    await import('../components/velxio-components/RelayElements');
    await import('../components/velxio-components/LogicICElements');
    await import('../components/velxio-components/MotorDriverElements');
    await import('../components/velxio-components/FlipFlopElements');
    await import('../components/velxio-components/RaspberryPi3Element');
    await import('../components/velxio-components/RaspberryPi4Element');
    await import('../components/velxio-components/RaspberryPi5Element');
    await import('../components/velxio-components/Attiny85Element');
    await import('../components/velxio-components/Bmp280Element');
    await import('../components/velxio-components/Ds3231Element');
    await import('../components/velxio-components/GpsNeo6mElement');
    await import('../components/velxio-components/EPaperElement');
    await import('../velxio-elements');
    await import('../components/velxio-components/Esp32Element');
    await import('../components/velxio-components/PiPicoWElement');
    await import('../components/velxio-components/Stm32BluePillElement');
    await import('../components/velxio-components/Ssd1306I2cElement');

    const root = path.resolve(__dirname, '../..');
    const meta = JSON.parse(fs.readFileSync(path.join(root, 'public/components-metadata.json'), 'utf8')).components;
    const settle = () => new Promise((r) => setTimeout(r, 50));

    const out: Record<string, unknown> = {};
    for (const c of meta) {
      try {
        const el: any = document.createElement(c.tagName);
        document.body.appendChild(el);
        await settle();
        out[c.id] = {
          tagName: c.tagName,
          pins: (el.pinInfo ?? []).map((p: { name: string }) => p.name),
          defined: !!customElements.get(c.tagName),
        };
        el.remove();
      } catch (e) {
        out[c.id] = { tagName: c.tagName, error: String(e) };
      }
    }

    const { BOARD_KIND_LABELS } = await import('../types/board');
    const { listProBoards } = await import('../lib/proBoardRegistry');
    const { boardSize } = await import('../utils/boardGeometry');
    const BOARD_TAG: Record<string, string> = {
      'arduino-uno': 'wokwi-arduino-uno',
      'arduino-nano': 'wokwi-arduino-nano',
      'arduino-mega': 'wokwi-arduino-mega',
      'raspberry-pi-pico': 'velxio-pi-pico',
      'pi-pico-w': 'velxio-pi-pico-w',
      esp32: 'velxio-esp32',
      'esp32-devkit-c-v4': 'velxio-esp32',
      'esp32-cam': 'velxio-esp32',
      'wemos-lolin32-lite': 'velxio-esp32',
      'esp32-s3': 'velxio-esp32',
      'xiao-esp32-s3': 'velxio-esp32',
      'arduino-nano-esp32': 'velxio-esp32',
      'esp32-c3': 'velxio-esp32',
      'xiao-esp32-c3': 'velxio-esp32',
      'aitewinrobot-esp32c3-supermini': 'velxio-esp32',
      'stm32-bluepill': 'velxio-stm32-bluepill',
      'stm32-blackpill': 'velxio-stm32-blackpill',
      'stm32-bluepill-f103cb': 'velxio-stm32-bluepill-f103cb',
      'stm32-blackpill-f401': 'velxio-stm32-blackpill-f401',
      'stm32-f4-discovery': 'velxio-stm32-f4-discovery',
      'stm32-olimex-h405': 'velxio-stm32-olimex-h405',
      'stm32-netduino-plus2': 'velxio-stm32-netduino-plus2',
      'stm32-netduino2': 'velxio-stm32-netduino2',
      'raspberry-pi-zero': 'velxio-raspberry-pi-zero',
      'raspberry-pi-1': 'velxio-raspberry-pi-1',
      'raspberry-pi-2': 'velxio-raspberry-pi-2',
      'raspberry-pi-3': 'velxio-raspberry-pi-3',
      'raspberry-pi-4': 'velxio-raspberry-pi-4',
      'raspberry-pi-5': 'velxio-raspberry-pi-5',
      attiny85: 'velxio-attiny85',
    };
    const pro = listProBoards() as Array<{ kind: string; tag: string; label: string }>;
    const boardOut: Record<string, unknown> = {};
    const kinds = [...new Set([...Object.keys(BOARD_KIND_LABELS), ...pro.map((b) => b.kind)])];
    for (const kind of kinds) {
      const tag = BOARD_TAG[kind] ?? pro.find((b) => b.kind === kind)?.tag;
      try {
        const el: any = document.createElement(tag as string);
        el.setAttribute('board-kind', kind);
        document.body.appendChild(el);
        await settle();
        boardOut[kind] = {
          tag,
          label: (BOARD_KIND_LABELS as Record<string, string>)[kind] ?? pro.find((b) => b.kind === kind)?.label ?? kind,
          size: boardSize(kind),
          pins: (el.pinInfo ?? []).map((p: { name: string }) => p.name),
          defined: !!customElements.get(tag as string),
        };
        el.remove();
      } catch (e) {
        boardOut[kind] = { tag, error: String(e) };
      }
    }

    fs.mkdirSync(dir as string, { recursive: true });
    fs.writeFileSync(path.join(dir as string, 'pins.json'), JSON.stringify(out, null, 1));
    fs.writeFileSync(path.join(dir as string, 'board-pins.json'), JSON.stringify(boardOut, null, 1));
  }, 120_000);
});
