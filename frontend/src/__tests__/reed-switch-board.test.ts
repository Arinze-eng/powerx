// @vitest-environment jsdom
/** Real SPICE deck publishes to the production board input connector. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';

const sim = { setPinState: vi.fn(), spiceDrivenInputs: true, ownsPin: () => false };
const electrical = {
  nodeVoltages: {} as Record<string, number>,
  pinNetMap: new Map<string, string>(),
  sourcedNets: new Set<string>(),
  voltageSources: [] as string[],
};
vi.mock('../store/useSimulatorStore', () => ({
  useSimulatorStore: {
    getState: () => ({ boards: [{ id: 'uno', boardKind: 'arduino-uno' }] }),
    subscribe: () => () => {},
  },
  getBoardSimulator: () => sim,
  getBoardPinManager: () => ({ getOutputPins: () => new Set<number>() }),
}));
vi.mock('../store/useElectricalStore', () => ({
  useElectricalStore: { getState: () => electrical, subscribe: () => () => {} },
}));
const { connectDigitalInputsToMcu } = await import('../simulation/spice/connectDigitalInputsToMcu');
const solver = new NgSpiceNodeAdapter();
beforeAll(() => solver.init(), 60_000);
afterAll(() => solver.dispose());
const wire = (a: [string, string], b: [string, string]) => ({
  id: a.join('') + b.join(''),
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});
async function read(closed: boolean, connected: boolean) {
  const wires = [
    wire(['uno', '5V'], ['r', '1']),
    wire(['r', '2'], ['uno', '2']),
    wire(['uno', '2'], ['reed', '1']),
  ];
  if (connected) wires.push(wire(['reed', '2'], ['uno', 'GND.1']));
  const input = buildInputFromStore({
    components: [
      { id: 'r', metadataId: 'resistor', properties: { value: '10k' } },
      { id: 'reed', metadataId: 'reed-switch', properties: { closed } },
    ],
    wires,
    boards: [{ id: 'uno', boardKind: 'arduino-uno', pinStates: {} }],
  } as never);
  input.analysis = { kind: 'op' };
  const deck = buildNetlist(input);
  await solver.loadCircuit(deck.netlist);
  const solved = await solver.solve(
    { kind: 'op' },
    { vectorsOfInterest: deck.nets.map((n) => `v(${n})`) },
  );
  electrical.pinNetMap = deck.pinNetMap;
  electrical.sourcedNets = deck.sourcedNets;
  electrical.voltageSources = deck.voltageSources;
  electrical.nodeVoltages = Object.fromEntries(
    deck.nets.map((n) => [n, n === '0' ? 0 : (solved.vectors.get(`v(${n})`)?.real[0] ?? NaN)]),
  );
  sim.setPinState.mockClear();
  connectDigitalInputsToMcu()();
  return sim.setPinState.mock.calls;
}
describe('reed switch digital input', () => {
  it(
    'delivers the solved level, not an invented part-level GPIO event',
    { timeout: 60_000 },
    async () => {
      expect(await read(false, true)).toContainEqual([2, true]);
      expect(await read(true, true)).toContainEqual([2, false]);
      expect(await read(true, false)).toContainEqual([2, true]);
    },
  );
});
