import { useElectricalStore, type ElectricalSnapshot } from '../../store/useElectricalStore';
import { PartSimulationRegistry } from './PartSimulationRegistry';

type MotorVisual = { state: 'unknown' | 'off' | 'running' | 'approximate'; reverse: boolean };

/** A visual heuristic, not a measurement of speed, flow, or mechanical direction. */
export function motorPowered(snapshot: ElectricalSnapshot, id: string): MotorVisual {
  const unknown: MotorVisual = { state: 'unknown', reverse: false };
  if (
    !snapshot.converged ||
    snapshot.error ||
    snapshot.measurementInvalidated ||
    snapshot.analysisMode === 'ac'
  )
    return unknown;
  const a = snapshot.pinNetMap.get(`${id}:+`),
    b = snapshot.pinNetMap.get(`${id}:-`);
  if (!a || !b || a === b || !snapshot.floatingNets) return unknown;
  // A solver's artificial reference is not a power supply. Require both
  // terminals to be backed and to have a verified reference to ground.
  if (
    ![a, b].every(
      (n) => snapshot.sourcedNets.has(n) && (n === '0' || !snapshot.floatingNets!.has(n)),
    )
  )
    return unknown;
  const va = a === '0' ? 0 : snapshot.nodeVoltages[a];
  const vb = b === '0' ? 0 : snapshot.nodeVoltages[b];
  const i = snapshot.branchCurrents[`v_${id}_sense`.toLowerCase()];
  if (
    va == null ||
    vb == null ||
    i == null ||
    !Number.isFinite(va) ||
    !Number.isFinite(vb) ||
    !Number.isFinite(i)
  )
    return unknown;
  const v = va - vb;
  if (snapshot.measurementSynthetic) {
    // These scalars may be a mean-state solve, not a PWM transient. Never
    // infer rotation direction or speed from them, even if PWM is elsewhere.
    return v * i > 0.001 ? { state: 'approximate', reverse: false } : unknown;
  }
  return v * i > 0.001 ? { state: 'running', reverse: v < 0 } : { state: 'off', reverse: false };
}
for (const id of ['dc-motor-5v', 'water-pump-5v']) {
  PartSimulationRegistry.register(id, {
    attachEvents: (element, _simulator, _helper, componentId) => {
      const update = () => {
        const { state, reverse } = motorPowered(useElectricalStore.getState(), componentId);
        element.toggleAttribute('running', state === 'running');
        element.toggleAttribute('approximate', state === 'approximate');
        element.toggleAttribute('unknown', state === 'unknown');
        element.style.setProperty('--direction', reverse ? 'reverse' : 'normal');
        element.title =
          state === 'approximate'
            ? 'Approximate electrical power indication; PWM motion, direction and speed are unknown.'
            : state === 'unknown'
              ? 'Motor/pump state unknown; no valid referenced measurement.'
              : 'Illustrative electrical power indication; not measured speed or flow.';
      };
      update();
      const unsubscribe = useElectricalStore.subscribe(update);
      return () => {
        unsubscribe();
        element.removeAttribute('running');
        element.removeAttribute('approximate');
        element.removeAttribute('unknown');
        element.removeAttribute('title');
      };
    },
  });
}
