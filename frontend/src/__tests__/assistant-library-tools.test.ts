// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeAssistantTool } from '../components/assistant/assistantTools';
import { resetDesignLoop, setDesignLocked } from '../components/assistant/designLoop';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useEditorStore } from '../store/useEditorStore';
import * as libraryService from '../services/libraryService';
import * as micropythonLibs from '../services/micropythonLibs';

vi.mock('../services/libraryService', () => ({
  installLibrary: vi.fn(),
  searchLibraries: vi.fn(),
  getInstalledLibraries: vi.fn(),
  getCustomLibraries: vi.fn(),
}));
vi.mock('../services/micropythonLibs', () => ({
  fetchMpyPackage: vi.fn(),
  searchMpyPackages: vi.fn(),
  writeFilesIntoGroup: vi.fn(),
}));
vi.mock('../utils/analytics', () => ({ trackInstallLibrary: vi.fn() }));

const initialSim = useSimulatorStore.getState();
const initialEditor = useEditorStore.getState();
const call = (name: string, args: object = {}) => executeAssistantTool(name, JSON.stringify(args));

/** Place an Uno and return its id. The Uno is the active board. */
async function placeUno(): Promise<string> {
  const placed = await call('add_board', { type: 'arduino-uno', x: 40, y: 40 });
  expect(placed.ok).toBe(true);
  return placed.data.id as string;
}

const boardById = (id: string) => useSimulatorStore.getState().boards.find((b) => b.id === id)!;

beforeEach(() => {
  vi.mocked(libraryService.installLibrary).mockReset();
  vi.mocked(libraryService.searchLibraries).mockReset();
  vi.mocked(micropythonLibs.fetchMpyPackage).mockReset();
  vi.mocked(micropythonLibs.searchMpyPackages).mockReset();
  vi.mocked(micropythonLibs.writeFilesIntoGroup).mockReset();
});

afterEach(() => {
  resetDesignLoop();
  useSimulatorStore.setState(initialSim, true);
  useEditorStore.setState(initialEditor, true);
});

describe('install_library on an Arduino-style board', () => {
  it('installs the library and declares it on the active board', async () => {
    const id = await placeUno();
    vi.mocked(libraryService.installLibrary).mockResolvedValue({ success: true, requested_version: undefined });

    const result = await call('install_library', { name: 'Adafruit SSD1306' });

    expect(libraryService.installLibrary).toHaveBeenCalledWith('Adafruit SSD1306', undefined);
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ installed: 'Adafruit SSD1306', already_declared: false, libraries: ['Adafruit SSD1306'] });
    expect(boardById(id).libraries).toEqual(['Adafruit SSD1306']);
  });

  it('passes a pinned version through and reports it back', async () => {
    await placeUno();
    vi.mocked(libraryService.installLibrary).mockResolvedValue({ success: true, requested_version: '2.1.0' });

    const result = await call('install_library', { name: 'Servo', version: '2.1.0' });

    expect(libraryService.installLibrary).toHaveBeenCalledWith('Servo', '2.1.0');
    expect(result.data.requested_version).toBe('2.1.0');
  });

  it('does not declare a library twice, whatever its spacing or case', async () => {
    const id = await placeUno();
    vi.mocked(libraryService.installLibrary).mockResolvedValue({ success: true });
    await call('install_library', { name: 'Adafruit_SSD1306' });

    const again = await call('install_library', { name: 'adafruit ssd1306' });

    expect(again.ok).toBe(true);
    expect(again.data.already_declared).toBe(true);
    expect(boardById(id).libraries).toEqual(['Adafruit_SSD1306']);
  });

  it('reports a failed install and declares nothing', async () => {
    const id = await placeUno();
    vi.mocked(libraryService.installLibrary).mockResolvedValue({ success: false, error: 'Library not found' });

    const result = await call('install_library', { name: 'NoSuchLib' });

    expect(result.ok).toBe(false);
    expect(result.data.error).toBe('Library not found');
    expect(boardById(id).libraries ?? []).toEqual([]);
  });

  it('goes ahead while the design is locked, since it changes no hardware', async () => {
    const id = await placeUno();
    setDesignLocked(true);
    vi.mocked(libraryService.installLibrary).mockResolvedValue({ success: true });

    const result = await call('install_library', { name: 'Servo' });

    expect(result.ok).toBe(true);
    expect(libraryService.installLibrary).toHaveBeenCalledWith('Servo', undefined);
    expect(boardById(id).libraries).toEqual(['Servo']);
  });

  it('needs a board', async () => {
    // The store starts with a default Uno, so clear it to reach the no-board case.
    useSimulatorStore.setState({ boards: [], activeBoardId: null } as never, false);
    const result = await call('install_library', { name: 'Servo' });
    expect(result.ok).toBe(false);
    expect(libraryService.installLibrary).not.toHaveBeenCalled();
  });

  it('refuses an empty name', async () => {
    await placeUno();
    const result = await call('install_library', { name: '   ' });
    expect(result.ok).toBe(false);
    expect(libraryService.installLibrary).not.toHaveBeenCalled();
  });
});

