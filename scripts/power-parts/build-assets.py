#!/usr/bin/env python3
"""Copy Fritzing breadboard artwork for the power parts and derive pin geometry.

Artwork: Fritzing parts library (CC-BY-SA 3.0, see frontend/public/component-svgs/
power/ATTRIBUTION.md). Pin positions come from the connector's breadboard pin
rectangle and the tip of its leg line, so wire ends land where the leg ends.

Usage: python3 scripts/power-parts/build-assets.py /path/to/fritzing-parts
Writes:
  frontend/public/component-svgs/power/<id>.svg
  frontend/src/velxio-elements/power-part-geometry.ts
"""
import json
import math
import os
import shutil
import sys
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))
OUT_SVG = os.path.join(REPO, 'frontend', 'public', 'component-svgs', 'power')
OUT_TS = os.path.join(REPO, 'frontend', 'src', 'velxio-elements', 'power-part-geometry.ts')

# velxio part id -> (Fritzing .fzp file, {velxio pin name: Fritzing connector id})
VISUAL_PIN_OVERRIDE = {('fuse-5x20', '2'): 'connector3pin'}

PARTS = {
    'battery-pack-4aaa': ('4 x AAA Battery Mount.fzp', {'+': 'connector1', '−': 'connector0'}),
    'solar-panel-6v': ('generic_small_6V_solar_panel.fzp', {'+': 'connector0', '−': 'connector1'}),
    'fuse-5x20': ('sparkfun-passives-fuse-x20mm.fzp', {'1': 'connector0', '2': 'connector2'}),
    'transformer': ('sparkfun-poweric-transformer-pth.fzp',
                    {'P1': 'connector0', 'P2': 'connector1', 'S1': 'connector2', 'S2': 'connector3'}),
    'ldo-ka78r05': ('KA78R05_Low_Dropout_Voltage_Regulator_f20bf48_002.fzp',
                    {'VIN': 'connector0', 'VOUT': 'connector1', 'GND': 'connector2'}),
    'boost-ncp1400': ('NCP1400_5V_Step-Up_v11.fzp',
                      {'VIN': 'connector13', 'VOUT': 'connector12', 'GND': 'connector11'}),
    'buck-lm2596': ('RioRand_LM2596_94ce9810d0922bc731e2f315085d46ab_1.fzp',
                    {'IN+': 'connector0', 'IN-': 'connector1', 'OUT+': 'connector2', 'OUT-': 'connector3'}),
}

SVG_NS = '{http://www.w3.org/2000/svg}'


def local(tag):
    return tag.split('}', 1)[-1]


def fzp_svg_path(fzp_path):
    root = ET.parse(fzp_path).getroot()
    layers = root.find('views/breadboardView/layers')
    return layers.get('image')


def fzp_bb_pins(fzp_path):
    root = ET.parse(fzp_path).getroot()
    out = {}
    for c in root.iter('connector'):
        pv = c.find('views/breadboardView/p')
        if pv is not None:
            out[c.get('id')] = pv.get('svgId')
    return out


def find_by_id(root, ident):
    for el in root.iter():
        if el.get('id') == ident:
            return el
    return None


def has_transform(root, target):
    # Any ancestor or the element itself with a transform makes raw coords unreliable.
    parents = {c: p for p in root.iter() for c in p}
    node = target
    while node is not None:
        if node.get('transform'):
            return True
        node = parents.get(node)
    return False


def center_of(el):
    tag = local(el.tag)
    f = lambda k: float(el.get(k, '0'))
    if tag == 'rect':
        return f('x') + f('width') / 2, f('y') + f('height') / 2
    if tag in ('circle', 'ellipse'):
        return f('cx'), f('cy')
    if tag == 'line':
        return (f('x1') + f('x2')) / 2, (f('y1') + f('y2')) / 2
    return None


