/** Symbols only: rotor motion indicates electrical power, not measured RPM or flow. */
class PoweredRotorElement extends HTMLElement {
  readonly pinInfo = [
    { name: '+', x: 0, y: 45, number: 1, signals: [] as string[] },
    { name: '-', x: 100, y: 45, number: 2, signals: [] as string[] },
  ];
  constructor(label: string) {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>:host{display:inline-block;width:100px;height:90px;line-height:0}
      #rotor{transform-origin:50px 42px;animation:spin 1s linear infinite;animation-play-state:paused}
      :host([running]) #rotor{animation-play-state:running;animation-direction:var(--direction,normal)}
      #approx-ring,#approx-label,#unknown-label{display:none}
      :host([approximate]) #approx-ring{display:block;animation:pulse 1s ease-in-out infinite}
      :host([approximate]) #approx-label,:host([unknown]) #unknown-label{display:block}
      @keyframes pulse{50%{opacity:.25}}
      @keyframes spin{to{transform:rotate(360deg)}}</style>
      <svg width="100" height="90" viewBox="0 0 100 90" role="img" aria-label="${label}">
      <path d="M0 45h16M84 45h16" stroke="#64748b" stroke-width="2"/>
      <rect x="16" y="10" width="68" height="65" rx="12" fill="#cbd5e1" stroke="#334155"/>
      <circle cx="50" cy="42" r="24" fill="#f8fafc" stroke="#475569"/>
      <g id="rotor" fill="#2563eb"><path d="M50 42V22Q63 25 53 42M50 42H70Q67 55 50 45M50 42v20Q37 59 47 42M50 42H30Q33 29 50 39"/><circle cx="50" cy="42" r="4" fill="#0f172a"/></g>
      <text x="2" y="38" fill="#0f172a" font-size="9">+</text><text x="92" y="38" fill="#0f172a" font-size="9">−</text>
      <circle id="approx-ring" cx="50" cy="42" r="21" fill="none" stroke="#b45309" stroke-width="3" stroke-dasharray="3 3"/>
      <text id="approx-label" x="50" y="17" text-anchor="middle" font-size="7" font-weight="bold" fill="#92400e">≈ POWER?</text>
      <text id="unknown-label" x="50" y="17" text-anchor="middle" font-size="7" font-weight="bold" fill="#92400e">UNKNOWN</text>
      <text x="50" y="85" text-anchor="middle" font-size="8" fill="#0f172a">${label}</text></svg>`;
  }
}
export class DcMotorElement extends PoweredRotorElement {
  constructor() {
    super('5V DC MOTOR');
  }
}
export class WaterPumpElement extends PoweredRotorElement {
  constructor() {
    super('5V WATER PUMP');
  }
}
if (!customElements.get('velxio-dc-motor-5v'))
  customElements.define('velxio-dc-motor-5v', DcMotorElement);
if (!customElements.get('velxio-water-pump-5v'))
  customElements.define('velxio-water-pump-5v', WaterPumpElement);
