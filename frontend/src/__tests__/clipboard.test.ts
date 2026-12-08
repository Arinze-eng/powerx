// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from '../lib/clipboard';

const realClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const realUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
}

afterEach(() => {
  if (realClipboard) Object.defineProperty(navigator, 'clipboard', realClipboard);
  else delete (navigator as unknown as { clipboard?: unknown }).clipboard;
  if (realUserAgent) Object.defineProperty(navigator, 'userAgent', realUserAgent);
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('copyText', () => {
  it('uses the async Clipboard API when it is available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    await expect(copyText('int x;')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('int x;');
  });

  it('falls back to execCommand when the Clipboard API is missing (plain http)', async () => {
    setClipboard(undefined);
    const exec = vi.fn().mockReturnValue(true);
    (document as unknown as { execCommand: unknown }).execCommand = exec;
    await expect(copyText('void loop() {}')).resolves.toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
    // The hidden textarea is removed again.
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('selects and copies the complete contents of a long source file', async () => {
    setClipboard(undefined);
    const fullSource = Array.from(
      { length: 2400 },
      (_, i) => `void step${i}() { value = ${i}; }`,
    ).join('\n');
    const exec = vi.fn(() => {
      const area = document.querySelector('textarea');
      expect(area?.value).toBe(fullSource);
      expect(document.activeElement).toBe(area);
      expect(area?.selectionStart).toBe(0);
      expect(area?.selectionEnd).toBe(fullSource.length);
      return true;
    });
    (document as unknown as { execCommand: unknown }).execCommand = exec;

    await expect(copyText(fullSource)).resolves.toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
  });

  it('uses a synchronous full-file fallback for iPhone browsers', async () => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      configurable: true,
    });
    const writeText = vi.fn().mockRejectedValue(new Error('permission denied'));
    setClipboard({ writeText });
    const fullSource = 'first line\n'.repeat(5000);
    const exec = vi.fn(() => {
      const area = document.querySelector('textarea');
      expect(area?.value).toBe(fullSource);
      expect(document.activeElement).toBe(area);
      expect(area?.selectionStart).toBe(0);
      expect(area?.selectionEnd).toBe(fullSource.length);
      return true;
    });
    (document as unknown as { execCommand: unknown }).execCommand = exec;

    await expect(copyText(fullSource)).resolves.toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
    expect(writeText).not.toHaveBeenCalled();
  });

  it('falls back when writeText rejects', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) });
    const exec = vi.fn().mockReturnValue(true);
    (document as unknown as { execCommand: unknown }).execCommand = exec;
    await expect(copyText('abc')).resolves.toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
  });

  it('reports failure when neither path works', async () => {
    setClipboard(undefined);
    (document as unknown as { execCommand: unknown }).execCommand = vi.fn().mockReturnValue(false);
    await expect(copyText('abc')).resolves.toBe(false);
  });
});