def leg_tip(root, leg_id, pin_center):
    leg = find_by_id(root, leg_id)
    if leg is None or local(leg.tag) != 'line':
        return None
    a = (float(leg.get('x1')), float(leg.get('y1')))
    b = (float(leg.get('x2')), float(leg.get('y2')))
    # The tip is the end away from the pin rectangle (which sits on the body).
    da = math.dist(a, pin_center)
    db = math.dist(b, pin_center)
    return b if db >= da else a


def process(name, fzp_file, pin_map):
    fzp_path = os.path.join(FRITZING, 'core', fzp_file)
    svg_rel = fzp_svg_path(fzp_path)
    src = os.path.join(FRITZING, 'svg', 'core', svg_rel)
    tree = ET.parse(src)
    root = tree.getroot()
    vb = [float(v) for v in root.get('viewBox').replace(',', ' ').split()]
    bb_ids = fzp_bb_pins(fzp_path)
    pins = {}
    for velxio_name, connector in pin_map.items():
        # Fritzing's fuse maps its second terminal to the middle of the glass;
        # the visible end cap sits on connector3pin, so wire there.
        svg_id = VISUAL_PIN_OVERRIDE.get((name, velxio_name)) or bb_ids.get(connector)
        if svg_id is None:
            raise SystemExit(f'{name}: {connector} has no breadboard view')
        pin_el = find_by_id(root, svg_id)
        if pin_el is None:
            raise SystemExit(f'{name}: no element {svg_id} in {svg_rel}')
        if has_transform(root, pin_el):
            print(f'  warn {name}: {svg_id} sits under a transform', file=sys.stderr)
        centre = center_of(pin_el)
        leg = leg_tip(root, connector.replace('connector', 'connector') + 'leg', centre) if centre else None
        point = leg or centre
        pins[velxio_name] = (round(point[0], 3), round(point[1], 3))
    os.makedirs(OUT_SVG, exist_ok=True)
    shutil.copyfile(src, os.path.join(OUT_SVG, f'{name}.svg'))
    return {'viewBox': vb, 'pins': pins, 'source': svg_rel}


def main():
    global FRITZING
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    FRITZING = os.path.abspath(sys.argv[1])
    geometry = {}
    for name, (fzp, pin_map) in PARTS.items():
        geometry[name] = process(name, fzp, pin_map)
        print(name, geometry[name]['viewBox'], geometry[name]['pins'])
    lines = [
        '// Generated by scripts/power-parts/build-assets.py. Do not edit by hand.',
        '// Artwork: Fritzing parts library, CC-BY-SA 3.0 (component-svgs/power/ATTRIBUTION.md).',
        '',
        'export interface PowerPartGeometry {',
        '  /** The artwork SVG\'s viewBox: x, y, width, height in its own units. */',
        '  viewBox: [number, number, number, number];',
        '  /** Pin tips in viewBox units. */',
        '  pins: Record<string, { x: number; y: number }>;',
        '  /** Artwork file under /component-svgs/power/, and the Fritzing file it came from. */',
        '  source: string;',
        '}',
        '',
        'export const POWER_PART_GEOMETRY: Record<string, PowerPartGeometry> = {',
    ]
    for name, g in geometry.items():
        vb = ', '.join(repr_num(v) for v in g['viewBox'])
        pins = ', '.join(f"'{k}': {{ x: {v[0]}, y: {v[1]} }}" for k, v in g['pins'].items())
        lines.append(f"  '{name}': {{")
        lines.append(f'    viewBox: [{vb}],')
        lines.append(f'    pins: {{ {pins} }},')
        lines.append(f"    source: '{g['source']}',")
        lines.append('  },')
    lines.append('};')
    lines.append('')
    with open(OUT_TS, 'w', encoding='utf-8') as fh:
        fh.write('\n'.join(lines))
    print('wrote', OUT_TS)


def repr_num(v):
    return str(int(v)) if float(v).is_integer() else str(round(v, 4))


if __name__ == '__main__':
    main()
