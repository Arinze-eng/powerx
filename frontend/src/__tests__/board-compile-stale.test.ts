import { describe, it, expect } from 'vitest';
import { fingerprintSources } from '../utils/sourceFingerprint';
import { compileOptionsForBoard, compileTargetForBoard } from '../utils/boardCompile';
import type { BoardInstance, BoardKind } from '../types/board';

const board = { languageMode: 'arduino' as const, boardOptions: undefined };

describe('fingerprintSources (stale-build detection for Flash)', () => {
  it('is stable for identical inputs regardless of file order', () => {
    const a = fingerprintSources(board, [
      { name: 'sketch.ino', content: 'void setup(){}' },
      { name: 'util.h', content: '#pragma once' },
    ]);
    const b = fingerprintSources(board, [
      { name: 'util.h', content: '#pragma once' },
      { name: 'sketch.ino', content: 'void setup(){}' },
    ]);
    expect(a).toBe(b);
  });

  it('changes when a file body, a file name, the language or the options change', () => {
    const base = fingerprintSources(board, [{ name: 'sketch.ino', content: 'a' }]);
    expect(fingerprintSources(board, [{ name: 'sketch.ino', content: 'b' }])).not.toBe(base);
    expect(fingerprintSources(board, [{ name: 'main.ino', content: 'a' }])).not.toBe(base);
    expect(
      fingerprintSources({ ...board, languageMode: 'espidf' }, [{ name: 'sketch.ino', content: 'a' }]),
    ).not.toBe(base);
    expect(
      fingerprintSources(
        { ...board, boardOptions: { flashSize: '8MB' } as never },
        [{ name: 'sketch.ino', content: 'a' }],
      ),
    ).not.toBe(base);
  });

  it('changes when a library is pinned to another version or SPIFFS bytes change', () => {
    const files = [{ name: 'sketch.ino', content: 'void setup(){}' }];
    const settings = {
      ...board,
      libraries: ['Servo@1.0.0'],
      spiffsFiles: [{ name: 'data.txt', contentB64: 'YQ==', size: 1 }],
    };
    const compiled = fingerprintSources(settings, files);
    expect(fingerprintSources({ ...settings, libraries: ['Servo@1.1.0'] }, files)).not.toBe(compiled);
    const spiffsFiles = [{ ...settings.spiffsFiles[0], contentB64: 'Yg==' }];
    expect(fingerprintSources({ ...settings, spiffsFiles }, files)).not.toBe(compiled);
    expect(fingerprintSources({ ...settings, spiffsFiles: [...settings.spiffsFiles] }, files)).toBe(compiled);
  });

  it('tells a board without a manifest from one with an empty manifest, and keeps the old fingerprint without one', () => {
    const files = [{ name: 'sketch.ino', content: 'void setup(){}' }];
    const none = fingerprintSources(board, files);
    expect(fingerprintSources({ ...board, libraries: undefined }, files)).toBe(none);
    expect(fingerprintSources({ ...board, libraries: null as never }, files)).toBe(none);
    // [] builds scoped to no library, null scan-all (services/compilation manifestFieldFor).
    expect(fingerprintSources({ ...board, libraries: [] }, files)).not.toBe(none);
  });
});

describe('Raspberry Pi GitHub Actions compile targets', () => {
  const board = (boardKind: BoardKind, languageMode = 'arduino'): BoardInstance => ({
    boardKind,
    languageMode,
  } as BoardInstance);

  it('uses a Linux target for every supported Raspberry Pi computer board', () => {
    const kinds = [
      'raspberry-pi-zero', 'raspberry-pi-1', 'raspberry-pi-2',
      'raspberry-pi-3', 'raspberry-pi-4', 'raspberry-pi-5',
    ] as BoardKind[];
    for (const kind of kinds) {
      expect(compileTargetForBoard(board(kind))).toBe(`raspberry-pi:linux:${kind}`);
      expect(compileOptionsForBoard(board(kind)).language).toBe('python');
    }
  });

  it('preserves Pico FQBNs and selects Arduino or MicroPython validation', () => {
    const pico = board('raspberry-pi-pico');
    const picoW = board('pi-pico-w');
    expect(compileTargetForBoard(pico)).toBe('rp2040:rp2040:rpipico');
    expect(compileTargetForBoard(picoW)).toBe('rp2040:rp2040:rpipicow');
    // The builder workflow validates language exactly: a Pico accepts
    // 'arduino' or 'micropython'. Sending undefined relied on the backend
    // defaulting it to 'arduino' — say it explicitly.
    expect(compileOptionsForBoard(pico).language).toBe('arduino');
    expect(compileOptionsForBoard(board('raspberry-pi-pico', 'micropython')).language).toBe('micropython');
    expect(compileOptionsForBoard(board('pi-pico-w', 'micropython')).language).toBe('micropython');
  });

  it('sends python for every Linux Pi board, whatever the languageMode', () => {
    // The workflow rejects anything but 'python' for raspberry-pi-{zero,1..5},
    // and those boards have no Python languageMode ('arduino' by default).
    const kinds = [
      'raspberry-pi-zero', 'raspberry-pi-1', 'raspberry-pi-2',
      'raspberry-pi-3', 'raspberry-pi-4', 'raspberry-pi-5',
    ] as BoardKind[];
    for (const kind of kinds) {
      expect(compileOptionsForBoard(board(kind)).language).toBe('python');
    }
  });
});
