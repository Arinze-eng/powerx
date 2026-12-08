import { useElectricalStore } from '../../store/useElectricalStore';
import { PartSimulationRegistry } from './PartSimulationRegistry';

/** Signed rotor speed for the fan's 80 mA nominal 5 V operating point. */
export function fanSpeedFromCurrent(currentA: number): number {
  if (!Number.isFinite(currentA)) return 0;
  return Math.max(-1, Math.min(1, currentA / 0.08));
}

PartSimulationRegistry.register('dc-fan', {
  attachEvents: (element, _simulator, _getArduinoPinHelper, componentId) => {
    const fan = element as HTMLElement & { speed?: number };
    const branchKey = `v_${componentId}_sense`.toLowerCase();

    const update = () => {
      const current = useElectricalStore.getState().branchCurrents?.[branchKey] ?? 0;
      fan.speed = fanSpeedFromCurrent(current);
    };

    // Render the most recent solve immediately, then follow every new SPICE
    // branch-current result. This works for MCU-driven and boardless circuits.
    update();
    return useElectricalStore.subscribe((state, previous) => {
      if (state.branchCurrents !== previous.branchCurrents) update();
    });
  },
});
