// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import metadata from '../../public/components-metadata.json';
import overrides from '../../../scripts/component-overrides.json';
import { ReedSwitchElement } from '../velxio-elements/reed-switch-element';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/BasicParts';
import { PROPERTY_CHANGE_EVENT } from '../simulation/parts/partUtils';
import { tagOwnsPointer } from '../utils/partOwnsPointer';
import { isHandSwitch } from '../simulation/spice/componentToSpice';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';

const w = (id: string, a: [string, string], b: [string, string]) => ({
  id,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});
const solver = new NgSpiceNodeAdapter();
beforeAll(() => solver.init(), 60_000);
afterAll(() => solver.dispose());

/** Board pin 2 with a real 10k pullup; contact to GND or, deliberately, 5V. */
async function solve(
  closed: boolean | string,
  contact: 'ground' | 'vcc' | 'disconnected',
  reverse = false,
) {
  const a = reverse ? '2' : '1';
  const b = reverse ? '1' : '2';
  const wires = [
    w('p1', ['uno', '5V'], ['r', '1']),
    w('p2', ['r', '2'], ['uno', '2']),
    w('p3', ['uno', '2'], ['reed', a]),
  ];
  if (contact !== 'disconnected')
    wires.push(w('p4', ['reed', b], ['uno', contact === 'ground' ? 'GND.1' : '5V']));
  const input = buildInputFromStore({
    components: [
      { id: 'reed', metadataId: 'reed-switch', properties: { closed } },
      { id: 'r', metadataId: 'resistor', properties: { value: '10k' } },
    ],
    wires,
    boards: [{ id: 'uno', boardKind: 'arduino-uno', pinStates: {} }],
  } as never);
  input.analysis = { kind: 'op' };
  const deck = buildNetlist(input);
  await solver.loadCircuit(deck.netlist);
  const result = await solver.solve(
    { kind: 'op' },
    { vectorsOfInterest: deck.nets.map((n) => `v(${n})`) },
  );
  const net = deck.pinNetMap.get('uno:2')!;
  return { volts: net === '0' ? 0 : (result.vectors.get(`v(${net})`)?.real[0] ?? NaN), deck };
}

describe('reed switch', () => {
  it('catalog, pins, interactive state and event lifecycle agree without any direct GPIO injection', () => {
    const catalog = metadata.components.find((c) => c.id === 'reed-switch');
    expect(catalog).toEqual(overrides._customComponents.find((c) => c.id === 'reed-switch'));
    const el = document.createElement('velxio-reed-switch') as ReedSwitchElement;
    document.body.append(el);
    expect(el.pinInfo.map((p) => [p.name, p.x, p.y])).toEqual([
      ['1', 0, 40],
      ['2', 140, 40],
    ]);
    expect(el.closed).toBe(false);
    expect(tagOwnsPointer(el.tagName)).toBe(true);
    expect(isHandSwitch('reed-switch')).toBe(true);
    const inject = vi.fn();
    const changes = vi.fn();
    window.addEventListener(PROPERTY_CHANGE_EVENT, changes);
    const cleanup = PartSimulationRegistry.get('reed-switch')!.attachEvents!(
      el,
      { setPinState: inject } as never,
      () => 2,
      'reed',
    );
    el.click();
    expect(el.closed).toBe(true);
    expect(changes.mock.calls[0][0].detail).toEqual({
      componentId: 'reed',
      propName: 'closed',
      value: true,
    });
    el.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    expect(el.closed).toBe(false);
    expect(inject).not.toHaveBeenCalled();
    cleanup();
    el.click();
    expect(changes).toHaveBeenCalledTimes(2);
    window.removeEventListener(PROPERTY_CHANGE_EVENT, changes);
    el.remove();
  });

  it(
    'solves an open and closed contact with real pull-up wiring, either terminal orientation',
    { timeout: 60_000 },
    async () => {
      for (const reverse of [false, true]) {
        const open = await solve(false, 'ground', reverse);
        const closed = await solve(true, 'ground', reverse);
        expect(open.volts).toBeGreaterThan(4.9);
        expect(closed.volts).toBeLessThan(0.1);
        expect([...closed.deck.handContacts]).toContain('r_reed_contact');
      }
      expect((await solve('false', 'ground')).volts).toBeGreaterThan(4.9);
    },
  );
  it(
    'does not pretend a disconnected or wrongly wired contact drives LOW',
    { timeout: 60_000 },
    async () => {
      expect((await solve(true, 'disconnected')).volts).toBeGreaterThan(4.9);
      expect((await solve(true, 'vcc')).volts).toBeGreaterThan(4.9);
    },
  );
});
