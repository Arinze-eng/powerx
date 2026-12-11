/**
 * Store-driven pre-flight verification, shared by the Run button
 * (EditorToolbar) and any programmatic runner (extensions can gate their own
 * run paths on the same rules). Builds the worst-case snapshot and solves it.
 *
 * Returns null when there is nothing analysable yet or the solver failed to
 * converge; callers treat null as "don't block".
 */

import { useSimulatorStore } from '../../store/useSimulatorStore';
import { buildInputFromStore } from '../spice/storeAdapter';
import { verifyCircuit, type VerificationResult } from './circuitVerifier';
import { ratedPartFromRegistry } from './partRatings';
import { boardSeatedOnSocketPad } from '../PinTrace';
import { buildPreflightSnapshot, preflightHasSubject } from './preflightSnapshot';
export { buildPreflightSnapshot, preflightHasSubject } from './preflightSnapshot';
export type { PreflightState, PreflightSnapshot } from './preflightSnapshot';

export async function verifyCircuitFromStore(
  options: { captureWaveforms?: boolean } = {},
): Promise<VerificationResult | null> {
  try {
    const sim = useSimulatorStore.getState();
    // Skip if the circuit has not got anything analysable on it yet.
    if (!preflightHasSubject(sim)) return null;

    const { snap, synthesizedPins } = buildPreflightSnapshot({
      components: sim.components.map((c) => ({
        id: c.id,
        metadataId: c.metadataId,
        properties: c.properties,
      })),
      wires: sim.wires,
      boards: sim.boards.map((b) => ({ id: b.id, boardKind: b.boardKind })),
    });
    const input = buildInputFromStore(snap);
    // The transistors are held to the ratings in their metadata (#138). A
    // board plugged into a socket is on the socket's pads with no wire drawn.
    const result = await verifyCircuit(input, {
      synthesizedPins,
      ratingsOf: ratedPartFromRegistry,
      captureWaveforms: options.captureWaveforms,
      socketSeatedPad: (componentId, pinName) =>
        boardSeatedOnSocketPad(sim, componentId, pinName) !== null,
    });
    // Concise outcome log: verification failing silently in production is
    // hard to spot otherwise (the rules read 0 A when currents are missing).
    console.log(
      '[verify]',
      JSON.stringify({
        errors: result.errors.map((e) => e.code),
        warnings: result.warnings.map((w) => w.code),
        solved: !!result.solve,
        branches: result.solve ? Object.keys(result.solve.branchCurrents) : null,
        nodes: result.solve ? Object.keys(result.solve.nodeVoltages) : null,
      }),
    );
    return result;
  } catch (err) {
    console.warn('[verifyCircuit] failed', err);
    return null;
  }
}
