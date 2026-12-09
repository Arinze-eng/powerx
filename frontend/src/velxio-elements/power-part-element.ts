/**
 * A power part (battery pack, solar panel, fuse, transformer, regulators...)
 * drawn with its Fritzing breadboard artwork. One element class serves every
 * part; each registered tag fixes the part id it draws.
 *
 * The artwork is fetched from /component-svgs/power/<id>.svg and inlined with
 * `overflow: visible`, so leads that run past the drawing's viewBox (the LDO's
 * legs, the battery's terminals) still show. It is scaled so its longest side
 * is POWER_PART_SIZE_PX, and the pin tips from power-part-geometry.ts are scaled
 * by the same factor, so a wire lands on the leg's end. If the artwork cannot
 * be loaded the element shows a labelled box with the same pins.
 */
import { POWER_PART_GEOMETRY, type PowerPartGeometry } from './power-part-geometry';

/** Longest side of the drawn part, in CSS pixels. */
export const POWER_PART_SIZE_PX = 120;

export interface PowerPartPin {
  name: string;
  x: number;
  y: number;
  number: number;
  signals: string[];
}

export interface PowerPartLayout {
  width: number;
  height: number;
  /** Multiply viewBox units by this to get CSS pixels. */
  scale: number;
  pins: PowerPartPin[];
}

