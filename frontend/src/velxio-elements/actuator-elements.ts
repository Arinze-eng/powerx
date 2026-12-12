/** Generic normally-closed 5 V valve. The indicator shows coil energisation,
 * not measured flow. Pins remain fixed as the plunger changes state. */
export class SolenoidValveElement extends HTMLElement {
  readonly pinInfo = [
    { name: '+', x: 0, y: 42, number: 1, signals: [] as string[] },
    { name: '-', x: 112, y: 42, number: 2, signals: [] as string[] },
  ];
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>:host{display:inline-block;width:112px;height:84px;line-height:0}
      #core{fill:#64748b} :host([energized]) #core{fill:#22c55e}
      :host([energized]) #plunger{transform:translateY(-6px)} </style>
      <svg width="112" height="84" viewBox="0 0 112 84" role="img" aria-label="5 volt solenoid valve">
      <path d="M0 42H20 M92 42H112" stroke="#64748b" stroke-width="2"/>
      <rect x="20" y="14" width="72" height="46" rx="5" fill="#334155" stroke="#0f172a"/>
      <rect x="27" y="21" width="58" height="29" rx="3" fill="#a16207"/>
      <path d="M35 21v29m8-29v29m8-29v29m8-29v29m8-29v29m8-29v29" stroke="#fbbf24"/>
      <circle id="core" cx="56" cy="36" r="7"/><path id="plunger" d="M56 42v22" stroke="#94a3b8" stroke-width="4"/>
      <rect x="29" y="63" width="54" height="14" rx="3" fill="#94a3b8" stroke="#475569"/>
      <text x="3" y="36" fill="#0f172a" font-size="9">+</text><text x="103" y="36" fill="#0f172a" font-size="9">−</text>
      <text x="56" y="80" text-anchor="middle" font-size="7" fill="#0f172a">5V VALVE</text></svg>`;
  }
}

/** A small 3-pad low-side switch, not a power supply or H bridge. */
export class MosfetDriverElement extends HTMLElement {
  readonly pinInfo = [
    { name: 'SIG', x: 0, y: 20, number: 1, signals: [] as string[] },
    { name: 'GND', x: 0, y: 50, number: 2, signals: [] as string[] },
    { name: 'OUT', x: 100, y: 35, number: 3, signals: [] as string[] },
  ];
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>:host{display:inline-block;width:100px;height:70px;line-height:0}</style>
      <svg width="100" height="70" viewBox="0 0 100 70" role="img" aria-label="2N7000 low side driver">
      <path d="M0 20h14M0 50h14M86 35h14" stroke="#64748b" stroke-width="2"/>
      <rect x="14" y="4" width="72" height="62" rx="4" fill="#166534" stroke="#064e3b"/>
      <rect x="39" y="22" width="23" height="25" rx="2" fill="#1e293b"/><text x="50" y="34" fill="white" text-anchor="middle" font-size="6">2N</text><text x="50" y="42" fill="white" text-anchor="middle" font-size="6">7000</text>
      <text x="16" y="20" fill="white" font-size="7">SIG</text><text x="16" y="52" fill="white" font-size="7">GND</text><text x="66" y="34" fill="white" font-size="7">OUT</text></svg>`;
  }
}
if (!customElements.get('velxio-solenoid-valve-5v'))
  customElements.define('velxio-solenoid-valve-5v', SolenoidValveElement);
if (!customElements.get('velxio-mosfet-driver-2n7000'))
  customElements.define('velxio-mosfet-driver-2n7000', MosfetDriverElement);
