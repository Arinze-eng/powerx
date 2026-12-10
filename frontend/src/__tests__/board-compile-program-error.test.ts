/**
 * A program the GitHub builder could not run is a note in the compile log.
 * It must never fail the compile, and an empty reason must write nothing.
 */
import { describe, expect, it } from 'vitest';
import { programErrorLines } from '../utils/boardCompile';

describe('programErrorLines', () => {
  it('returns no lines when the builder ran the program or said nothing', () => {
    expect(programErrorLines({})).toEqual([]);
    expect(programErrorLines({ program_error: null })).toEqual([]);
    expect(programErrorLines({ program_error: '   ' })).toEqual([]);
  });

  it('labels a single-line reason for the compile log', () => {
    expect(
      programErrorLines({ program_error: 'QEMU boot did not reach the loop' }),
    ).toEqual(['Program not run in the builder: QEMU boot did not reach the loop']);
  });

  it('keeps every line of a multi-line reason and drops blank ones', () => {
    expect(
      programErrorLines({ program_error: 'QEMU exited early\n\nsee qemu.log' }),
    ).toEqual([
      'Program not run in the builder: QEMU exited early',
      'see qemu.log',
    ]);
  });
});
