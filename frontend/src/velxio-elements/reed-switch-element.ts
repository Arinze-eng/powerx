import { flagProperty } from '../utils/flagProperty';

/** Normally-open, non-polar magnetic contact. The magnet is a user control. */
const HTMLElementBase: typeof HTMLElement =
  typeof HTMLElement !== 'undefined' ? HTMLElement : (class {} as unknown as typeof HTMLElement);

export class ReedSwitchElement extends HTMLElementBase {
  readonly pinInfo = [
    { name: '1', x: 0, y: 40, number: 1, signals: [] as string[] },
    { name: '2', x: 140, y: 40, number: 2, signals: [] as string[] },
  ];
  private contactClosed = false;

  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>:host{display:inline-block;width:140px;height:62px;line-height:0;cursor:pointer} svg{overflow:visible}</style>
      <svg width="140" height="62" viewBox="0 0 140 62" role="img" aria-label="Magnetic door contact">
        <path d="M0 40H24 M116 40H140" stroke="#69737c" stroke-width="3"/>
        <rect x="24" y="28" width="92" height="24" rx="10" fill="#e7f3f4" stroke="#788d92" stroke-width="2"/>
        <path d="M30 40H57" stroke="#68787a" stroke-width="2"/>
        <path id="contact" d="M57 40L83 34" stroke="#68787a" stroke-width="2"/>
        <path d="M83 40H110" stroke="#68787a" stroke-width="2"/>
        <rect id="magnet" x="93" y="3" width="27" height="17" rx="3" fill="#db6971"/>
        <text x="106.5" y="15" text-anchor="middle" font-size="9" fill="white" font-family="sans-serif">N S</text>
        <text id="state" x="45" y="16" text-anchor="middle" font-size="10" fill="#38454b" font-family="sans-serif">OPEN</text>
      </svg>`;
    this.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggle();
    });
    this.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        this.toggle();
      }
    });
  }

  connectedCallback(): void {
    this.tabIndex = 0;
    this.setAttribute('role', 'button');
    this.setAttribute('aria-label', 'Toggle magnet near reed switch');
    this.renderState();
  }

  get closed(): boolean {
    return this.contactClosed;
  }
  set closed(value: boolean) {
    this.contactClosed = flagProperty(value);
    this.renderState();
  }
  private renderState(): void {
    this.shadowRoot
      ?.getElementById('contact')
      ?.setAttribute('d', this.closed ? 'M57 40L83 40' : 'M57 40L83 34');
    this.shadowRoot?.getElementById('magnet')?.setAttribute('opacity', this.closed ? '1' : '.3');
    const state = this.shadowRoot?.getElementById('state');
    if (state) state.textContent = this.closed ? 'CLOSED' : 'OPEN';
    this.setAttribute('aria-pressed', String(this.closed));
  }
  private toggle(): void {
    this.closed = !this.closed;
    this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }
}
if (typeof customElements !== 'undefined' && !customElements.get('velxio-reed-switch')) {
  customElements.define('velxio-reed-switch', ReedSwitchElement);
}
