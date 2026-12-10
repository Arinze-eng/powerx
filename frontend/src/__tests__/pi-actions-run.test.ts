/**
 * Raspberry Pi runs through the GitHub Actions builder, not the QEMU guest.
 *
 * The emulator is a Pro component and absent from this image, so `start_pi`
 * is refused and the terminal never boots. The builder that compiles the Pi
 * family runs on a Linux host and executes the program, so its
 * `program_stdout` is what the serial monitor shows. These pin that mapping.
 */
import { describe, expect, it } from 'vitest';
import { piRunOutputFrom } from '../lib/piActionsRun';
import type { CompileResult } from '../services/compilation';

const build = (over: Partial<CompileResult>): CompileResult => ({
  success: true,
  stdout: 'Syntax OK: main.py',
  stderr: '',
  ...over,
});

describe('piRunOutputFrom', () => {
  it('prefers the program output over the build log', () => {
    const out = piRunOutputFrom(build({ program_stdout: 'Hello from the Pi\n', program_exit: 0 }));
    expect(out.ok).toBe(true);
    expect(out.output).toBe('Hello from the Pi\n');
    expect(out.exitCode).toBe(0);
  });

  it('reports a non-zero exit so a traceback is not shown as success', () => {
    const out = piRunOutputFrom(
      build({ program_stdout: 'Traceback (most recent call last):\n', program_exit: 1 }),
    );
    expect(out.ok).toBe(true);
    expect(out.exitCode).toBe(1);
  });

  it('says so when the build passed but ran nothing (old builder, no entry point)', () => {
    const out = piRunOutputFrom(build({}));
    expect(out.ok).toBe(true);
    expect(out.output).toBe('');
    expect(out.error).toMatch(/no program output/);
  });

  it('surfaces a failed build as an error with the check log', () => {
    const out = piRunOutputFrom(
      build({ success: false, stdout: 'SyntaxError: invalid syntax', error: 'check failed' }),
    );
    expect(out.ok).toBe(false);
    expect(out.error).toBe('check failed');
    expect(out.output).toContain('invalid syntax');
  });

  it('shows the build log, not an empty terminal, when the run never started', () => {
    // Syntax check failed: the builder sends no program_stdout at all.
    const out = piRunOutputFrom(
      build({ success: false, stdout: 'SyntaxError: bad', error: 'check failed' }),
    );
    expect(out.output).toBe('SyntaxError: bad');
    expect(out.exitCode).toBeUndefined();
  });

  it('reports a run stopped at the time limit as exit 124 with the reason', () => {
    const out = piRunOutputFrom(
      build({
        program_stdout: 'tick\ntick\n',
        program_exit: 124,
        program_error: 'Stopped after 120 s: the program did not exit.',
      }),
    );
    expect(out.ok).toBe(true);
    expect(out.exitCode).toBe(124);
    expect(out.error).toBe('Stopped after 120 s: the program did not exit.');
  });

  it('gives the missing-entry reason and no exit status when nothing ran', () => {
    const out = piRunOutputFrom(
      build({
        program_exit: null,
        program_error: 'No runnable Python entry point (add a main.py).',
      }),
    );
    expect(out.ok).toBe(true);
    expect(out.exitCode ?? null).toBeNull();
    expect(out.output).toBe('');
    expect(out.error).toBe('No runnable Python entry point (add a main.py).');
  });

  it('keeps program output on a failed run so the traceback is visible', () => {
    const out = piRunOutputFrom(
      build({ success: false, program_stdout: 'ValueError: boom\n', error: 'exit 1' }),
    );
    expect(out.ok).toBe(false);
    expect(out.output).toContain('ValueError');
  });
});
