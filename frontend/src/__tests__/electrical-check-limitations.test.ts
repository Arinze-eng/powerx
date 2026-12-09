import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { resetDesignLoop, setSpecTargets } from '../components/assistant/designLoop';
import { runElectricalCheck } from '../components/assistant/electricalCheck';
import {
  buildPreflightSnapshot,
  verifyCircuitFromStore,
} from '../simulation/verify/verifyFromStore';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';

vi.mock('../simulation/verify/verifyFromStore', async (importOriginal) => {
  const original = await importOriginal<typeof import('../simulation/verify/verifyFromStore')>();
  return { ...original, verifyCircuitFromStore: vi.fn() };
});

const original = useSimulatorStore.getState();
const solveDetails = {
  error: null,
  solveMs: 1,
  submittedNetlist: '',
  pinNetMap: new Map<string, string>(),
  analysisMode: 'op' as const,
};
afterEach(() => {
  useSimulatorStore.setState({
    components: original.components,
    wires: original.wires,
    boards: original.boards,
  } as never);
  resetDesignLoop();
  vi.resetAllMocks();
});

describe('assistant electrical check limitations', () => {
  it('retains verifier errors and unmapped parts when the solve fails', async () => {
    useSimulatorStore.setState({
      components: [{ id: 'mystery', metadataId: 'unknown-model', properties: {}, x: 0, y: 0 }],
      boards: [{ id: 'board', boardKind: 'uno' }],
      wires: [],
    } as never);
    vi.mocked(verifyCircuitFromStore).mockResolvedValue({
      errors: [{ severity: 'error', code: 'solver-failed', message: 'Rejected deck' }],
      warnings: [
        {
          severity: 'warning',
          code: 'unsupported-sensor',
          componentId: 'mystery',
          message: 'Unsupported sensor',
        },
      ],
      componentsChecked: 0,
    });
    setSpecTargets([{ component_id: 'mystery', quantity: 'voltage', pin: 'A', min: 5 }]);
    const report = await runElectricalCheck();
    expect(report.solved).toBe(false);
    expect(report.findings.map((f) => f.code)).toEqual([
      'solver-failed',
      'unsupported-sensor',
      'no-direct-spice-mapping',
    ]);
    expect(report.spec_misses[0]?.value).toBeNull();
    expect(report.safety_limitation).toMatch(/not proof of real electrical safety/i);
    expect(report.safety_limitation).toMatch(/startup spikes/i);
  });

  it('does not use the DC operating point to pass a failed AC transient', async () => {
    const components = [
      { id: 'src', metadataId: 'signal-generator', properties: { waveform: 'sine', frequency: 50, amplitude: 12 }, x: 0, y: 0 },
      { id: 'load', metadataId: 'resistor', properties: { value: '100' }, x: 0, y: 0 },
    ];
    const wires = [
      { id: 'w1', start: { componentId: 'src', pinName: 'SIG' }, end: { componentId: 'load', pinName: '1' } },
      { id: 'w2', start: { componentId: 'src', pinName: 'GND' }, end: { componentId: 'load', pinName: '2' } },
    ];
    useSimulatorStore.setState({ components, boards: [], wires } as never);
    const { snap } = buildPreflightSnapshot({ components, boards: [], wires });
    const { pinNetMap } = buildNetlist({ ...buildInputFromStore(snap), analysis: { kind: 'op' } });
    const net = pinNetMap.get('load:1')!;
    vi.mocked(verifyCircuitFromStore).mockResolvedValue({
      errors: [],
      warnings: [{ severity: 'warning', code: 'solver-failed', message: 'The AC transient could not be evaluated.' }],
      componentsChecked: 2,
      transientStatus: 'incomplete',
      solve: { ...solveDetails, converged: true, nodeVoltages: { '0': 0, [net]: 12 }, branchCurrents: {} },
    });
    setSpecTargets([{ component_id: 'load', quantity: 'voltage', pin: '1', min: 10 }]);
    const report = await runElectricalCheck();
    expect(report.solved).toBe(false);
    expect(report.converged).toBe(true); // only the DC point converged
    expect(report.measurement_mode).toBe('transient-incomplete');
    expect(report.spec_misses[0]?.value).toBeNull();
    expect(report.reason).toMatch(/AC transient did not complete/i);
  });

  it('measures an AC target beyond the 80-part display cap without requiring DC flow', async () => {
    const components = [
      ...Array.from({ length: 80 }, (_, i) => ({ id: `unused-${i}`, metadataId: 'resistor', properties: { value: '1k' }, x: 0, y: 0 })),
      { id: 'src', metadataId: 'signal-generator', properties: { waveform: 'sine', frequency: 50, amplitude: 5 }, x: 0, y: 0 },
      { id: 'load', metadataId: 'resistor', properties: { value: '100' }, x: 0, y: 0 },
    ];
    const wires = [
      { id: 'w1', start: { componentId: 'src', pinName: 'SIG' }, end: { componentId: 'load', pinName: '1' } },
      { id: 'w2', start: { componentId: 'src', pinName: 'GND' }, end: { componentId: 'load', pinName: '2' } },
    ];
    useSimulatorStore.setState({ components, boards: [], wires } as never);
    const { snap } = buildPreflightSnapshot({ components, boards: [], wires });
    const { pinNetMap } = buildNetlist({ ...buildInputFromStore(snap), analysis: { kind: 'op' } });
    const net = pinNetMap.get('load:1')!;
    vi.mocked(verifyCircuitFromStore).mockResolvedValue({
      errors: [], warnings: [], componentsChecked: components.length, transientStatus: 'complete',
      solve: { ...solveDetails, converged: true, nodeVoltages: { '0': 0 }, branchCurrents: {} },
      timeWaveforms: { time: [0, 0.01, 0.02], nodes: new Map([[net, [5, 5, 5]]]), branches: new Map(), period: 0.02 },
    });
    setSpecTargets([{ component_id: 'load', quantity: 'power', min: 0.2, max: 0.3 }]);
    const report = await runElectricalCheck();
    expect(report.parts).toHaveLength(80);
    expect(report.parts.some((p) => p.id === 'load')).toBe(false);
    expect(report.spec_misses).toEqual([]);
  });

  it('does not use a non-converged solve to pass a target', async () => {
    useSimulatorStore.setState({
      components: [],
      boards: [{ id: 'board', boardKind: 'uno' }],
      wires: [],
    } as never);
    vi.mocked(verifyCircuitFromStore).mockResolvedValue({
      errors: [],
      warnings: [],
      componentsChecked: 0,
      solve: { ...solveDetails, converged: false, nodeVoltages: { '0': 0 }, branchCurrents: {} },
    });
    setSpecTargets([{ component_id: 'board', quantity: 'voltage', pin: '5V', min: 5 }]);
    const report = await runElectricalCheck();
    expect(report.solved).toBe(false);
    expect(report.reason).toMatch(/did not converge/);
    expect(report.spec_misses[0]?.value).toBeNull();
  });

  it('does not substitute a DC point for a missing AC waveform or zero for a missing node', async () => {
    const components = [
      {
        id: 'src',
        metadataId: 'signal-generator',
        properties: { waveform: 'sine', frequency: 50, amplitude: 12 },
        x: 0,
        y: 0,
      },
      { id: 'load', metadataId: 'resistor', properties: { value: '100' }, x: 0, y: 0 },
    ];
    const wire = (id: string, a: string, pa: string, b: string, pb: string) => ({
      id,
      start: { componentId: a, pinName: pa },
      end: { componentId: b, pinName: pb },
    });
    const wires = [wire('w1', 'src', 'SIG', 'load', '1'), wire('w2', 'src', 'GND', 'load', '2')];
    useSimulatorStore.setState({ components, boards: [], wires } as never);
    const { snap } = buildPreflightSnapshot({ components, boards: [], wires });
    const { pinNetMap } = buildNetlist({ ...buildInputFromStore(snap), analysis: { kind: 'op' } });
    const net = pinNetMap.get('load:1')!;
    vi.mocked(verifyCircuitFromStore).mockResolvedValue({
      errors: [],
      warnings: [],
      componentsChecked: 2,
      solve: {
        ...solveDetails,
        converged: true,
        nodeVoltages: { '0': 0, [net]: 12 },
        branchCurrents: {},
      },
      timeWaveforms: { time: [0, 1], nodes: new Map(), branches: new Map() },
    });
    setSpecTargets([{ component_id: 'load', quantity: 'voltage', pin: '1', min: 1 }]);
    const report = await runElectricalCheck();
    expect(report.solved).toBe(true);
    expect(report.spec_misses[0]?.value).toBeNull();
    expect(report.spec_misses[0]?.message).toMatch(/no usable transient waveform/);

    // When the DC voltage of either end is absent, a fabricated zero-current
    // resistor reading must not make a power/current target pass.
    vi.mocked(verifyCircuitFromStore).mockResolvedValue({
      errors: [],
      warnings: [],
      componentsChecked: 2,
      solve: { ...solveDetails, converged: true, nodeVoltages: { '0': 0 }, branchCurrents: {} },
    });
    setSpecTargets([{ component_id: 'load', quantity: 'current', max: 1 }]);
    const dc = await runElectricalCheck();
    expect(dc.parts.find((p) => p.id === 'load')?.current_a).toBeUndefined();
    expect(dc.spec_misses[0]?.value).toBeNull();
  });
});
