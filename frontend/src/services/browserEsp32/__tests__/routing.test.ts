// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
}));
vi.mock('axios', () => ({
  default: { post: mock.post, get: mock.get, isAxiosError: (e: unknown) => (e as { isAxiosError?: boolean })?.isAxiosError === true },
}));

import { compileCode } from '../../compilation';
import {
  BROWSER_COMPILE_REQUIRED_CODE,
  BROWSER_ESP32_COMPILER_AVAILABLE,
  compileEsp32InBrowser,
  isBrowserCompileRequired,
} from '../routing';

const files = [{ name: 'sketch.ino', content: 'void setup(){} void loop(){}' }];
const ESP32 = 'esp32:esp32:esp32';

function refusal(status: number, data: unknown) {
  return Object.assign(new Error('refused'), {
    isAxiosError: true,
    response: { status, data, headers: {} },
  });
}

describe('browser ESP32 routing', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    mock.post.mockReset();
    mock.get.mockReset();
  });

  it('keeps the browser compiler disabled', () => {
    expect(BROWSER_ESP32_COMPILER_AVAILABLE).toBe(false);
  });

  it('recognises only the browser-required refusal code', () => {
    expect(isBrowserCompileRequired({ code: BROWSER_COMPILE_REQUIRED_CODE })).toBe(true);
    expect(isBrowserCompileRequired({ code: 'esp32_entitlement_required' })).toBe(false);
    expect(isBrowserCompileRequired(null)).toBe(false);
    expect(isBrowserCompileRequired('esp32_browser_compiler_required')).toBe(false);
  });

  it('returns a failed result with no network call while the capability is off', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const result = await compileEsp32InBrowser();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not available in this build/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('routes a browser-required 409 to the browser path without polling', async () => {
    mock.post.mockRejectedValueOnce(
      refusal(409, {
        success: false,
        code: BROWSER_COMPILE_REQUIRED_CODE,
        error: 'ESP32 compilation for this account runs in the browser.',
      }),
    );
    const result = await compileCode(files, ESP32);
    expect(mock.post).toHaveBeenCalledTimes(1);
    expect(mock.get).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/browser ESP32 compiler is not available in this build/);
    expect(result.error).not.toMatch(/runs in the browser\./);
  });

  it('leaves other refusals on the existing error path', async () => {
    mock.post.mockRejectedValueOnce(
      refusal(402, { success: false, code: 'esp32_entitlement_required', error: 'Upgrade to compile ESP32.' }),
    );
    const result = await compileCode(files, ESP32);
    expect(mock.post).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      success: false,
      code: 'esp32_entitlement_required',
      error: 'Upgrade to compile ESP32.',
    });
  });
});
