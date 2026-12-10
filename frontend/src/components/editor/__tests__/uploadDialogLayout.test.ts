import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const arduinoCss = readFileSync(new URL('../ArduinoUploadDialog.css', import.meta.url), 'utf8');
const esp32Css = readFileSync(new URL('../Esp32UploadDialog.css', import.meta.url), 'utf8');
const picoCss = readFileSync(new URL('../PicoUploadDialog.css', import.meta.url), 'utf8');

describe.each([
  ['arduino', arduinoCss],
  ['esp32', esp32Css],
  ['pico', picoCss],
])('%s upload dialog layout', (name, css) => {
  it('constrains the panel to the mobile viewport and permits touch scrolling', () => {
    const panel = css.match(new RegExp(`\\.${name}-upload-panel\\s*\\{([^}]*)\\}`))?.[1] ?? '';
    expect(panel).toContain('100vh'); // fallback for browsers without dynamic viewport units
    expect(panel).toContain('100dvh');
    expect(panel).toContain('safe-area-inset-bottom');
    expect(panel).toContain('overflow-y: auto');
    expect(panel).toContain('-webkit-overflow-scrolling: touch');
  });

  it('wraps long upload errors and keeps file controls within narrow panels', () => {
    const status = css.match(new RegExp(`\\.${name}-upload-status\\s*\\{([^}]*)\\}`))?.[1] ?? '';
    expect(status).toContain('overflow-wrap: anywhere');
    expect(css).toContain(`.${name}-upload-section input[type="file"] { max-width: 100%; }`);
  });

  it('keeps the action visible, but allows scrolling to it on very short screens', () => {
    const footer = css.match(new RegExp(`\\.${name}-upload-footer\\s*\\{([^}]*)\\}`))?.[1] ?? '';
    expect(footer).toContain('position: sticky');
    expect(footer).toContain('bottom: 0');
    expect(css).toMatch(new RegExp(`@media \\(max-height: 440px\\).*\\.${name}-upload-footer.*position: static`));
  });
});
