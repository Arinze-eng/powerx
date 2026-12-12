// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import metadata from '../../public/components-metadata.json';
import { SolenoidValveElement, MosfetDriverElement } from '../velxio-elements/actuator-elements';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { valveEnergized } from '../simulation/parts/SolenoidValvePart';
import { useElectricalStore } from '../store/useElectricalStore';

describe('actuator elements', () => {
  it('catalogues local parts and their fixed wiring pins', () => {
    expect(metadata.components.find((c) => c.id === 'solenoid-valve-5v')).toMatchObject({
      tagName: 'velxio-solenoid-valve-5v',
      pinCount: 2,
    });
    expect(metadata.components.find((c) => c.id === 'mosfet-driver-2n7000')).toMatchObject({
      tagName: 'velxio-mosfet-driver-2n7000',
      pinCount: 3,
    });
    expect(new SolenoidValveElement().pinInfo.map((p) => p.name)).toEqual(['+', '-']);
    expect(new MosfetDriverElement().pinInfo.map((p) => p.name)).toEqual(['SIG', 'GND', 'OUT']);
  });
  it('follows solved coil current in either direction and detaches', () => {
    const valve = new SolenoidValveElement();
    const previous = useElectricalStore.getState().branchCurrents;
    const cleanup = PartSimulationRegistry.get('solenoid-valve-5v')!.attachEvents!(
      valve,
      {} as never,
      () => null,
      'valve',
    );
    try {
      useElectricalStore.setState({ branchCurrents: { v_valve_sense: 0.1 } });
      expect(valve.hasAttribute('energized')).toBe(true);
      useElectricalStore.setState({ branchCurrents: { v_valve_sense: -0.1 } });
      expect(valve.hasAttribute('energized')).toBe(true);
      useElectricalStore.setState({ branchCurrents: { v_valve_sense: 0.01 } });
      expect(valve.hasAttribute('energized')).toBe(false);
      expect(valveEnergized(NaN)).toBe(false);
    } finally {
      cleanup();
      useElectricalStore.setState({ branchCurrents: previous });
    }
  });
});
