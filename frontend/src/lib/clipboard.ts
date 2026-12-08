/**
 * Copy plain text to the clipboard. Uses the async Clipboard API when the page
 * has it (secure contexts only), and falls back to a focused hidden textarea
 * with execCommand('copy') otherwise, so mobile and plain-http hosts can copy.
 * Resolves true when the text was copied.
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    // On iOS, clipboard permission can be tied to the synchronous tap event.
    // If the async API rejects, awaiting it first can consume that gesture;
    // try the focused selection while the tap is still active.
    if (isIOSBrowser() && copyWithTextarea(text)) return true;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* permission denied or unfocused document: try the fallback */
    }
  }
  return copyWithTextarea(text);
}

function isIOSBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

function copyWithTextarea(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const active = document.activeElement as HTMLElement | null;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  // Off-screen but selectable. display:none would make select() a no-op.
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '-9999px';
  area.style.opacity = '0';
  document.body.appendChild(area);
  try {
    // iOS Safari/Chrome only copies the selected range when the textarea is
    // focused as part of the tap gesture. select() alone is not sufficient.
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(area);
    active?.focus?.();
  }
}
