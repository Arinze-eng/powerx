// @vitest-environment jsdom
/**
 * Exporting a project as .vlx must be reachable, and what it produces must
 * be importable.
 *
 * Reported from velxio.dev: "It's not possible to export Project as .vlx".
 * It was true. The .vlx writer existed and was reachable from exactly two
 * places a web user never touches: the OSS save button (which the pro
 * overlay replaces with the server save modal at load time) and the desktop
 * app's native menu. The File menu's only project export produced a Wokwi
 * .zip. So the format could be imported (PROJECT_FILE_ACCEPT lists .vlx)
 * but never produced.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { buildVlxBlob, parseVlxFile } from '../utils/vlxFile';
import { PROJECT_FILE_ACCEPT_DESKTOP, projectFileAccept, importProjectFile } from '../utils/importProject';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(resolve(here, '..', p), 'utf8');

beforeEach(() => {
  useSimulatorStore.setState({
    components: [],
    wires: [],
    boards: [
      {
        id: 'arduino-uno',
        boardKind: 'arduino-uno',
        x: 0,
        y: 0,
        activeFileGroupId: 'group-arduino-uno',
        languageMode: 'arduino',
      } as never,
    ],
    activeBoardId: 'arduino-uno',
  } as never);
  useEditorStore
    .getState()
    .createFileGroup('group-arduino-uno', [
      { name: 'sketch.ino', content: 'void setup(){}\nvoid loop(){}\n' },
    ]);
});

describe('the .vlx export command', () => {
  it('is wired end to end: type, menu item, handler, registration', () => {
    expect(read('lib/editorCommands.ts')).toContain("'project.exportVlx'");

    const menu = read('components/editor/EditorMenuBar.tsx');
    expect(menu).toContain("id: 'project.exportVlx'");
    // Next to the .zip one, not hidden somewhere else in the menu.
    expect(menu.indexOf("'project.exportVlx'")).toBeLessThan(menu.indexOf("'project.export'"));

    const toolbar = read('components/editor/EditorToolbar.tsx');
    expect(toolbar).toContain('handleExportVlx');
    expect(toolbar).toContain("registerEditorCommand('project.exportVlx'");
    // Chip files sync on a debounce; the handler must flush before reading.
    const handler = toolbar.slice(toolbar.indexOf('const handleExportVlx'));
    expect(handler.slice(0, 600)).toContain('flushChipFileSync()');
  });

  it('is offered in every locale', () => {
    for (const loc of ['en', 'es', 'pt-br', 'it', 'fr', 'zh-cn', 'de', 'ja', 'ru']) {
      const j = JSON.parse(read(`i18n/locales/${loc}/common2.json`));
      const label = j.editor.toolbar.exportVlxLabel;
      expect(label, `${loc} exportVlxLabel`).toBeTruthy();
      expect(label, `${loc} names the format`).toContain('.vlx');
    }
  });

  it('produces a payload the importer accepts', async () => {
    const blob = buildVlxBlob({ name: 'my-project' });
    const file = new File([await blob.text()], 'my-project.vlx', { type: 'application/json' });
    const payload = await parseVlxFile(file);
    expect(payload.boards[0].boardKind).toBe('arduino-uno');
    expect(payload.fileGroups['group-arduino-uno'][0].name).toBe('sketch.ino');
  });

  it('the open dialog still accepts what the export writes', () => {
    // Desktop keeps a real filter — it is honoured there and hides
    // unrelated files.
    expect(PROJECT_FILE_ACCEPT_DESKTOP).toBe('.vlx,.zip');
    // Never a MIME type: iOS maps an `.vlx` to nothing, and a MIME entry
    // would filter out the very file the app just exported.
    expect(PROJECT_FILE_ACCEPT_DESKTOP).not.toContain('application/json');
    expect(PROJECT_FILE_ACCEPT_DESKTOP).not.toContain('application/zip');
  });

  it('drops the accept filter on touch platforms, where the OS picker would hide .vlx', () => {
    // The reported bug: `accept=".vlx,.zip"` collapsed to "zip only" on iOS
    // and Android because neither OS can map `.vlx` to a MIME type, so the
    // user's downloaded project sat greyed out and untappable in Files.
    const ua = navigator.userAgent;
    const setUA = (value: string, touchPoints?: number) => {
      Object.defineProperty(navigator, 'userAgent', { value, configurable: true });
      if (touchPoints !== undefined) {
        Object.defineProperty(navigator, 'maxTouchPoints', {
          value: touchPoints,
          configurable: true,
        });
      }
    };

    try {
      // iPhone without the "Mobile" token still counts (iPadOS desktop UA).
      setUA(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
      );
      expect(projectFileAccept()).toBe('');

      setUA('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile');
      expect(projectFileAccept()).toBe('');

      // iPadOS 13+ claims to be a Mac; only touch points give it away.
      setUA('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 5);
      expect(projectFileAccept()).toBe('');

      // A real desktop Mac keeps the filter.
      setUA('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 0);
      expect(projectFileAccept()).toBe(PROJECT_FILE_ACCEPT_DESKTOP);

      setUA('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120');
      expect(projectFileAccept()).toBe(PROJECT_FILE_ACCEPT_DESKTOP);
    } finally {
      Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
    }
  });
});

describe('importing a .vlx whose metadata lies', () => {
  /**
   * Android's DocumentsProvider (Downloads, Drive, some file managers) can
   * hand over a File whose `name` has lost its extension and whose `type` is
   * empty. iOS Files reports a downloaded `.vlx` as
   * `application/octet-stream`. Both used to fail with "unsupported project
   * file" even though the bytes were a perfectly valid project.
   */
  const vlxJson = async () =>
    JSON.stringify({
      format: 'velxio-project',
      version: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      name: 'inverter-24v-5kw',
      boards: [
        {
          id: 'arduino-uno',
          boardKind: 'arduino-uno',
          x: 0,
          y: 0,
          activeFileGroupId: 'group-arduino-uno',
          languageMode: 'arduino',
        },
      ],
      fileGroups: {
        'group-arduino-uno': [{ name: 'sketch.ino', content: 'void setup(){}\nvoid loop(){}\n' }],
      },
      components: [],
      wires: [],
      activeBoardId: 'arduino-uno',
    });

  it('loads by content when the name has no extension and the type is empty', async () => {
    const file = new File([await vlxJson()], 'inverter-24v-5kw', { type: '' });
    const result = await importProjectFile(file);
    expect(result.kind).toBe('vlx');
    expect(useSimulatorStore.getState().boards[0].boardKind).toBe('arduino-uno');
  });

  it('loads when iOS reports application/octet-stream', async () => {
    const file = new File([await vlxJson()], 'inverter-24v-5kw', {
      type: 'application/octet-stream',
    });
    const result = await importProjectFile(file);
    expect(result.kind).toBe('vlx');
  });

  it('still refuses something that is neither a project nor a zip', async () => {
    const file = new File(['not a project at all'], 'notes', { type: 'text/plain' });
    await expect(importProjectFile(file)).rejects.toThrow(/Unsupported project file/);
  });
});
