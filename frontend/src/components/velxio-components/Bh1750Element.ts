/** BH1750 breakout with wireable pads; address strap is a catalog property. */
class Bh1750Element extends HTMLElement {
  readonly pinInfo = [
    { name: 'VCC', x: 12, y: 11, number: 1, signals: [{ type: 'power', signal: 'VCC' }] },
    { name: 'GND', x: 30, y: 11, number: 2, signals: [{ type: 'power', signal: 'GND' }] },
    { name: 'SCL', x: 48, y: 11, number: 3, signals: [] },
    { name: 'SDA', x: 66, y: 11, number: 4, signals: [] },
  ];
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML =
      `<style>:host{display:inline-block;line-height:0}svg{overflow:visible}</style>
    <svg width="78" height="82" viewBox="0 0 78 82" xmlns="http://www.w3.org/2000/svg">
    <rect x="2" y="2" width="74" height="78" rx="4" fill="#153c75" stroke="#78a8ce"/>
    ${['VCC', 'GND', 'SCL', 'SDA'].map((n, i) => `<circle cx="${12 + i * 18}" cy="11" r="4" fill="#d0a951"/><circle cx="${12 + i * 18}" cy="11" r="2" fill="#27313b"/><text x="${12 + i * 18}" y="24" text-anchor="middle" fill="white" font-size="6">${n}</text>`).join('')}
    <rect x="27" y="32" width="24" height="19" rx="2" fill="#171b20"/><circle cx="39" cy="41" r="4" fill="#b8ced2"/><text x="39" y="68" text-anchor="middle" fill="white" font-size="9">BH1750</text></svg>`;
  }
}
if (!customElements.get('velxio-bh1750')) customElements.define('velxio-bh1750', Bh1750Element);
