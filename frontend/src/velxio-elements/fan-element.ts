/**
 * A compact two-terminal 5 V DC fan. The rotor is animated by the simulated
 * current; only the rotor moves, so pin locations remain fixed for wiring.
 */
export class DcFanElement extends HTMLElement {
  readonly pinInfo = [
    { name: 'VCC', x: 0, y: 48, number: 1, signals: [] as string[] },
    { name: 'GND', x: 96, y: 48, number: 2, signals: [] as string[] },
  ];

  private _speed = 0;

  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display: inline-block; width: 96px; height: 96px; line-height: 0; }
        svg { overflow: visible; }
        #rotor {
          transform-origin: 48px 48px;
          animation: fan-spin var(--fan-duration, 1.2s) linear infinite;
          animation-direction: var(--fan-direction, normal);
          animation-play-state: paused;
        }
        :host([running]) #rotor { animation-play-state: running; }
        @keyframes fan-spin { to { transform: rotate(360deg); } }
      </style>
      <svg width="96" height="96" viewBox="0 0 96 96" role="img" aria-label="5 volt DC fan">
        <line x1="0" y1="48" x2="18" y2="48" stroke="#64748b" stroke-width="2" />
        <line x1="78" y1="48" x2="96" y2="48" stroke="#64748b" stroke-width="2" />
        <text x="2" y="42" font-family="sans-serif" font-size="7" fill="#334155">VCC</text>
        <text x="80" y="42" font-family="sans-serif" font-size="7" fill="#334155">GND</text>
        <circle cx="48" cy="48" r="34" fill="#e2e8f0" stroke="#334155" stroke-width="2" />
        <circle cx="48" cy="48" r="29" fill="#f8fafc" stroke="#94a3b8" stroke-width="1" />
        <g id="rotor" fill="#2563eb" stroke="#1e3a8a" stroke-width="1">
          <path d="M48 46 C46 34 50 20 57 19 C67 18 64 34 52 47 Z" />
          <path d="M50 48 C62 46 76 50 77 57 C78 67 62 64 49 52 Z" />
          <path d="M48 50 C50 62 46 76 39 77 C29 78 32 62 44 49 Z" />
          <path d="M46 48 C34 50 20 46 19 39 C18 29 34 32 47 44 Z" />
          <circle cx="48" cy="48" r="5" fill="#0f172a" stroke="#0f172a" />
        </g>
        <text x="48" y="91" text-anchor="middle" font-family="sans-serif" font-size="7" fill="#334155">5V DC FAN</text>
      </svg>`;
  }

  get speed(): number {
    return this._speed;
  }

  set speed(value: number) {
    const speed = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
    this._speed = speed;
    const magnitude = Math.abs(speed);
    this.toggleAttribute('running', magnitude > 0.005);
    this.style.setProperty('--fan-duration', `${1.2 - 0.9 * magnitude}s`);
    this.style.setProperty('--fan-direction', speed < 0 ? 'reverse' : 'normal');
  }
}

if (!customElements.get('velxio-dc-fan')) {
  customElements.define('velxio-dc-fan', DcFanElement);
}
