/** Fixed eight-pixel WS2812B strip. DIN is the input at the left edge. */
class NeoPixelStripElement extends HTMLElement {
  readonly pinInfo = [
    { name: 'VCC', x: 10, y: 13, number: 1, signals: [{ type: 'power', signal: 'VCC' }] },
    { name: 'DIN', x: 10, y: 30, number: 2, signals: [] },
    { name: 'GND', x: 10, y: 47, number: 3, signals: [{ type: 'power', signal: 'GND' }] },
  ];

  constructor() {
    super();
    const pixels = Array.from({ length: 8 }, (_, i) => `
      <g transform="translate(${36 + i * 24},30)">
        <rect x="-9" y="-9" width="18" height="18" rx="2" fill="#ddd" stroke="#aaa"/>
        <rect data-pixel="${i}" x="-6" y="-6" width="12" height="12" rx="2" fill="rgb(0, 0, 0)"/>
      </g>`).join('');
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>:host{display:inline-block;line-height:0} svg{display:block}</style>
      <svg xmlns="http://www.w3.org/2000/svg" width="232" height="60" viewBox="0 0 232 60" role="img" aria-label="8 pixel WS2812B LED strip">
        <rect x="1" y="1" width="230" height="58" rx="4" fill="#f1ead7" stroke="#9d957f"/>
        <path d="M20 10H228 M20 50H228" stroke="#c99a4c" stroke-width="2"/>
        ${pixels}
        <g fill="#d3a955" stroke="#957533"><circle cx="10" cy="13" r="4"/><circle cx="10" cy="30" r="4"/><circle cx="10" cy="47" r="4"/></g>
        <g font-family="monospace" font-size="5" fill="#635d50"><text x="17" y="15">+5V</text><text x="17" y="32">DIN</text><text x="17" y="49">GND</text><text x="88" y="57">WS2812B →</text></g>
      </svg>`;
  }

  setPixel(index: number, color: { r: number; g: number; b: number }): void {
    if (!Number.isInteger(index) || index < 0 || index >= 8) return;
    const channel = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
    this.shadowRoot?.querySelector(`[data-pixel="${index}"]`)?.setAttribute(
      'fill', `rgb(${channel(color.r)}, ${channel(color.g)}, ${channel(color.b)})`,
    );
  }
}

if (!customElements.get('velxio-neopixel-strip')) {
  customElements.define('velxio-neopixel-strip', NeoPixelStripElement);
}
