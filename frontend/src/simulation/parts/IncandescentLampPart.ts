import { useElectricalStore, type SolveWindowState } from '../../store/useElectricalStore';
import { senseBranchKey } from '../spice/branchKey';
import { readSpan, spanStats } from '../spice/waveformStats';
import type { TimeWaveforms } from '../spice/types';
import { lampResistance, lampWatts } from './incandescentModel';
import { PartSimulationRegistry } from './PartSimulationRegistry';

/** Mean squared filament current, integrated in time rather than averaging adaptive samples. */
function meanSquare(current: number | undefined, wave: TimeWaveforms | undefined, key: string): number | undefined {
  const samples = wave?.branches.get(key);
  // A transient with no current vector has no trustworthy RMS reading.
  if (wave && (!samples || samples.length < 2)) return undefined;
  if (wave && samples) {
    const span = readSpan(wave.time, wave.period);
    const stats = span && spanStats(wave.time, samples, span);
    if (stats && Number.isFinite(stats.rms)) return stats.rms ** 2;
    return undefined;
  }
  return current !== undefined && Number.isFinite(current) ? current ** 2 : undefined;
}

/** Approximate light as a monotonic fraction of rated electrical power. */
export function lampBrightness(id: string, wattage: unknown): number {
  const state = useElectricalStore.getState();
  if (!state.converged || state.error) return 0;
  const key = senseBranchKey(id);
  let squared: number | undefined;
  const window = state.window;
  if (window && window.states.length > 1 && (!state.timeWaveforms || window.states.every(s => s.timeWaveforms))) {
    let sum = 0;
    let weight = 0;
    for (const s of window.states as SolveWindowState[]) {
      const value = meanSquare(s.branchCurrents[key], s.timeWaveforms, key);
      if (value === undefined) return 0;
      sum += s.weight * value;
      weight += s.weight;
    }
    if (weight > 0) squared = sum / weight;
  } else {
    squared = meanSquare(state.branchCurrents[key], state.timeWaveforms, key);
  }
  if (squared === undefined || !Number.isFinite(squared)) return 0;
  const fraction = squared * lampResistance(wattage) / lampWatts(wattage);
  // Below this numerical leakage is not visibly lit.
  return fraction < 1e-6 ? 0 : Math.min(1, fraction);
}

PartSimulationRegistry.register('incandescent-lamp-230v', {
  attachEvents: (element, _simulator, _getPin, id) => {
    const lamp = element as HTMLElement & { brightness: number; wattage: unknown };
    const update = () => { lamp.brightness = lampBrightness(id, lamp.wattage); };
    const unsub = useElectricalStore.subscribe(update);
    update();
    return () => { unsub(); lamp.brightness = 0; };
  },
});
