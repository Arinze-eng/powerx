/** Live-editor binding; the measurement core also runs in the offline worker. */
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { NgSpiceWorkerAdapter } from '../../simulation/spice/adapters/NgSpiceWorkerAdapter';
import { circuitReadoutSignature } from '../../simulation/spice/circuitReadoutSignature';
import { runAnalogMeasurement } from './analogMeasurementCore';
import type { ToolOutcome } from './assistantTools';

export { resolveMeasurement, summarizeMeasurement } from './analogMeasurementCore';

let busy = false;
let revisionCounter = 0;

export async function runAssistantMeasurement(
  name: 'probe_voltage' | 'inspect_waveform',
  args: unknown,
  signal?: AbortSignal,
): Promise<ToolOutcome> {
  let unsubscribe: (() => void) | undefined;
  try {
    return await runAnalogMeasurement(name, args, () => {
      if (typeof Worker === 'undefined')
        return { ok: false, data: { status: 'browser_required', error: 'The ngspice browser worker is required.' } };
      if (busy)
        return { ok: false, data: { status: 'busy', error: 'Another browser probe is running. Try again after it finishes.' } };
      const canvas = useSimulatorStore.getState();
      const signature = circuitReadoutSignature(canvas);
      let lastState = canvas;
      let stale = false;
      unsubscribe = useSimulatorStore.subscribe((state) => {
        if (
          state.components !== lastState.components ||
          state.wires !== lastState.wires ||
          state.boards !== lastState.boards ||
          state.burntComponents !== lastState.burntComponents ||
          state.hydrationSeq !== lastState.hydrationSeq
        ) {
          stale ||= circuitReadoutSignature(state) !== signature;
        }
        lastState = state;
      });
      busy = true;
      return {
        canvas: { ...canvas, boards: canvas.boards.map((b) => ({ ...b, pinStates: {} })) },
        revision: ++revisionCounter,
        makeSolver: () => new NgSpiceWorkerAdapter(),
        isStale: () => stale,
      };
    }, signal);
  } finally {
    if (unsubscribe) {
      unsubscribe();
      busy = false;
    }
  }
}
