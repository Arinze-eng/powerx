// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import metadata from '../../public/components-metadata.json';
import type { ComponentMetadata } from '../types/component-metadata';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import { fanSpeedFromCurrent } from '../simulation/parts/FanPart';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { useElectricalStore } from '../store/useElectricalStore';
import { DcFanElement } from '../velxio-elements/fan-element';

const fanMetadata = (metadata as { components: ComponentMetadata[] }).components.find(
  (component) => component.id === 'dc-fan',
);

describe('local DC fan', () => {
  it('is a two-pin motors component with a locally registered custom tag', () => {
    expect(fanMetadata).toMatchObject({
      id: 'dc-fan',
      tagName: 'velxio-dc-fan',
      category: 'motors',
      pinCount: 2,
    });
  });

  it('emits a two-terminal 62.5 ohm load and current-sense source', () => {
    const component = {
      id: 'fan1',
      metadataId: 'dc-fan',
      properties: {},
    } as Parameters<typeof componentToSpice>[0];
    const emission = componentToSpice(
      component,
      (pin) => ({ VCC: 'supply', GND: '0' })[pin] ?? null,
      { vcc: 5 },
    );

    expect(emission?.cards).toEqual([
      'V_fan1_sense supply fan1_winding DC 0',
      'R_fan1_winding fan1_winding 0 62.5',
    ]);
  });

  it('has stable wire pins and spins only when its speed is nonzero', () => {
    const fan = new DcFanElement();
    expect(fan.pinInfo.map(({ name, x, y }) => ({ name, x, y }))).toEqual([
      { name: 'VCC', x: 0, y: 48 },
      { name: 'GND', x: 96, y: 48 },
    ]);
    expect(fan.hasAttribute('running')).toBe(false);
    fan.speed = 0.5;
    expect(fan.hasAttribute('running')).toBe(true);
    expect(fan.style.getPropertyValue('--fan-duration')).toBe('0.75s');
    expect(fan.style.getPropertyValue('--fan-direction')).toBe('normal');
    fan.speed = -0.5;
    expect(fan.style.getPropertyValue('--fan-direction')).toBe('reverse');
    fan.speed = 0;
    expect(fan.hasAttribute('running')).toBe(false);
  });

  it('updates rotor speed when the solved fan current changes', () => {
    const logic = PartSimulationRegistry.get('dc-fan');
    expect(logic?.attachEvents).toBeTypeOf('function');
    const fan = new DcFanElement();
    const componentId = 'fan-test';
    const branchKey = `v_${componentId}_sense`;
    const store = useElectricalStore;
    const previous = store.getState().branchCurrents;
    const cleanup = logic!.attachEvents!(fan, {} as never, () => null, componentId);

    try {
      store.setState({ branchCurrents: { ...(previous ?? {}), [branchKey]: 0.04 } });
      expect(fan.speed).toBeCloseTo(0.5);
      store.setState({ branchCurrents: { ...(previous ?? {}), [branchKey]: -0.04 } });
      expect(fan.speed).toBeCloseTo(-0.5);
      store.setState({ branchCurrents: { ...(previous ?? {}), [branchKey]: 0 } });
      expect(fan.speed).toBe(0);
    } finally {
      cleanup();
      store.setState({ branchCurrents: previous });
    }
  });

  it('maps signed current to bounded rotor speed', () => {
    expect(fanSpeedFromCurrent(0)).toBe(0);
    expect(fanSpeedFromCurrent(0.04)).toBeCloseTo(0.5);
    expect(fanSpeedFromCurrent(-0.04)).toBeCloseTo(-0.5);
    expect(fanSpeedFromCurrent(0.2)).toBe(1);
    expect(fanSpeedFromCurrent(Number.NaN)).toBe(0);
  });
});