/** The element's size and pin positions for one part, in CSS pixels. */
export function powerPartLayout(
  geometry: PowerPartGeometry,
  sizePx: number = POWER_PART_SIZE_PX,
): PowerPartLayout {
  const [, , vbW, vbH] = geometry.viewBox;
  const scale = sizePx / Math.max(vbW, vbH);
  const pins = Object.entries(geometry.pins).map(([name, p], index) => ({
    name,
    x: round2((p.x - geometry.viewBox[0]) * scale),
    y: round2((p.y - geometry.viewBox[1]) * scale),
    number: index + 1,
    signals: [] as string[],
  }));
  return {
    width: round2(vbW * scale),
    height: round2(vbH * scale),
    scale,
    pins,
  };
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/** Artwork text per part id, fetched once. Null when the fetch failed. */
const artCache = new Map<string, Promise<string | null>>();

export function fetchPowerPartArt(partId: string): Promise<string | null> {
  let art = artCache.get(partId);
  if (!art) {
    art = fetch(`/component-svgs/power/${partId}.svg`)
      .then((r) => (r.ok ? r.text() : null))
      .catch(() => null);
    artCache.set(partId, art);
  }
  return art;
}

/** The artwork's <svg> element with its size set and overflow visible, or null. */
export function sizedArtSvg(
  artText: string,
  layout: PowerPartLayout,
  doc: Document,
): SVGSVGElement | null {
  const parsed = new DOMParser().parseFromString(artText, 'image/svg+xml');
  const svg = parsed.documentElement;
  if (!svg || svg.nodeName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror')) {
    return null;
  }
  const imported = doc.importNode(svg, true) as unknown as SVGSVGElement;
  imported.setAttribute('width', String(layout.width));
  imported.setAttribute('height', String(layout.height));
  imported.setAttribute('overflow', 'visible');
  imported.removeAttribute('x');
  imported.removeAttribute('y');
  return imported;
}

const HTMLElementBase: typeof HTMLElement =
  typeof HTMLElement !== 'undefined' ? HTMLElement : (class {} as unknown as typeof HTMLElement);

export class PowerPartElement extends HTMLElementBase {
  /** The part id this element draws; set by each registered subclass. */
  static partId = '';

  pinInfo: PowerPartPin[] = [];
  readonly layout: PowerPartLayout;

  constructor() {
    super();
    const id = (this.constructor as typeof PowerPartElement).partId;
    const geometry = POWER_PART_GEOMETRY[id];
    if (!geometry) throw new Error(`No power-part geometry for "${id}"`);
    this.layout = powerPartLayout(geometry);
    this.pinInfo = this.layout.pins;
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
        :host { display: inline-block; position: relative; line-height: 0;
          width: ${this.layout.width}px; height: ${this.layout.height}px; overflow: visible; }
        svg { overflow: visible; display: block; }
        .fallback { font: 600 11px sans-serif; fill: #334155; }
      </style><div id="art"></div>`;
    this.showFallback(id);
    void this.loadArt(id);
  }

  private showFallback(id: string): void {
    const { width, height } = this.layout;
    const label = POWER_PART_LABEL[id] ?? id;
    const holder = this.shadowRoot?.getElementById('art');
    if (!holder) return;
    holder.innerHTML = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${label}">
        <rect x="0.5" y="0.5" width="${Math.max(0, width - 1)}" height="${Math.max(0, height - 1)}" rx="4" fill="#f1f5f9" stroke="#64748b" stroke-dasharray="3 2"/>
        <text x="${width / 2}" y="${height / 2}" text-anchor="middle" dominant-baseline="middle" class="fallback">${label}</text>
      </svg>`;
  }

  private async loadArt(id: string): Promise<void> {
    const text = await fetchPowerPartArt(id);
    const holder = this.shadowRoot?.getElementById('art');
    if (!text || !holder) return;
    const svg = sizedArtSvg(text, this.layout, this.ownerDocument);
    if (!svg) return;
    holder.replaceChildren(svg);
  }
}

/** Short labels for the fallback box, and for screen readers. */
export const POWER_PART_LABEL: Record<string, string> = {
  'battery-pack-4aaa': '6V pack',
  'battery-12v-sla': '12 V lead-acid',
  'battery-24v-sla': '24 V lead-acid',
  'battery-48v-sla': '48 V lead-acid',
  'solar-panel-6v': 'Solar 6V',
  'fuse-5x20': 'Fuse',
  transformer: 'Transformer',
  'ldo-ka78r05': 'LDO 5V',
  'boost-ncp1400': 'Boost',
  'buck-lm2596': 'Buck',
  'lipo-charger-mcp73831': 'LiPo charger',
  'motor-driver-tb6612fng': 'Motor driver',
  'ldo-lm1117': 'LDO 3.3V',
  'bjt-bd237': 'NPN 2A',
  'bjt-bd238': 'PNP 2A',
  'diode-rectifier-10a': '10A rectifier',
  'tvs-sma': 'SMA TVS',
  'mosfet-n-power': 'N-channel power MOSFET',
  'dc-link-capacitor': 'DC-link capacitor',
  'current-sensor-acs712': 'ACS712 current sensor',
  'h-bridge-power': 'Power H-bridge',
  'bridge-rectifier-1a': 'Bridge rectifier',
  'diode-schottky-power': 'Power Schottky',
  'zener-power-5v1': '5.1V Zener',
  'mosfet-p-power': 'P-channel MOSFET',
  'current-shunt-10m': '10mΩ shunt',
  'ic-tp4056': 'TP4056 charger IC',
  'ic-mp1584': 'MP1584 buck IC',
  'ic-xl6009': 'XL6009 boost IC',
  'ic-ir2110': 'IR2110 gate driver IC',
  'ic-l7812': 'L7812 +12V regulator IC',
  'ic-ams1117': 'AMS1117 3.3V LDO IC',
  'ic-sg3525': 'SG3525 PWM controller IC',
  'ic-acs714': 'ACS714 current sensor IC',
  'igbt-ikp15n60t': '600V IGBT',
  'igbt-ikw40n120h3': '1200V IGBT',
  'scr-bt151-800r': 'BT151 SCR',
  'triac-bta16-600b': 'BTA16 TRIAC',
  'mppt-solar-charger': 'MPPT solar charger',
  'ptc-ruef090': 'PTC fuse',
  'mov-v10e275p': '275VAC MOV',
  'diode-ultrafast-stth8r06': 'Ultrafast diode',
  'diode-sic-idh10g65c5': 'SiC Schottky',
  'diode-dual-schottky-mbr20100ct': 'Dual Schottky',
  'bridge-rectifier-12a': '12A bridge',
  'ic-lm317': 'LM317',
  'ic-tl431': 'TL431',
  'ic-lm4040-2v5': 'LM4040',
  'ic-ina180a1': 'INA180A1',
  'ic-tps22919': 'TPS22919',
  'ic-mcp100-300': 'MCP100',
  'ic-icl7660': 'ICL7660',
};

/** The tag each power part is registered under. */
export const POWER_PART_TAGS: Record<string, string> = {
  'battery-pack-4aaa': 'velxio-battery-pack-4aaa',
  'battery-12v-sla': 'velxio-battery-12v-sla',
  'battery-24v-sla': 'velxio-battery-24v-sla',
  'battery-48v-sla': 'velxio-battery-48v-sla',
  'solar-panel-6v': 'velxio-solar-panel-6v',
  'fuse-5x20': 'velxio-fuse-5x20',
  transformer: 'velxio-transformer',
  'ldo-ka78r05': 'velxio-ldo-ka78r05',
  'boost-ncp1400': 'velxio-boost-ncp1400',
  'buck-lm2596': 'velxio-buck-lm2596',
  'lipo-charger-mcp73831': 'velxio-lipo-charger-mcp73831',
  'motor-driver-tb6612fng': 'velxio-motor-driver-tb6612fng',
  'ldo-lm1117': 'velxio-ldo-lm1117',
  'bjt-bd237': 'velxio-bjt-bd237',
  'bjt-bd238': 'velxio-bjt-bd238',
  'diode-rectifier-10a': 'velxio-diode-rectifier-10a',
  'tvs-sma': 'velxio-tvs-sma',
  'mosfet-n-power': 'velxio-mosfet-n-power',
  'dc-link-capacitor': 'velxio-dc-link-capacitor',
  'current-sensor-acs712': 'velxio-current-sensor-acs712',
  'h-bridge-power': 'velxio-h-bridge-power',
  'bridge-rectifier-1a': 'velxio-bridge-rectifier-1a',
  'diode-schottky-power': 'velxio-diode-schottky-power',
  'zener-power-5v1': 'velxio-zener-power-5v1',
  'mosfet-p-power': 'velxio-mosfet-p-power',
  'current-shunt-10m': 'velxio-current-shunt-10m',
  'ic-tp4056': 'velxio-ic-tp4056',
  'ic-mp1584': 'velxio-ic-mp1584',
  'ic-xl6009': 'velxio-ic-xl6009',
  'ic-ir2110': 'velxio-ic-ir2110',
  'ic-l7812': 'velxio-ic-l7812',
  'ic-ams1117': 'velxio-ic-ams1117',
  'ic-sg3525': 'velxio-ic-sg3525',
  'ic-acs714': 'velxio-ic-acs714',
  'igbt-ikp15n60t': 'velxio-igbt-ikp15n60t',
  'igbt-ikw40n120h3': 'velxio-igbt-ikw40n120h3',
  'scr-bt151-800r': 'velxio-scr-bt151-800r',
  'triac-bta16-600b': 'velxio-triac-bta16-600b',
  'mppt-solar-charger': 'velxio-mppt-solar-charger',
  'ptc-ruef090': 'velxio-ptc-ruef090',
  'mov-v10e275p': 'velxio-mov-v10e275p',
  'diode-ultrafast-stth8r06': 'velxio-diode-ultrafast-stth8r06',
  'diode-sic-idh10g65c5': 'velxio-diode-sic-idh10g65c5',
  'diode-dual-schottky-mbr20100ct': 'velxio-diode-dual-schottky-mbr20100ct',
  'bridge-rectifier-12a': 'velxio-bridge-rectifier-12a',
  'ic-lm317': 'velxio-ic-lm317',
  'ic-tl431': 'velxio-ic-tl431',
  'ic-lm4040-2v5': 'velxio-ic-lm4040-2v5',
  'ic-ina180a1': 'velxio-ic-ina180a1',
  'ic-tps22919': 'velxio-ic-tps22919',
  'ic-mcp100-300': 'velxio-ic-mcp100-300',
  'ic-icl7660': 'velxio-ic-icl7660',
};

// Node-side imports (geometry, layout) have no custom element registry.
for (const [partId, tagName] of typeof customElements === 'undefined'
  ? []
  : Object.entries(POWER_PART_TAGS)) {
  if (customElements.get(tagName)) continue;
  class RegisteredPowerPart extends PowerPartElement {
    static partId = partId;
  }
  customElements.define(tagName, RegisteredPowerPart);
}
