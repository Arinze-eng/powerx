/** Wireable SX1276 virtual LoRa breakout. */
const names = ['VCC', 'GND', 'SCK', 'MOSI', 'MISO', 'NSS', 'RESET', 'DIO0'] as const;
class Sx1276Element extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
  }
  get pinInfo() {
    return names.map((name, i) => ({
      name,
      number: i + 1,
      x: 10,
      y: 14 + i * 18,
      signals: [{ type: i < 2 ? 'power' : 'digital', signal: name }],
    }));
  }
  connectedCallback() {
    if (!this.shadowRoot) return;
    this.shadowRoot.innerHTML = `<style>:host{display:inline-block;line-height:0}svg{display:block}</style><svg width="150" height="154" xmlns="http://www.w3.org/2000/svg"><rect x="1" y="1" width="148" height="152" rx="6" fill="#174c75" stroke="#bca96b"/><rect x="58" y="30" width="68" height="65" rx="3" fill="#c2c9c8"/><text x="92" y="58" text-anchor="middle" font-family="monospace" font-size="10">SX1276</text><text x="92" y="75" text-anchor="middle" font-family="monospace" font-size="7">LOCAL LoRa</text>${names.map((n, i) => `<circle cx="10" cy="${14 + i * 18}" r="4" fill="#d5b768"/><text x="18" y="${17 + i * 18}" font-family="monospace" font-size="7" fill="white">${n}</text>`).join('')}</svg>`;
  }
}
if (typeof customElements !== 'undefined' && !customElements.get('velxio-sx1276'))
  customElements.define('velxio-sx1276', Sx1276Element);