describe('search_libraries', () => {
  it('returns the index results with a version and summary, capped', async () => {
    await placeUno();
    const many = Array.from({ length: 20 }, (_, i) => ({
      name: `Lib${i}`,
      latest: { version: `1.0.${i}`, sentence: `summary ${i}` },
    }));
    vi.mocked(libraryService.searchLibraries).mockResolvedValue(many as never);

    const result = await call('search_libraries', { query: ' servo ' });

    expect(libraryService.searchLibraries).toHaveBeenCalledWith('servo');
    expect(result.ok).toBe(true);
    const results = result.data.results as Array<{ name: string; version: string; summary: string }>;
    expect(result.data.total).toBe(20);
    expect(results).toHaveLength(15);
    expect(results[0]).toMatchObject({ name: 'Lib0', version: '1.0.0', summary: 'summary 0' });
  });

  it('returns an error when the index is unreachable', async () => {
    await placeUno();
    vi.mocked(libraryService.searchLibraries).mockRejectedValue(new Error('index down'));
    const result = await call('search_libraries', { query: 'servo' });
    expect(result.ok).toBe(false);
    expect(result.data.error).toBe('index down');
  });

  it('rejects an empty query without searching', async () => {
    await placeUno();
    const result = await call('search_libraries', { query: '  ' });
    expect(result.ok).toBe(false);
    expect(libraryService.searchLibraries).not.toHaveBeenCalled();
  });

  it('is not blocked by the design lock, since it changes nothing', async () => {
    await placeUno();
    setDesignLocked(true);
    vi.mocked(libraryService.searchLibraries).mockResolvedValue([]);
    const result = await call('search_libraries', { query: 'servo' });
    expect(result.ok).toBe(true);
  });
});

describe('list_libraries', () => {
  it('lists what the active board declares', async () => {
    await placeUno();
    vi.mocked(libraryService.installLibrary).mockResolvedValue({ success: true });
    await call('install_library', { name: 'Servo' });
    const result = await call('list_libraries');
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ language: 'arduino', libraries: ['Servo'] });
  });

  it('lists nothing for a board with no libraries', async () => {
    await placeUno();
    const result = await call('list_libraries');
    expect(result.data.libraries).toEqual([]);
  });
});

describe('MicroPython boards', () => {
  async function placeMicropython(): Promise<string> {
    const id = await placeUno();
    useSimulatorStore.getState().updateBoard(id, { languageMode: 'micropython' });
    return id;
  }

  it('searches micropython-lib', async () => {
    await placeMicropython();
    vi.mocked(micropythonLibs.searchMpyPackages).mockResolvedValue([
      { name: 'ssd1306', version: '0.1', description: 'OLED driver', author: '', license: 'MIT' },
    ]);
    const result = await call('search_libraries', { query: 'oled' });
    expect(micropythonLibs.searchMpyPackages).toHaveBeenCalledWith('oled');
    expect(result.data).toMatchObject({ language: 'micropython', results: [{ name: 'ssd1306', summary: 'OLED driver' }] });
  });

  it('installs a package by writing its files into the board file group', async () => {
    const id = await placeMicropython();
    const groupId = boardById(id).activeFileGroupId;
    vi.mocked(micropythonLibs.fetchMpyPackage).mockResolvedValue([{ path: 'ssd1306.py', content: '# driver' }]);
    vi.mocked(micropythonLibs.writeFilesIntoGroup).mockReturnValue(['ssd1306.py']);

    const result = await call('install_library', { name: 'ssd1306' });

    expect(micropythonLibs.fetchMpyPackage).toHaveBeenCalledWith('ssd1306');
    expect(micropythonLibs.writeFilesIntoGroup).toHaveBeenCalledWith(groupId, [{ path: 'ssd1306.py', content: '# driver' }]);
    expect(result.data).toMatchObject({ language: 'micropython', installed: 'ssd1306', files: ['ssd1306.py'] });
    expect(libraryService.installLibrary).not.toHaveBeenCalled();
  });

  it('refuses a version, since MicroPython packages have none here', async () => {
    await placeMicropython();
    const result = await call('install_library', { name: 'ssd1306', version: '1.0.0' });
    expect(result.ok).toBe(false);
    expect(micropythonLibs.fetchMpyPackage).not.toHaveBeenCalled();
  });

  it('lists the .py files in the board group instead of declared libraries', async () => {
    await placeMicropython();
    useEditorStore.getState().createFile('ssd1306.py');
    const result = await call('list_libraries');
    expect(result.data.language).toBe('micropython');
    expect(result.data.python_files).toEqual(expect.arrayContaining(['ssd1306.py']));
  });
});

describe('boards without the library manager', () => {
  it('refuses on an ESP-IDF board', async () => {
    const id = await placeUno();
    useSimulatorStore.getState().updateBoard(id, { languageMode: 'espidf' });
    const result = await call('install_library', { name: 'Servo' });
    expect(result.ok).toBe(false);
    expect(result.data.error).toMatch(/does not use the library manager/);
    expect(libraryService.installLibrary).not.toHaveBeenCalled();
  });
});
