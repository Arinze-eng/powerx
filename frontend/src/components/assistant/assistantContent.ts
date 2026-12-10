/**
 * Helpers for chat message content that may be plain text or a list of parts
 * (text and images). Kept free of React so the rules can be tested directly.
 *
 * The limits mirror backend/app/ai/limits.py. Images are resized here before
 * they are sent, so a phone photo cannot push one request over the body cap.
 */

import type { AssistantMode, ChatMessage, ContentPart } from '../../lib/aiApi';

/** Longest side of an attached image, in pixels. Circuit detail stays legible at this size. */
export const MAX_IMAGE_EDGE = 1568;
/** Largest data URL the backend accepts for one image (characters). */
export const MAX_IMAGE_CHARS = 5_500_000;
/** Images allowed in one request. */
export const MAX_IMAGES_PER_REQUEST = 4;
/** Total image characters one request may carry. Keeps the body under the backend cap. */
export const IMAGE_BUDGET_CHARS = 16_000_000;

type Content = ChatMessage['content'];

/** Text of a message, with images left out. */
export function messageText(content: Content): string {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  return content
    .filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

/** Characters of text in a message. Counted the way the backend counts them. */
export function contentChars(content: Content): number {
  return messageText(content).length;
}

/** Number of images in a message. */
export function imageCount(content: Content): number {
  if (!content || typeof content === 'string') return 0;
  return content.filter((p) => p.type === 'image_url').length;
}

/** Total characters of the image data URLs in a message. */
export function imageChars(content: Content): number {
  if (!content || typeof content === 'string') return 0;
  let total = 0;
  for (const p of content) {
    if (p.type === 'image_url') total += p.image_url.url.length;
  }
  return total;
}

function toParts(content: Content): ContentPart[] {
  if (content === undefined || content === null) return [];
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return content;
}

/**
 * Join two message bodies with a blank line between their text. Stays a plain
 * string when neither side has images; becomes a parts list when either does.
 */
export function joinContent(a: Content, b: Content): Content {
  const aIsParts = Array.isArray(a);
  const bIsParts = Array.isArray(b);
  if (!aIsParts && !bIsParts) {
    const left = (a as string | null | undefined) ?? '';
    const right = (b as string | null | undefined) ?? '';
    if (!left) return right;
    if (!right) return left;
    return `${left}\n\n${right}`;
  }
  const parts: ContentPart[] = [];
  for (const part of [...toParts(a), ...toParts(b)]) {
    const last = parts[parts.length - 1];
    if (part.type === 'text' && last?.type === 'text') {
      parts[parts.length - 1] = { type: 'text', text: `${last.text}\n\n${part.text}` };
    } else {
      parts.push(part);
    }
  }
  return parts;
}

/** Scale (w, h) down so the longest side is at most `max`. Never scales up. */
export function fitSize(w: number, h: number, max: number): { w: number; h: number } {
  const longest = Math.max(w, h);
  if (longest <= max || longest <= 0) return { w, h };
  const scale = max / longest;
  return {
    w: Math.max(1, Math.round(w * scale)),
    h: Math.max(1, Math.round(h * scale)),
  };
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
}

/** Decode with ImageBitmap where available, then fall back to Safari's Image API. */
async function decodeImage(file: Blob): Promise<DecodedImage> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    } catch {
      // Some mobile browsers do not support every image format in ImageBitmap.
    }
  }

  const objectUrl = URL.createObjectURL(file);
  const image = new Image();
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('decode failed'));
      image.src = objectUrl;
    });
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) throw new Error('empty image');
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => URL.revokeObjectURL(objectUrl),
    };
  } catch {
    URL.revokeObjectURL(objectUrl);
    throw new Error('That image could not be read. Try a PNG, JPEG, WebP or GIF.');
  }
}

/**
 * Read an image file and return it as a JPEG data URL, downscaled so the
 * longest side is at most MAX_IMAGE_EDGE. Transparent areas become white.
 */
export async function imageToDataUrl(file: Blob): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('That file is not an image.');
  let decoded: DecodedImage;
  try {
    decoded = await decodeImage(file);
  } catch {
    throw new Error('That image could not be read. Try a PNG, JPEG, WebP or GIF.');
  }
  try {
    const { w, h } = fitSize(decoded.width, decoded.height, MAX_IMAGE_EDGE);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Image processing is not available in this browser.');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(decoded.source, 0, 0, w, h);
    for (const quality of [0.88, 0.75, 0.6]) {
      const url = canvas.toDataURL('image/jpeg', quality);
      if (url.length <= MAX_IMAGE_CHARS) return url;
    }
    throw new Error('That image is too large. Attach a smaller one.');
  } finally {
    decoded.close();
  }
}

/**
 * Suggest mode cannot send tool messages. Flatten each result into bounded
 * user-text chunks instead of merging it into an oversized user message. Keep
 * all component-reference content, including restored Act-mode histories.
 * The 30k UTF-16-unit cap leaves plenty of space below the 60k server cap.
 */
export function payloadFor(mode: AssistantMode, history: ChatMessage[]): ChatMessage[] {
  if (mode !== 'suggest') return history;
  const names = new Map<string, string>();
  for (const m of history) {
    for (const c of m.tool_calls ?? []) names.set(c.id, c.function.name);
  }
  const out: ChatMessage[] = [];
  const maxChunk = 30_000;
  for (const m of history) {
    if (m.role === 'tool') {
      const name = names.get(m.tool_call_id ?? '') ?? 'tool';
      const text = `Tool result (${name}): ${messageText(m.content)}`;
      for (let pos = 0; pos < text.length; ) {
        let end = Math.min(pos + maxChunk, text.length);
        // Don't split a UTF-16 surrogate pair between messages.
        const c = text.charCodeAt(end - 1);
        if (end < text.length && c >= 0xd800 && c <= 0xdbff) end--;
        out.push({ role: 'user', content: text.slice(pos, end) });
        pos = end;
      }
    } else if (m.role === 'assistant') {
      const content = messageText(m.content);
      if (content) out.push({ role: 'assistant', content });
    } else {
      // Consecutive user messages are supported by the upstream. Avoid
      // merging them: combining valid messages can exceed the per-message cap.
      out.push(m);
    }
  }
  return out;
}
