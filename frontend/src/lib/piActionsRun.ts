/**
 * Raspberry Pi "run" without the QEMU guest.
 *
 * The QEMU-Linux emulator is not part of this image (it lives in the optional
 * `app.pro_boards` package), so a Pi board's `start_pi` is answered with the
 * Pro message and the terminal never boots. The GitHub Actions builder that
 * now compiles the Pi family runs on a Linux host, though — so it can execute
 * the program and stream its output back. That is the browser run path here:
 * the board prints what a real Pi would print, without a guest.
 *
 * Deliberately a separate call from the Compile button's own request: Run must
 * show program output even when the user never pressed Compile, and the builder
 * caches the check so the second call is cheap.
 */
import { compileCode, type CompileResult } from '../services/compilation';
import {
  collectSketchFilesForBoard,
  compileOptionsForBoard,
  compileTargetForBoard,
} from '../utils/boardCompile';
import { isPiBoardKind, type BoardInstance } from '../types/board';

export interface PiRunOutcome {
  ok: boolean;
  /** What to write to the serial monitor (program stdout, or the failure). */
  output: string;
  error?: string;
  /** The program's exit status, when the builder reported one. */
  exitCode?: number | null;
  /** Why the program did not finish normally (e.g. stopped at the time limit). */
  error?: string;
}

/** True when this board is a QEMU-Linux Pi (Zero/1/2/3/4/5), not a Pico. */
export function isPiLinuxBoard(board: Pick<BoardInstance, 'boardKind'> | undefined): boolean {
  if (!board) return false;
  // Pico kinds are excluded by isPiBoardKind already, but be explicit: a Pico
  // has no Linux to run on, it stays on the firmware path.
  return isPiBoardKind(board.boardKind);
}

/**
 * Build the Pi result into monitor text. Program output wins; the build log is
 * only shown when there is no output (a failed check, or an older builder that
 * predates `program_stdout`).
 */
export function piRunOutputFrom(result: CompileResult): PiRunOutcome {
  const program = typeof result.program_stdout === 'string' ? result.program_stdout : null;
  // Why the program did not run to an exit (no entry point, stopped at the
  // time limit). Written to the monitor; it is not a compile failure.
  const runError = result.program_error?.trim() || undefined;
  if (!result.success) {
    return {
      ok: false,
      output: program ?? result.stdout ?? '',
      error: result.error || 'Raspberry Pi build failed.',
    };
  }
  if (program === null) {
    // Builder ran the check but returned no program output: either the
    // deployment predates the run step, or there was no entry point. Say so
    // rather than showing an empty terminal.
    return {
      ok: true,
      output: '',
      error:
        runError ??
        'The Raspberry Pi build succeeded but produced no program output. ' +
          'Add a main.py, or update the builder workflow to run the program.',
    };
  }
  return {
    ok: true,
    output: program,
    exitCode: result.program_exit ?? null,
    error: runError,
  };
}

/**
 * Run a Pi board's sources on the GitHub Actions builder and return what the
 * program printed. Never throws — every failure is an `ok: false` outcome the
 * caller writes to the monitor.
 */
export async function runPiBoardOnActions(
  board: BoardInstance,
  onLine?: (line: string) => void,
): Promise<PiRunOutcome> {
  if (!isPiLinuxBoard(board)) {
    return { ok: false, output: '', error: 'Not a Raspberry Pi Linux board.' };
  }
  const files = collectSketchFilesForBoard(board);
  if (!files.length) {
    return { ok: false, output: '', error: 'No source files to run on this board.' };
  }
  const target = compileTargetForBoard(board);
  if (!target) {
    return { ok: false, output: '', error: 'This board has no compile target.' };
  }
  try {
    const result = await compileCode(
      files,
      target,
      undefined,
      onLine
        ? (progress) => {
            const text = progress?.stdout || '';
            if (text) onLine(text);
          }
        : undefined,
      compileOptionsForBoard(board),
    );
    return piRunOutputFrom(result);
  } catch (err) {
    return {
      ok: false,
      output: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
