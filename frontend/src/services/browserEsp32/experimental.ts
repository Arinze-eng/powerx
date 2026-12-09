/** Experimental only. No UI/service imports this module and no assets are bundled. */
import { BrowserEsp32Compiler } from './index';
import type { ExperimentalSketchProfile } from './index';
import { POC_BOARD, POC_PROFILE_ID } from './pocFixtures';
export { POC_BOARD, POC_PROFILE_ID, POC_SOURCE } from './pocFixtures';
export { MAX_SKETCH_BYTES } from './sketchPolicy';
export const POC_PROFILE: ExperimentalSketchProfile = Object.freeze({
  id: POC_PROFILE_ID,
  board: POC_BOARD,
  output: 'elf',
  mode: 'experimental-single-ino',
});

/** Use only with a locally audited bundle. */
export function createExperimentalPocWorker(): Worker {
  return new Worker(new URL('./pocWorker.ts', import.meta.url));
}

/** Explicit laboratory opt-in only. A same-origin asset installation is also required. */
export function createExperimentalPocCompiler(enabled = false): BrowserEsp32Compiler {
  return new BrowserEsp32Compiler({
    enabled,
    experimentalSketchProfile: POC_PROFILE,
    createWorker: createExperimentalPocWorker,
  });
}
