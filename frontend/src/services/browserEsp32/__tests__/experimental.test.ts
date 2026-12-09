import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExperimentalPocCompiler, POC_PROFILE, MAX_SKETCH_BYTES } from '../experimental';
import { validSketchSource } from '../sketchPolicy';

const request = (content = 'void setup(){} void loop(){}') => ({
  board: POC_PROFILE.board,
  output: 'elf' as const,
  file: { name: 'sketch.ino', content },
});
afterEach(() => vi.unstubAllGlobals());

describe('experimental ESP32 single-sketch profile', () => {
  it('is disabled by default without creating a Worker', async () => {
    const Worker = vi.fn();
    vi.stubGlobal('Worker', Worker);
    const client = createExperimentalPocCompiler();
    expect(client.availability().status).toBe('disabled');
    await expect(client.compile(request())).rejects.toMatchObject({ code: 'disabled' });
    expect(Worker).not.toHaveBeenCalled();
  });
  it('rejects unsupported options, board, output, file and source before worker creation', async () => {
    const Worker = vi.fn();
    vi.stubGlobal('Worker', Worker);
    const client = createExperimentalPocCompiler(true);
    for (const bad of [
      { ...request(), board: 'esp32:esp32:esp32s3' },
      { ...request(), output: 'bin' },
      { ...request(), libraries: ['WiFi'] },
      { ...request(), file: { ...request().file, name: 'other.ino' } },
      { ...request(), file: { ...request().file, extra: true } },
      request('#include <WiFi.h>'),
      request('x'.repeat(MAX_SKETCH_BYTES + 1)),
    ])
      await expect(client.compile(bad as never)).rejects.toMatchObject({ code: 'unsupported' });
    expect(Worker).not.toHaveBeenCalled();
  });
  it('enforces byte bounds and conservative preprocessing restrictions', () => {
    expect(validSketchSource('x'.repeat(MAX_SKETCH_BYTES))).toBe(true);
    expect(validSketchSource('é'.repeat(MAX_SKETCH_BYTES / 2 + 1))).toBe(false);
    for (const src of [
      '',
      'a\0b',
      '#include <WiFi.h>',
      '%:include <x>',
      '??=include <x>',
      'foo\\\nbar',
    ])
      expect(validSketchSource(src)).toBe(false);
    expect(
      validSketchSource(
        '#include <Arduino.h>\n#define LED 2\n#undef LED\nvoid setup(){} void loop(){}',
      ),
    ).toBe(true);
    for (const src of [
      '#if 1',
      '#pragma GCC optimize("O3")',
      '#include "Arduino.h"',
      '#include <WiFi.h>',
      '#define X(a,b) a ## b',
      '??/\n#include <x>',
    ])
      expect(validSketchSource(src)).toBe(false);
  });
});
