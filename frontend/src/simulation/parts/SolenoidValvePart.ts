import { useElectricalStore } from '../../store/useElectricalStore';
import { PartSimulationRegistry } from './PartSimulationRegistry';

// Generic normally-closed valve pulls in at 75% of nominal coil current.
export function valveEnergized(current: number): boolean {
  return Number.isFinite(current) && Math.abs(current) >= 0.075;
}

PartSimulationRegistry.register('solenoid-valve-5v', {
  attachEvents: (element, _simulator, _getArduinoPinHelper, componentId) => {
    const key = `v_${componentId}_sense`.toLowerCase();
    const update = () =>
      element.toggleAttribute(
        'energized',
        valveEnergized(useElectricalStore.getState().branchCurrents?.[key] ?? 0),
      );
    update();
    return useElectricalStore.subscribe((state, previous) => {
      if (state.branchCurrents !== previous.branchCurrents) update();
    });
  },
});
