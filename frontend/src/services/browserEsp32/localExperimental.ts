/** Opt-in laboratory entrypoint; not connected to PowerX or its admin switch. */
import { BrowserEsp32Compiler } from './index';
import { POC_PROFILE } from './experimental';

/**
 * Use a user-selected local archive or a File previously read from OPFS.
 * The Worker verifies the entire pinned archive before reading executable assets.
 * Source and archive never go to a server. The pin ensures byte integrity, not
 * upstream identity, license compliance, or full Arduino compatibility.
 */
export function createLocalExperimentalCompiler(archive: Blob, enabled = false): BrowserEsp32Compiler {
  if (!(archive instanceof Blob)) throw new TypeError('Expected a local compiler archive');
  return new BrowserEsp32Compiler({
    enabled,
    experimentalSketchProfile: POC_PROFILE,
    createWorker: () => {
      const worker = new Worker(new URL('./localWorker.ts', import.meta.url));
      worker.postMessage({ type: 'configure-local-archive', archive });
      return worker;
    },
  });
}
