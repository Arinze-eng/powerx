/**
 * A Raspberry Pi's serial monitor shows the program's output — nothing else.
 *
 * The QEMU guest is a Pro component and absent from this image, so `start_pi`
 * is answered with the backend's Pro upsell
 * (backend/app/services/board_access.py: PRO_BOARD_MESSAGE — "STM32 and
 * QEMU-emulated Linux boards ... are Velxio Pro features"). That refusal is a
 * routing signal, not program output: the run continues on the GitHub Actions
 * builder and *its* stdout is what the board prints.
 *
 * Writing the upsell to the monitor first made a working run look like a
 * paywall had replaced the output. This pins the two properties that matter:
 * the Pi branch never forwards the message, and non-Pi boards still do (STM32
 * has no Actions fallback, so its refusal is all the user gets).
 *
 * The handler lives inside `create()` in the store and cannot be imported
 * standalone, so the source is asserted directly — the test fails if the
 * shipped branch ever reintroduces the upsell.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const STORE = readFileSync(
  resolve(__dirname, '../store/useSimulatorStore.ts'),
  'utf-8',
);

/** The refusal handler, exactly as it ships. */
const HANDLER = (() => {
  const start = STORE.indexOf('function makeRunRefusedHandler(');
  expect(start).toBeGreaterThan(-1);
  return STORE.slice(start, STORE.indexOf('\n  }\n', start) + 4);
})();

/** The Pi arm of the `if (piFallback) { ... } else { ... }` serial write. */
const PI_BRANCH = (() => {
  const start = HANDLER.indexOf('piFallback');
  // No fallback branch at all means the handler writes the message straight
  // to every board's serial monitor — the bug. Return nothing so the
  // assertions below fail with a readable message instead of throwing here.
  if (start < 0) return '';
  // Stop at the `else` (or at the store update if there is none): the
  // non-Pi arm is supposed to forward the message, so it must not be in here.
  const end = Math.min(
    ...['} else {', 'set((s) =>']
      .map((marker) => HANDLER.indexOf(marker, start))
      .filter((i) => i > start),
  );
  return HANDLER.slice(start, end);
})();

describe('Raspberry Pi serial monitor', () => {
  it('does not forward the Pro upsell into a Pi terminal', () => {
    // Either there is no Pi-specific branch (everything gets the message:
    // the bug), or the branch must not interpolate `message` at all.
    expect(PI_BRANCH).not.toBe('');
    expect(PI_BRANCH).not.toContain('${message}');
    expect(PI_BRANCH).not.toContain('Velxio Pro features');
    expect(PI_BRANCH).not.toContain('paid plan');
    expect(PI_BRANCH).not.toContain('Velxio Desktop');
  });

  it('still writes the quiet notice so the terminal is not blank', () => {
    expect(PI_BRANCH).toContain('Running your program on the build host');
  });

  it('keeps printing the refusal for boards with no Actions fallback', () => {
    // STM32: nothing else will run, so the reason must reach the user. This
    // is the `else` arm, so it is asserted on the whole handler.
    expect(HANDLER).toContain('serialCallback(`\\r\\n[Velxio] ${message}\\r\\n`)');
  });

  it('routes a Pi refusal to the Actions fallback, not to a paywall', () => {
    // The refusal must still trigger the builder run that prints the program.
    expect(HANDLER).toContain('runPiProgramOnActions(id, serialCallback)');
    // ...and the message is still reported for diagnostics.
    expect(HANDLER).toContain('reportBoardRunRefused(');
  });
});