// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PartInspectorDialog } from '../components/simulator/PartInspectorDialog';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { measurementTopology } from '../simulation/spice/measurementTopology';
import type { ComponentMetadata } from '../types/component-metadata';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
const metadata = (
  JSON.parse(readFileSync(resolve(process.cwd(), 'public/components-metadata.json'), 'utf8'))
    .components as ComponentMetadata[]
).find((m) => m.id === 'resistor')!;
afterEach(() => {
  useElectricalStore.getState().reset();
  document.body.innerHTML = '';
});

describe('inspector live measurements', () => {
  it('updates on published results and immediately blanks stale values on rewiring', () => {
    useSimulatorStore.setState({
      components: [{ id: 'r', metadataId: 'resistor', properties: { value: '1k' }, x: 0, y: 0 }],
      wires: [],
      boards: [],
      burntComponents: new Set(),
    } as never);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        createElement(PartInspectorDialog, {
          componentId: 'r',
          componentMetadata: metadata,
          componentProperties: { value: '1k' },
          position: { x: 0, y: 0 },
          pinInfo: [
            { name: '1', x: 0, y: 0 },
            { name: '2', x: 1, y: 1 },
          ],
          onClose: () => {},
          onDelete: () => {},
        }),
      ),
    );
    expect(document.body.textContent).toContain('Live measurements');
    expect(document.body.textContent).toContain('No solved capture');
    const topology = measurementTopology(useSimulatorStore.getState());
    act(() =>
      useElectricalStore.getState().setSolveResult({
        nodeVoltages: { a: 5 },
        branchCurrents: {},
        pinNetMap: new Map([
          ['r:1', 'a'],
          ['r:2', '0'],
        ]),
        analysisMode: 'op',
        converged: true,
        error: null,
        lastSolveMs: 0,
        submittedNetlist: '',
        measurementNetlist: 'R_r a 0 1000',
        measurementTopology: topology,
        floatingNets: new Set(),
        sourcedNets: new Set(['a', '0']),
      }),
    );
    expect(document.querySelector('.pid-live')?.textContent).toContain('5 V');
    expect(document.querySelector('.pid-live')?.textContent).toContain('5 mA');
    expect(document.body.textContent).toContain('SPICE ground (node 0)');
    act(() =>
      useSimulatorStore.setState({
        wires: [
          {
            id: 'w',
            start: { componentId: 'r', pinName: '1' },
            end: { componentId: 'x', pinName: '1' },
          },
        ],
      } as never),
    );
    expect(document.body.textContent).toContain('Canvas changed since this capture');
    expect(document.querySelector('.pid-live')?.textContent).not.toContain('5 V');
    act(() => root.unmount());
    host.remove();
  });
  it.each([
    ['ptc-ruef090', 'PTC trip and reset are not simulated'],
    ['fuse-5x20', 'fuse blowing is not simulated'],
  ])('shows the %s model limitation', (id, text) => {
    const componentMetadata = (
      JSON.parse(readFileSync(resolve(process.cwd(), 'public/components-metadata.json'), 'utf8'))
        .components as ComponentMetadata[]
    ).find((m) => m.id === id)!;
    useSimulatorStore.setState({
      components: [{ id: 'part', metadataId: id, properties: {}, x: 0, y: 0 }],
      wires: [],
      boards: [],
      burntComponents: new Set(),
    } as never);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        createElement(PartInspectorDialog, {
          componentId: 'part',
          componentMetadata,
          componentProperties: {},
          position: { x: 0, y: 0 },
          pinInfo: [
            { name: '1', x: 0, y: 0 },
            { name: '2', x: 1, y: 1 },
          ],
          onClose: () => {},
          onDelete: () => {},
        }),
      ),
    );
    expect(document.body.textContent).toContain(text);
    act(() => root.unmount());
    host.remove();
  });
});
