// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import metadata from '../../public/components-metadata.json';
import { DcMotorElement, WaterPumpElement } from '../velxio-elements/motor-elements';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/MotorLoadPart';
import { useElectricalStore } from '../store/useElectricalStore';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import { runNetlist } from './helpers/testSolver';
import type { BuildNetlistInput } from '../simulation/spice/types';

afterEach(() => useElectricalStore.getState().reset());

describe.each([
  ['dc-motor-5v', DcMotorElement, 0.08],
  ['water-pump-5v', WaterPumpElement, 0.05],
] as const)('%s', (id, Element, nominal) => {
  it('has fixed pins and only animates when a valid solver result supplies power', () => {
    expect(metadata.components.find((c) => c.id === id)).toMatchObject({
      pinCount: 2,
      tagName: `velxio-${id}`,
    });
    const el = new Element();
    expect(el.pinInfo.map((p) => p.name)).toEqual(['+', '-']);
    const detach = PartSimulationRegistry.get(id)!.attachEvents!(
      el,
      {} as never,
      () => null,
      'load',
    );
    expect(el.hasAttribute('running')).toBe(false);
    const map = new Map([
      ['load:+', 'supply'],
      ['load:-', '0'],
    ]);
    useElectricalStore.setState({
      pinNetMap: map,
      sourcedNets: new Set(['supply', '0']),
      floatingNets: new Set(),
      nodeVoltages: { supply: 5 },
      branchCurrents: { v_load_sense: nominal },
    });
    expect(el.hasAttribute('running')).toBe(true);
    useElectricalStore.setState({ measurementSynthetic: true });
    expect(el.hasAttribute('running')).toBe(false);
    expect(el.hasAttribute('approximate')).toBe(true);
    expect(el.style.getPropertyValue('--direction')).toBe('normal');
    useElectricalStore.setState({
      nodeVoltages: { supply: -5 },
      branchCurrents: { v_load_sense: -nominal },
    });
    expect(el.hasAttribute('approximate')).toBe(true);
    expect(el.style.getPropertyValue('--direction')).toBe('normal');
    useElectricalStore.setState({ branchCurrents: { v_load_sense: nominal } });
    expect(el.hasAttribute('approximate')).toBe(false); // returning energy is not powered
    expect(el.hasAttribute('unknown')).toBe(true);
    useElectricalStore.setState({
      nodeVoltages: { supply: 5 },
      branchCurrents: { v_load_sense: nominal },
    });
    useElectricalStore.setState({ floatingNets: new Set(['supply']) });
    expect(el.hasAttribute('approximate')).toBe(false);
    expect(el.hasAttribute('unknown')).toBe(true);
    useElectricalStore.setState({ floatingNets: undefined });
    expect(el.hasAttribute('approximate')).toBe(false);
    expect(el.hasAttribute('unknown')).toBe(true);
    useElectricalStore.setState({ floatingNets: new Set(), measurementSynthetic: false });
    useElectricalStore.setState({ nodeVoltages: { supply: 0 } });
    expect(el.hasAttribute('running')).toBe(false);
    useElectricalStore.setState({
      nodeVoltages: { supply: -5 },
      branchCurrents: { v_load_sense: -nominal },
    });
    expect(el.hasAttribute('running')).toBe(true);
    expect(el.style.getPropertyValue('--direction')).toBe('reverse');
    useElectricalStore.setState({ converged: false });
    expect(el.hasAttribute('running')).toBe(false);
    useElectricalStore.setState({ converged: true, measurementInvalidated: true });
    expect(el.hasAttribute('running')).toBe(false);
    useElectricalStore.setState({
      measurementInvalidated: false,
      branchCurrents: { v_load_sense: NaN },
    });
    expect(el.hasAttribute('running')).toBe(false);
    detach();
  });
  it(
    'draws real ngspice current through the 2N7000 and turns off',
    { timeout: 60000 },
    async () => {
      const wires: BuildNetlistInput['wires'] = [];
      const w = (a: [string, string], b: [string, string]) =>
        wires.push({
          id: `w${wires.length}`,
          start: { componentId: a[0], pinName: a[1] },
          end: { componentId: b[0], pinName: b[1] },
        });
      w(['uno', '5V'], ['load', '+']);
      w(['load', '-'], ['driver', 'OUT']);
      w(['driver', 'GND'], ['uno', 'GND']);
      w(['driver', 'SIG'], ['uno', '9']);
      const deck = (signal: number): BuildNetlistInput => ({
        components: [
          { id: 'load', metadataId: id, properties: {} },
          { id: 'driver', metadataId: 'mosfet-driver-2n7000', properties: {} },
        ],
        wires,
        boards: [
          {
            id: 'uno',
            vcc: 5,
            pins: { '9': { type: 'digital', v: signal } },
            groundPinNames: ['GND'],
            vccPinNames: ['5V'],
          },
        ],
        analysis: { kind: 'op' },
      });
      const on = await runNetlist(buildNetlist(deck(5)).netlist);
      const off = await runNetlist(buildNetlist(deck(0)).netlist);
      const weak = await runNetlist(buildNetlist(deck(3.3)).netlist);
      expect(on.dcValue('i(v_load_sense)')).toBeGreaterThan(nominal * 0.8);
      expect(on.dcValue('i(v_load_sense)')).toBeLessThan(nominal);
      expect(Math.abs(off.dcValue('i(v_load_sense)'))).toBeLessThan(1e-5);
      expect(weak.dcValue('i(v_load_sense)')).toBeLessThan(on.dcValue('i(v_load_sense)'));
    },
  );
  it('obeys voltage polarity and has no current at zero volts', { timeout: 60000 }, async () => {
    const load = componentToSpice(
      { id: 'load', metadataId: id, properties: {} } as Parameters<typeof componentToSpice>[0],
      (p) => (({ '+': 'supply', '-': '0' }) as Record<string, string>)[p] ?? null,
      { vcc: 5 },
    )!;
    const solve = (voltage: number) =>
      runNetlist(
        ['direct motor', `V_supply supply 0 DC ${voltage}`, ...load.cards, '.op', '.end'].join(
          '\n',
        ),
      );
    expect((await solve(5)).dcValue('i(v_load_sense)')).toBeCloseTo(nominal, 4);
    expect((await solve(-5)).dcValue('i(v_load_sense)')).toBeCloseTo(-nominal, 4);
    expect(Math.abs((await solve(0)).dcValue('i(v_load_sense)'))).toBeLessThan(1e-9);
  });
  it(
    'has inductive transient and benefits from an external flyback diode',
    { timeout: 60000 },
    async () => {
      const load = componentToSpice(
        { id: 'load', metadataId: id, properties: {} } as Parameters<typeof componentToSpice>[0],
        (p) => (({ '+': 'supply', '-': 'drain' }) as Record<string, string>)[p] ?? null,
        { vcc: 5 },
      )!;
      const driver = componentToSpice(
        { id: 'q', metadataId: 'mosfet-driver-2n7000', properties: {} } as Parameters<
          typeof componentToSpice
        >[0],
        (p) => (({ SIG: 'input', OUT: 'drain', GND: '0' }) as Record<string, string>)[p] ?? null,
        { vcc: 5 },
      )!;
      const solve = (diode: boolean) =>
        runNetlist(
          [
            'motor transient',
            'V_supply supply 0 DC 5',
            'V_input input 0 PULSE(0 5 2m 1u 1u 3m 10m)',
            ...load.cards,
            ...driver.cards,
            ...driver.modelsUsed,
            ...(diode ? ['D_fly drain supply Dfly', '.model Dfly D(Is=1n)'] : []),
            '.tran 10u 8m',
            '.end',
          ].join('\n'),
        );
      const unprotected = await solve(false),
        protectedResult = await solve(true);
      expect(Math.max(...unprotected.vec('v(drain)').map(Number))).toBeGreaterThan(10);
      expect(Math.max(...protectedResult.vec('v(drain)').map(Number))).toBeLessThan(6.5);
    },
  );
});
