import type { CompileResult } from '../compilation';

/**
 * Client routing for ESP32 compiles that the server refuses with
 * 409 `esp32_browser_compiler_required` (free and expired accounts while the
 * admin's location is `browser`).
 *
 * Mirrors backend/app/ai/build_capabilities.py BROWSER_ESP32_COMPILER_AVAILABLE.
 * Keep it False. Do not flip it without explicit approval: the browser build
 * path is not connected to the simulator yet (no merged-image boot test).
 */
export const BROWSER_ESP32_COMPILER_AVAILABLE = false;

/** Code the backend sends on the refusal that routes a compile here. */
export const BROWSER_COMPILE_REQUIRED_CODE = 'esp32_browser_compiler_required';

export const BROWSER_COMPILER_UNAVAILABLE_MESSAGE =
  'The browser ESP32 compiler is not available yet. ESP32 compiles for this account cannot run on the server.';

/**
 * Browser-side ESP32 compile for accounts routed off the server.
 *
 * Returns a failed CompileResult while the capability is off, with no network
 * call. When the capability is enabled this must be replaced with the real
 * path: fetchBundleTicket, downloadExperimentalBundle, the verified local
 * build, elf2image and mergeFlashImage, then a simulator boot check. That
 * branch is intentionally not implemented here.
 */
export async function compileEsp32InBrowser(): Promise<CompileResult> {
  if (!BROWSER_ESP32_COMPILER_AVAILABLE) {
    return {
      success: false,
      stdout: '',
      stderr: '',
      error: BROWSER_COMPILER_UNAVAILABLE_MESSAGE,
      error_kind: null,
    };
  }
  // Flipping the flag without the real path must fail loudly, not pass silently.
  throw new Error('Browser ESP32 build path is not connected to the simulator yet');
}

/** True when a refused compile body is the browser-required refusal. */
export function isBrowserCompileRequired(data: unknown): boolean {
  return (
    data !== null &&
    typeof data === 'object' &&
    (data as { code?: unknown }).code === BROWSER_COMPILE_REQUIRED_CODE
  );
}
