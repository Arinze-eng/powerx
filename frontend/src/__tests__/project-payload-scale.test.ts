// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildLoadPayload } from '../pages/ProjectByIdPage';
import { useSimulatorStore } from '../store/useSimulatorStore';
import type { BoardInstance } from '../types/board';
import { buildSavePayload, computeProjectStateHash } from '../utils/projectPayload';

const board = (extra: Partial<BoardInstance> = {}): BoardInstance => ({
  id: 'board-1',
  boardKind: 'arduino-uno',
  x: 30,
  y: 40,
  running: false,
  compiledProgram: null,
  serialOutput: '',
  serialBaudRate: 0,
  serialMonitorOpen: false,
  activeFileGroupId: 'group-board-1',
  languageMode: 'arduino',
  ...extra,
});

const setBoard = (b: BoardInstance) =>
  useSimulatorStore.setState({ boards: [b], activeBoardId: b.id, components: [], wires: [] });
const savedBoard = () => JSON.parse(buildSavePayload().boards_json as string)[0];

beforeEach(() => {
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1),
  );
  setBoard(board());
});
afterEach(() => vi.unstubAllGlobals());

describe('project payload board scale', () => {
  it('keeps the default board snapshot and hash unchanged for identity scale', () => {
    const baseline = buildSavePayload().boards_json;
    const hash = computeProjectStateHash();
    expect(baseline).toBe(
      '[{"id":"board-1","boardKind":"arduino-uno","x":30,"y":40,"activeFileGroupId":"group-board-1","languageMode":"arduino","serialBaudRate":0}]',
    );
    setBoard(board({ scale: 1 }));
    expect(buildSavePayload().boards_json).toBe(baseline);
    expect(computeProjectStateHash()).toBe(hash);
  });

  it('preserves non-default scales on both unseated and seated boards', () => {
    setBoard(board({ scale: 0.7 }));
    expect(savedBoard()).toMatchObject({ scale: 0.7 });
    expect(savedBoard()).not.toHaveProperty('seatedOn');
    setBoard(board({ scale: 0.75, seatedOn: 'bb1' }));
    expect(savedBoard()).toMatchObject({ scale: 0.75, seatedOn: 'bb1' });
    expect(buildSavePayload().boards_json).toBe(
      '[{"id":"board-1","boardKind":"arduino-uno","x":30,"y":40,"seatedOn":"bb1","scale":0.75,"activeFileGroupId":"group-board-1","languageMode":"arduino","serialBaudRate":0}]',
    );
    setBoard(board({ scale: 1, seatedOn: 'bb1' }));
    expect(savedBoard()).toHaveProperty('seatedOn', 'bb1');
    expect(savedBoard()).not.toHaveProperty('scale');
    setBoard(board({ scale: 1.5 }));
    expect(savedBoard()).toHaveProperty('scale', 1.5);
  });

  it.each([0, -1, NaN, Infinity, -Infinity, null, '0.7'])('omits invalid scale %s', (scale) => {
    const baseline = computeProjectStateHash();
    setBoard(board({ scale: scale as number }));
    expect(savedBoard()).not.toHaveProperty('scale');
    expect(computeProjectStateHash()).toBe(baseline);
    setBoard(board({ seatedOn: 'bb1', scale: scale as number }));
    expect(savedBoard()).toHaveProperty('seatedOn', 'bb1');
    expect(savedBoard()).not.toHaveProperty('scale');
  });

  it('marks unseated scale changes dirty and returns to the original hash', () => {
    const baseline = computeProjectStateHash();
    setBoard(board({ scale: 0.7 }));
    const scaled = computeProjectStateHash();
    expect(scaled).not.toBe(baseline);
    setBoard(board({ scale: 0.8 }));
    expect(computeProjectStateHash()).not.toBe(scaled);
    setBoard(board({ scale: 1 }));
    expect(computeProjectStateHash()).toBe(baseline);
  });

  it('round-trips an unseated scaled board through save, parse, and restore', () => {
    setBoard(board({ scale: 0.7 }));
    const payload = buildSavePayload();
    const parsed = buildLoadPayload(payload as never);
    expect(parsed.boards[0].scale).toBe(0.7);
    setBoard(board({ id: 'other' }));
    useSimulatorStore.getState().loadProjectState(parsed);
    expect(useSimulatorStore.getState().boards[0]).toMatchObject({ id: 'board-1', scale: 0.7 });
    expect(savedBoard()).toHaveProperty('scale', 0.7);
  });
});
