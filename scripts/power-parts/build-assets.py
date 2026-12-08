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
import re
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
    'lipo-charger-mcp73831': ('sparkfun-poweric-mcp73831-.fzp',
                              {'VIN': 'connector3', 'VBAT': 'connector2', 'GND': 'connector1',
                               'PROG': 'connector4', 'STAT': 'connector0'}),
    'motor-driver-tb6612fng': ('sparkfun-poweric-tb6621fng-.fzp',
                               {'AIN1': 'connector20', 'AIN2': 'connector21', 'PWMA': 'connector22',
                                'STBY': 'connector18', 'AO1': 'connector0', 'AO2': 'connector4',
                                'BIN1': 'connector16', 'BIN2': 'connector15', 'PWMB': 'connector14',
                                'BO1': 'connector10', 'BO2': 'connector6', 'VCC': 'connector19',
                                'VM': 'connector23', 'GND': 'connector17'}),
    'ldo-lm1117': ('sparkfun-poweric-v_reg_lm1117-sot223.fzp',
                   {'VIN': 'connector2', 'VOUT': 'connector1', 'GND': 'connector0'}),
    'bjt-bd237': ('basic_power_transistor_npn.fzp', {'B': 'connector0', 'C': 'connector1', 'E': 'connector2'}),
    'bjt-bd238': ('basic_power_transistor_pnp.fzp', {'B': 'connector0', 'C': 'connector1', 'E': 'connector2'}),
    'diode-rectifier-10a': ('Rectifier Diode 10A.fzp', {'K': 'connector0', 'A': 'connector1'}),
    'tvs-sma': ('sparkfun-discretesemi-tvs-.fzp', {'K': 'connector0', 'A': 'connector1'}),
    'mosfet-n-power': ('sparkfun-discretesemi-mosfet-nchannel-pth2.fzp',
                       {'D': 'connector1', 'G': 'connector0', 'S': 'connector2'}),
    'dc-link-capacitor': ('capacitor_pp_22.5mm.fzp', {'-': 'connector0', '+': 'connector1'}),
    'current-sensor-acs712': ('ACS712 Low Current Sensor Board v12.fzp',
                              {'IP+': 'connector10', 'IP-': 'connector11', 'VCC': 'connector12',
                               'VOUT': 'connector13', 'GND': 'connector14'}),
    'h-bridge-power': ('h-bridge.fzp',
                       {'GND': 'connector3', 'VLOGIC': 'connector15', 'OUT2': 'connector5',
                        'IN2': 'connector6', 'VPOWER': 'connector7', 'EN34': 'connector8',
                        'IN3': 'connector9', 'OUT3': 'connector10', 'EN12': 'connector0',
                        'IN1': 'connector1', 'OUT1': 'connector2', 'IN4': 'connector14',
                        'OUT4': 'connector13'}),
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


IDENTITY = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)


def parse_transform(text):
    """An SVG transform attribute as one affine matrix (a, b, c, d, e, f)."""
    m = IDENTITY
    for name, args in re.findall(r'([a-zA-Z]+)\(([^)]*)\)', text or ''):
        v = [float(x) for x in re.split(r'[\s,]+', args.strip()) if x]
        if name == 'matrix':
            t = tuple(v[:6])
        elif name == 'translate':
            t = (1.0, 0.0, 0.0, 1.0, v[0], v[1] if len(v) > 1 else 0.0)
        elif name == 'scale':
            sy = v[1] if len(v) > 1 else v[0]
            t = (v[0], 0.0, 0.0, sy, 0.0, 0.0)
        elif name == 'rotate':
            a = math.radians(v[0])
            cos, sin = math.cos(a), math.sin(a)
            t = (cos, sin, -sin, cos, 0.0, 0.0)
            if len(v) == 3:
                cx, cy = v[1], v[2]
                t = mul(mul((1.0, 0.0, 0.0, 1.0, cx, cy), t), (1.0, 0.0, 0.0, 1.0, -cx, -cy))
        else:
            continue
        m = mul(m, t)
    return m


def mul(p, q):
    """p then q, as matrices applied to points: result = p * q."""
    a1, b1, c1, d1, e1, f1 = p
    a2, b2, c2, d2, e2, f2 = q
    return (
        a1 * a2 + c1 * b2,
        b1 * a2 + d1 * b2,
        a1 * c2 + c1 * d2,
        b1 * c2 + d1 * d2,
        a1 * e2 + c1 * f2 + e1,
        b1 * e2 + d1 * f2 + f1,
    )


def world_matrix(root, target):
    """The matrix from an element's own coordinates to the root's user space."""
    parents = {c: p for p in root.iter() for c in p}
    chain = []
    node = target
    while node is not None:
        chain.append(node)
        node = parents.get(node)
    m = IDENTITY
    for node in reversed(chain):
        m = mul(m, parse_transform(node.get('transform')))
    return m


def apply(m, pt):
    a, b, c, d, e, f = m
    x, y = pt
    return (a * x + c * y + e, b * x + d * y + f)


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
        # A pin can be a group (rect plus polygons); its first shape is the pin rectangle.
        shape = pin_el
        if local(pin_el.tag) == 'g':
            shape = next((el for el in pin_el.iter()
                          if local(el.tag) in ('rect', 'circle', 'ellipse', 'line')), None)
        if shape is None or center_of(shape) is None:
            raise SystemExit(f'{name}: {svg_id} has no rect, circle, ellipse or line')
        centre = apply(world_matrix(root, shape), center_of(shape))
        leg_el = find_by_id(root, connector + 'leg')
        point = centre
        if leg_el is not None and local(leg_el.tag) == 'line':
            leg_m = world_matrix(root, leg_el)
            a = apply(leg_m, (float(leg_el.get('x1')), float(leg_el.get('y1'))))
            b = apply(leg_m, (float(leg_el.get('x2')), float(leg_el.get('y2'))))
            point = b if math.dist(b, centre) >= math.dist(a, centre) else a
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
