// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildLoadPayload } from '../pages/ProjectByIdPage';
import { useSimulatorStore } from '../store/useSimulatorStore';
import type { BoardInstance } from '../types/board';
import { buildSavePayload } from '../utils/projectPayload';

const board = (id: string, libraries?: string[]): BoardInstance => ({
  id,
  boardKind: 'arduino-uno',
  x: 50,
  y: 50,
  running: false,
  compiledProgram: null,
  serialOutput: '',
  serialBaudRate: 0,
  serialMonitorOpen: false,
  activeFileGroupId: `group-${id}`,
  languageMode: 'arduino',
  ...(libraries === undefined ? {} : { libraries }),
});
const base = {
  board_type: 'arduino-uno',
  files: [],
  code: '',
  components_json: '[]',
  wires_json: '[]',
};
const parse = (boards: unknown[], libraries: unknown = ['stale']) =>
  buildLoadPayload({
    ...base,
    boards_json: JSON.stringify(boards),
    libraries_json: JSON.stringify(libraries),
  });

beforeEach(() =>
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1),
  ),
);
afterEach(() => vi.unstubAllGlobals());

describe('project manifest migration', () => {
  it('retains an explicit empty manifest and a missing manifest despite a stale project union, through load and save', () => {
    useSimulatorStore.setState({
      boards: [board('empty', []), board('absent')],
      activeBoardId: 'empty',
    });
    const saved = buildSavePayload();
    const loaded = buildLoadPayload({ ...base, ...saved, libraries_json: '["stale"]' });
    expect(loaded.boards.map((b) => b.libraries)).toEqual([[], undefined]);
    useSimulatorStore.getState().loadProjectState(loaded);
    const roundtrip = JSON.parse(buildSavePayload().boards_json!);
    expect(roundtrip[0].libraries).toEqual([]);
    expect(Object.hasOwn(roundtrip[1], 'libraries')).toBe(false);
    expect(JSON.parse(buildSavePayload().libraries_json!)).toEqual([]);
  });

  it('preserves absent, empty and nonempty manifests from a current saved project', () => {
    useSimulatorStore.setState({
      boards: [board('absent'), board('empty', []), board('full', ['Lib'])],
      activeBoardId: 'empty',
    });
    const saved = buildSavePayload();
    expect(JSON.parse(saved.libraries_json!)).toEqual(['Lib']);
    const loaded = buildLoadPayload({ ...base, ...saved });
    expect(loaded.boards.map((b) => b.libraries)).toEqual([undefined, [], ['Lib']]);
    useSimulatorStore.getState().loadProjectState(loaded);
    const roundtrip = JSON.parse(buildSavePayload().boards_json!);
    expect(Object.hasOwn(roundtrip[0], 'libraries')).toBe(false);
    expect(roundtrip.slice(1).map((b: BoardInstance) => b.libraries)).toEqual([[], ['Lib']]);
  });

  it('migrates a legacy project union to every board only when all local manifests are absent', () => {
    expect(parse([board('a'), board('b')], ['Old Lib']).boards.map((b) => b.libraries)).toEqual([
      ['Old Lib'],
      ['Old Lib'],
    ]);
    const legacy = buildLoadPayload({ ...base, libraries_json: '["Old Lib"]' });
    expect(legacy.boards[0].libraries).toEqual(['Old Lib']);
  });

  it('does not create manifests for missing or empty legacy union', () => {
    expect(parse([board('a')], []).boards[0].libraries).toBeUndefined();
    expect(
      buildLoadPayload({ ...base, boards_json: JSON.stringify([board('a')]) }).boards[0].libraries,
    ).toBeUndefined();
  });

  it('keeps malformed local manifests for store validation rather than replacing them with a union', () => {
    const loaded = parse([{ ...board('a'), libraries: null }]);
    expect(loaded.boards[0].libraries).toBeNull();
    expect(() => useSimulatorStore.getState().loadProjectState(loaded)).toThrow(
      /Invalid library manifest/,
    );
  });

  it('does not synthesize a board from a legacy union for an explicit empty boards list', () => {
    expect(parse([], ['Old Lib']).boards).toEqual([]);
  });
});
