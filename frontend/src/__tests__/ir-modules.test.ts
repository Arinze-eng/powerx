/** The withdrawn modules must not attach and displace an existing HC-SR04. */
import { describe, expect, it } from 'vitest';
import { LineSensorHub } from '../simulation/line/LineSensorHub';
import type { LineHostPort } from '../simulation/line/LineHost';
import { PartSimulationRegistry } from '../simulation/parts';

describe('withdrawn infrared modules', () => {
  it('has no canvas part adapters while retaining the existing receiver', () => {
    expect(PartSimulationRegistry.get('ir-obstacle')).toBeUndefined();
    expect(PartSimulationRegistry.get('ir-transmitter')).toBeUndefined();
    expect(PartSimulationRegistry.get('ir-receiver')).toBeDefined();
  });

  it('rejects obstacle attachment without evicting the HC-SR04 on its trigger pin', () => {
    const port: LineHostPort = {
      now: () => 1000,
      clockHz: () => 16e6,
      scheduleEdge: () => {},
      scheduleRelease: () => {},
      restPad: () => {},
      onPad: () => () => {},
    };
    const hub = new LineSensorHub(port);
    expect(hub.attach({ sensor_type: 'hc-sr04', pin: 4, echo_pin: 5 })).toBe(true);
    expect(hub.attach({ sensor_type: 'ir-obstacle', pin: 4, powered: true })).toBe(false);
    expect(hub.records()).toEqual([{ sensor_type: 'hc-sr04', pin: 4, echo_pin: 5 }]);
    expect(hub.ownsPin(5)).toBe(true);
    hub.detachAll();
  });
});
