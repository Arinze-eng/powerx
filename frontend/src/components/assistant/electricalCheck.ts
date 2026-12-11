/** Bind the shared check report to the running editor. */
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { buildInputFromStore } from '../../simulation/spice/storeAdapter';
import { buildNetlist } from '../../simulation/spice/NetlistBuilder';
import { buildPreflightSnapshot, preflightHasSubject, verifyCircuitFromStore } from '../../simulation/verify/verifyFromStore';
import { getSpec, isDesignLocked } from './designLoop';
import { runElectricalCheckOnSnapshot } from './electricalCheckCore';

export async function runElectricalCheck() {
  const sim = useSimulatorStore.getState();
  return runElectricalCheckOnSnapshot({
    sim,
    spec: getSpec(),
    designLocked: isDesignLocked(),
    hasSubject: () => preflightHasSubject(sim),
    verify: () => verifyCircuitFromStore({ captureWaveforms: true }),
    buildDeck: () => buildNetlist({
      ...buildInputFromStore(buildPreflightSnapshot(sim).snap), analysis: { kind: 'op' },
    }),
  });
}
