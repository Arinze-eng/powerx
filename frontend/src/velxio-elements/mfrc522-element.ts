import { flagProperty } from '../utils/flagProperty';
/** RC522 breakout drawing with a click-to-present virtual card. */
const HTMLElementBase: typeof HTMLElement =
  typeof HTMLElement !== 'undefined' ? HTMLElement : (class {} as unknown as typeof HTMLElement);
export class Mfrc522Element extends HTMLElementBase {
  readonly pinInfo = ['SDA', 'SCK', 'MOSI', 'MISO', 'IRQ', 'GND', 'RST', '3.3V'].map((name, i) => ({
    name,
    x: 12 + i * 12,
    y: 116,
    number: i + 1,
    signals: [] as string[],
  }));
  private _uid = 'DE AD BE EF';
  private _present = true;
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `<style>
      :host { display:inline-block; width:108px; height:120px; line-height:normal }
      button { position:absolute; margin:0; left:17px; top:46px; width:74px; font-size:9px; cursor:pointer }
      .body { position:relative; width:108px; height:120px }
    </style><div class="body"><svg width="108" height="120" viewBox="0 0 108 120" aria-label="MFRC522 SPI reader">
      <rect x="2" y="2" width="104" height="109" rx="4" fill="#2059a4" stroke="#123568"/>
      <rect x="10" y="9" width="88" height="58" rx="8" fill="none" stroke="#d4c293" stroke-width="3"/>
      <rect x="16" y="15" width="76" height="46" rx="6" fill="none" stroke="#d4c293"/>
      <rect x="39" y="72" width="30" height="16" fill="#17202a"/><text x="54" y="83" text-anchor="middle" fill="white" font-size="6">MFRC522</text>
      ${['SDA', 'SCK', 'MOSI', 'MISO', 'IRQ', 'GND', 'RST', '3V3'].map((p, i) => `<circle cx="${12 + i * 12}" cy="110" r="3" fill="#dfbe68"/><text x="${12 + i * 12}" y="103" transform="rotate(-55 ${12 + i * 12} 103)" fill="white" font-size="5">${p}</text>`).join('')}
      </svg><button type="button" title="Toggle virtual card in reader field"></button></div>`;
    this.shadowRoot!.querySelector('button')!.addEventListener('pointerdown', (e) =>
      e.stopPropagation(),
    );
    this.shadowRoot!.querySelector('button')!.addEventListener('click', (e) => {
      e.stopPropagation();
      this.present = !this.present;
      this.dispatchEvent(new Event('input', { bubbles: true }));
    });
    this.renderCard();
  }
  get uid(): string {
    return this._uid;
  }
  set uid(value: string) {
    this._uid = String(value);
    this.renderCard();
  }
  get present(): boolean {
    return this._present;
  }
  set present(value: boolean) {
    this._present = flagProperty(value);
    this.renderCard();
  }
  private renderCard(): void {
    const button = this.shadowRoot?.querySelector('button');
    if (button) button.textContent = this._present ? 'Remove card' : 'Present card';
  }
}
if (typeof customElements !== 'undefined' && !customElements.get('velxio-mfrc522'))
  customElements.define('velxio-mfrc522', Mfrc522Element);
