/** Original stylized incandescent lamp artwork; terminals 1 and 2 are non-polar. */
const HTMLElementBase: typeof HTMLElement =
  typeof HTMLElement !== 'undefined' ? HTMLElement : (class {} as unknown as typeof HTMLElement);

export class IncandescentLampElement extends HTMLElementBase {
  readonly pinInfo = [
    { name: '1', x: 0, y: 90, number: 1, signals: [] as string[] },
    { name: '2', x: 100, y: 90, number: 2, signals: [] as string[] },
  ];
  wattage: string | number = 60;
  private level = 0;

  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>:host{display:inline-block;width:100px;height:110px;line-height:0} svg{overflow:visible}</style>
      <svg width="100" height="110" viewBox="0 0 100 110" role="img" aria-label="Incandescent lamp, 230 volts RMS">
        <defs><radialGradient id="glow"><stop stop-color="#ffd678" stop-opacity=".8"/><stop offset="1" stop-color="#ffac23" stop-opacity="0"/></radialGradient></defs>
        <circle id="glow" cx="50" cy="43" r="47" fill="url(#glow)" opacity="0"/>
        <path d="M0 90H35 M65 90H100" stroke="#555d66" stroke-width="3" fill="none"/>
        <path d="M35 72 C34 61 23 55 23 39 A27 27 0 1 1 77 39 C77 55 66 61 65 72 Z" fill="#eaf6f9" fill-opacity=".65" stroke="#78909a" stroke-width="2"/>
        <path d="M38 68 L40 51 L44 43 L48 51 L52 43 L56 51 L60 43 L62 68" fill="none" stroke="#756b61" stroke-width="2"/>
        <path id="filament" d="M40 51 L44 43 L48 51 L52 43 L56 51 L60 43" fill="none" stroke="#ff9c28" stroke-linecap="round" stroke-width="3" opacity="0"/>
        <path d="M35 72 H65 V91 Q50 99 35 91 Z" fill="#aab1b3" stroke="#59666b" stroke-width="2"/>
        <path d="M36 78 H64 M36 83 H64 M37 88 H63" stroke="#6d777b" stroke-width="2"/>
        <text x="50" y="107" text-anchor="middle" font-family="sans-serif" font-size="9" fill="#3c4a52">230 V~</text>
      </svg>`;
  }

  get brightness(): number { return this.level; }
  set brightness(value: number) {
    this.level = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
    this.shadowRoot?.getElementById('glow')?.setAttribute('opacity', String(this.level));
    this.shadowRoot?.getElementById('filament')?.setAttribute('opacity', String(this.level));
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('velxio-incandescent-lamp')) {
  customElements.define('velxio-incandescent-lamp', IncandescentLampElement);
}
