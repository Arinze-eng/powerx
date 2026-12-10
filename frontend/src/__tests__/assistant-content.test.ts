import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  contentChars,
  fitSize,
  imageChars,
  imageCount,
  imageToDataUrl,
  joinContent,
  messageText,
  payloadFor,
  MAX_IMAGE_EDGE,
} from '../components/assistant/assistantContent';
import type { ContentPart } from '../lib/aiApi';

afterEach(() => vi.unstubAllGlobals());

const img = (url: string): ContentPart => ({ type: 'image_url', image_url: { url } });
const txt = (text: string): ContentPart => ({ type: 'text', text });

describe('messageText / contentChars', () => {
  it('reads plain strings and nullish content', () => {
    expect(messageText('hi')).toBe('hi');
    expect(messageText(null)).toBe('');
    expect(messageText(undefined)).toBe('');
    expect(contentChars('abcd')).toBe(4);
    expect(contentChars(null)).toBe(0);
  });

  it('joins text parts with a newline and skips images', () => {
    const parts = [txt('one'), img('data:image/jpeg;base64,AAAA'), txt('two')];
    expect(messageText(parts)).toBe('one\ntwo');
    expect(contentChars(parts)).toBe('one\ntwo'.length);
  });
});

describe('imageCount / imageChars', () => {
  it('is zero for plain text', () => {
    expect(imageCount('hello')).toBe(0);
    expect(imageChars('hello')).toBe(0);
    expect(imageCount(null)).toBe(0);
    expect(imageChars(null)).toBe(0);
  });

  it('counts images and their data URL lengths', () => {
    const a = 'data:image/jpeg;base64,' + 'A'.repeat(100);
    const b = 'data:image/jpeg;base64,' + 'B'.repeat(50);
    const parts = [txt('look'), img(a), img(b)];
    expect(imageCount(parts)).toBe(2);
    expect(imageChars(parts)).toBe(a.length + b.length);
  });
});

describe('joinContent', () => {
  it('stays a string when neither side has images', () => {
    expect(joinContent('a', 'b')).toBe('a\n\nb');
    expect(joinContent('', 'b')).toBe('b');
    expect(joinContent('a', '')).toBe('a');
    expect(joinContent(null, 'b')).toBe('b');
    expect(joinContent(undefined, undefined)).toBe('');
  });

  it('becomes a parts list when either side has images', () => {
    const out = joinContent([img('data:x')], 'after');
    expect(Array.isArray(out)).toBe(true);
    expect(out).toEqual([img('data:x'), txt('after')]);
  });

  it('merges adjacent text parts with a blank line', () => {
    const out = joinContent([txt('first')], [txt('second'), img('data:y')]);
    expect(out).toEqual([txt('first\n\nsecond'), img('data:y')]);
  });

  it('keeps images in order across a join', () => {
    const out = joinContent([img('1'), txt('mid')], [img('2')]);
    expect(out).toEqual([img('1'), txt('mid'), img('2')]);
  });
});

describe('fitSize', () => {
  it('leaves small images alone', () => {
    expect(fitSize(800, 600, MAX_IMAGE_EDGE)).toEqual({ w: 800, h: 600 });
  });

  it('scales the longest side down to the limit and keeps the ratio', () => {
    const out = fitSize(3136, 1568, MAX_IMAGE_EDGE);
    expect(out).toEqual({ w: 1568, h: 784 });
  });

  it('handles portrait images', () => {
    const out = fitSize(1000, 4000, 1000);
    expect(out).toEqual({ w: 250, h: 1000 });
  });

  it('never returns a zero dimension', () => {
    const out = fitSize(10000, 1, 100);
    expect(out.w).toBe(100);
    expect(out.h).toBeGreaterThanOrEqual(1);
  });
});

describe('imageToDataUrl', () => {
  it('uses HTMLImageElement when createImageBitmap is unavailable', async () => {
    class FakeImage {
      naturalWidth = 2000;
      naturalHeight = 1000;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    const revokeObjectURL = vi.fn();
    const drawImage = vi.fn();
    const toDataURL = vi.fn(() => 'data:image/jpeg;base64,AAAA');
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ fillStyle: '', fillRect: vi.fn(), drawImage }),
      toDataURL,
    };
    vi.stubGlobal('createImageBitmap', undefined);
    vi.stubGlobal('Image', FakeImage);
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:test-image'),
      revokeObjectURL,
    });
    vi.stubGlobal('document', { createElement: () => canvas });

    const result = await imageToDataUrl(new Blob(['image'], { type: 'image/heic' }));

    expect(result).toBe('data:image/jpeg;base64,AAAA');
    expect(canvas.width).toBe(MAX_IMAGE_EDGE);
    expect(canvas.height).toBe(784);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-image');
  });
});

describe('payloadFor Suggest after an Act tool read', () => {
  it('preserves and chunks a long component skill without changing Act history', () => {
    const skill = 'start\n' + 'x'.repeat(29_980) + '🫪' + 'y'.repeat(31_000);
    const result = JSON.stringify({ loaded: true, chars: skill.length, content: skill });
    const history = [
      { role: 'user' as const, content: 'Build ESP32 blink' },
      {
        role: 'assistant' as const,
        content: null,
        tool_calls: [
          {
            id: 'skill',
            type: 'function' as const,
            function: { name: 'read_component_skill', arguments: '{}' },
          },
        ],
      },
      { role: 'tool' as const, tool_call_id: 'skill', content: result },
      { role: 'user' as const, content: 'Explain it' },
    ];
    expect(payloadFor('act', history)).toBe(history);
    const suggest = payloadFor('suggest', history);
    expect(suggest.every((m) => m.role !== 'tool')).toBe(true);
    expect(suggest.every((m) => messageText(m.content).length <= 30_000)).toBe(true);
    expect(
      suggest
        .slice(1, -1)
        .map((m) => messageText(m.content))
        .join(''),
    ).toBe(`Tool result (read_component_skill): ${result}`);
    expect(suggest.at(-1)?.content).toBe('Explain it');
    expect(history[2].content).toBe(result);
  });

  it('keeps user images and separate user messages', () => {
    const photo = [img('data:image/jpeg;base64,AAAA'), txt('look')];
    const suggest = payloadFor('suggest', [
      { role: 'user', content: photo },
      { role: 'user', content: 'again' },
    ]);
    expect(suggest).toEqual([
      { role: 'user', content: photo },
      { role: 'user', content: 'again' },
    ]);
  });
});
