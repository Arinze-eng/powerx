import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { resetDesignLoop } from '../components/assistant/designLoop';
import { runElectricalCheck } from '../components/assistant/electricalCheck';
import { verifyCircuitFromStore } from '../simulation/verify/verifyFromStore';
import { isSpiceMapped } from '../simulation/spice/componentToSpice';

vi.mock('../simulation/verify/verifyFromStore', async (importOriginal) => {
  const original = await importOriginal<typeof import('../simulation/verify/verifyFromStore')>();
  return { ...original, verifyCircuitFromStore: vi.fn() };
});

const original = useSimulatorStore.getState();
const component = (id: string, metadataId: string) => ({
  id,
  metadataId,
  properties: {},
  x: 0,
  y: 0,
});
const mappings = [
  ['mppt-solar-charger', 'simplified-mppt-model', /bounded charging approximation.*not a dynamic maximum-power-point tracking/i],
  [
    'ptc-ruef090',
    'simplified-ptc-model',
    /fixed 0\.15 ohm resistor.*trip, reset, and thermal dynamics/i,
  ],
  ['fuse-5x20', 'simplified-fuse-model', /fixed 0\.05 ohm resistor.*blowing is not simulated/i],
  [
    'mov-v10e275p',
    'simplified-mov-model',
    /static symmetric varistor knee.*surge energy.*thermal failure/i,
  ],
  [
    'scr-bt151-800r',
    'simplified-scr-model',
    /gate-controlled switch in series with a diode.*latching and holding-current/i,
  ],
  [
    'triac-bta16-600b',
    'simplified-triac-model',
    /gate-controlled switch.*commutation is not simulated/i,
  ],
  [
    'igbt-ikp15n60t',
    'simplified-igbt-model',
    /voltage-controlled switch and diode.*switching tail, thermal, surge, and safe operating area/i,
  ],
  [
    'igbt-ikw40n120h3',
    'simplified-igbt-model',
    /voltage-controlled switch and diode.*switching tail, thermal, surge, and safe operating area/i,
  ],
] as const;

afterEach(() => {
  useSimulatorStore.setState({
    components: original.components,
    wires: original.wires,
    boards: original.boards,
  } as never);
  resetDesignLoop();
  vi.resetAllMocks();
});

describe('electrical_check power model fidelity', () => {
  it('reports each actual mapped limitation per present part on a solved check', async () => {
    expect(mappings.every(([id]) => isSpiceMapped(id))).toBe(true);
    useSimulatorStore.setState({
      components: [
        ...mappings.map(([id], i) => component(`part-${i}`, id)),
        component('another-ptc', 'ptc-ruef090'),
        component('ordinary', 'resistor'),
      ],
      boards: [{ id: 'board', boardKind: 'uno' }],
      wires: [],
    } as never);
    vi.mocked(verifyCircuitFromStore).mockResolvedValue({
      errors: [],
      warnings: [],
      componentsChecked: 10,
      solve: {
        error: null,
        solveMs: 1,
        submittedNetlist: '',
        pinNetMap: new Map(),
        analysisMode: 'op',
        converged: true,
        nodeVoltages: { '0': 0 },
        branchCurrents: {},
      },
    });

    const report = await runElectricalCheck();
    expect(report.solved).toBe(true);
    expect(report.findings).toHaveLength(9);
    mappings.forEach(([, code, message], i) => {
      expect(report.findings).toContainEqual({
        severity: 'warning',
        code,
        component_id: `part-${i}`,
        message: expect.stringMatching(message),
      });
    });
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        severity: 'warning',
        code: 'simplified-ptc-model',
        component_id: 'another-ptc',
      }),
    );
    expect(report.findings.some((f) => f.component_id === 'ordinary')).toBe(false);
  });

  it('retains warnings alongside verifier errors when no solution is returned', async () => {
    useSimulatorStore.setState({
      components: [component('scr', 'scr-bt151-800r')],
      boards: [{ id: 'board', boardKind: 'uno' }],
      wires: [],
    } as never);
    vi.mocked(verifyCircuitFromStore).mockResolvedValue({
      errors: [{ severity: 'error', code: 'solver-failed', message: 'Rejected deck' }],
      warnings: [],
      componentsChecked: 0,
    });
    const report = await runElectricalCheck();
    expect(report.solved).toBe(false);
    expect(report.findings.map((f) => f.code)).toEqual(['solver-failed', 'simplified-scr-model']);
    expect(report.findings[1]?.component_id).toBe('scr');
  });

  it('reports only the present matching parts even before preflight has a subject', async () => {
    useSimulatorStore.setState({
      components: [component('triac', 'triac-bta16-600b'), component('other', 'resistor')],
      boards: [],
      wires: [],
    } as never);
    const report = await runElectricalCheck();
    expect(report.solved).toBe(false);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      severity: 'warning',
      code: 'simplified-triac-model',
      component_id: 'triac',
    });
    expect(verifyCircuitFromStore).not.toHaveBeenCalled();
  });

  it('discloses model warnings omitted by the findings cap', async () => {
    useSimulatorStore.setState({
      components: [
        ...Array.from({ length: 35 }, (_, i) => component(`unknown-${i}`, 'unknown-model')),
        component('fuse', 'fuse-5x20'),
      ],
      boards: [],
      wires: [],
    } as never);
    const report = await runElectricalCheck();
    expect(report.findings).toHaveLength(30);
    expect(report.findings.at(-1)).toMatchObject({
      code: 'findings-truncated', severity: 'warning',
      message: expect.stringMatching(/model-coverage limitation/i),
    });
  });

  it('keeps model warnings if verification throws', async () => {
    useSimulatorStore.setState({
      components: [component('ptc', 'ptc-ruef090')],
      boards: [{ id: 'board', boardKind: 'uno' }],
      wires: [],
    } as never);
    vi.mocked(verifyCircuitFromStore).mockRejectedValue(new Error('verification failed'));
    const report = await runElectricalCheck();
    expect(report.solved).toBe(false);
    expect(report.reason).toBe('verification failed');
    expect(report.findings).toEqual([
      expect.objectContaining({
        code: 'simplified-ptc-model',
        component_id: 'ptc',
        severity: 'warning',
      }),
    ]);
  });
});
