/** Wireable virtual BLE-like UART breakout. Behaviour lives in simulation/parts/BleUartPart. */
const names = ['VCC', 'GND', 'TX', 'RX'] as const;
class BleUartElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
  }
  get pinInfo() {
    return names.map((name, i) => ({
      name,
      number: i + 1,
      x: 10,
      y: 22 + i * 20,
      signals: [{ type: name === 'VCC' || name === 'GND' ? 'power' : 'usart', signal: name }],
    }));
  }
  connectedCallback() {
    if (!this.shadowRoot) return;
    this.shadowRoot.innerHTML = `<style>:host{display:inline-block;line-height:0}svg{display:block}</style>
      <svg width="150" height="100" xmlns="http://www.w3.org/2000/svg">
        <rect x="1" y="1" width="148" height="98" rx="6" fill="#195c91" stroke="#ceaa65"/>
        <rect x="53" y="17" width="65" height="50" rx="3" fill="#c6c8c4" stroke="#777"/>
        <text x="85" y="38" text-anchor="middle" font-family="monospace" font-size="10" fill="#333">BLE UART</text>
        <text x="85" y="51" text-anchor="middle" font-family="monospace" font-size="7" fill="#333">VIRTUAL ONLY</text>
        <text x="53" y="83" font-family="monospace" font-size="7" fill="white">NO REAL BLE</text>
        ${names.map((name, i) => `<circle cx="10" cy="${22 + i * 20}" r="4" fill="#d5b768" stroke="#6f562e"/><text x="18" y="${25 + i * 20}" font-family="monospace" font-size="7" fill="white">${name}</text>`).join('')}
      </svg>`;
  }
}
if (typeof customElements !== 'undefined' && !customElements.get('velxio-ble-uart-virtual'))
  customElements.define('velxio-ble-uart-virtual', BleUartElement);
export type { BleUartElement };
