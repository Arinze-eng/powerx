// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeAssistantTool } from '../components/assistant/assistantTools';
import { setDesignLocked, resetDesignLoop } from '../components/assistant/designLoop';
import { useElectricalStore } from '../store/useElectricalStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { readLiveMeasurements } from '../simulation/spice/liveMeasurements';

vi.mock('../simulation/spice/liveMeasurements', () => ({ readLiveMeasurements: vi.fn() }));
const reader = vi.mocked(readLiveMeasurements);
const initialSim = useSimulatorStore.getState();
const initialElectrical = useElectricalStore.getState();
const call = (args: unknown) =>
  executeAssistantTool('read_live_measurements', JSON.stringify(args));

beforeEach(() => {
  reader.mockReset();
  useSimulatorStore.setState({
    components: [
      { id: 'actual-1', metadataId: 'resistor', x: 0, y: 0, properties: {} },
      { id: 'actual-2', metadataId: 'resistor', x: 20, y: 0, properties: {} },
    ],
    boards: [],
  });
  useElectricalStore.getState().reset();
});
afterEach(() => {
  resetDesignLoop();
  useSimulatorStore.setState(initialSim, true);
  useElectricalStore.setState(initialElectrical, true);
});

describe('read_live_measurements', () => {
  it('passes the actual component id and the current snapshot through without changing either store', async () => {
    useElectricalStore.setState({ analysisMode: 'tran', paused: true });
    const simulatedMeasurement = { custom: { label: 'RMS', value: 2.25 }, missing: null };
    reader.mockReturnValue(simulatedMeasurement as never);
    setDesignLocked(true);
    const beforeSim = useSimulatorStore.getState();
    const beforeElectrical = useElectricalStore.getState();
    const result = await call({ component_id: 'actual-2' });
    expect(reader).toHaveBeenCalledOnce();
    expect(reader).toHaveBeenCalledWith('actual-2', beforeElectrical, expect.objectContaining({
      metadataId: 'resistor',
      topology: expect.any(String),
    }));
    expect(result).toMatchObject({
      ok: true,
      data: { component_id: 'actual-2', analysis_mode: 'tran', measurement: simulatedMeasurement },
    });
    expect(result.data.paused).toBe(true);
    expect(result.data.units).toEqual({ voltage: 'V', current: 'A', power: 'W' });
    expect(result.data.convention).toMatch(/negative when delivered/i);
    expect(result.data.note).toMatch(/paused/i);
    expect(useSimulatorStore.getState()).toBe(beforeSim);
    expect(useElectricalStore.getState()).toBe(beforeElectrical);
    expect(JSON.parse(JSON.stringify(result)).data.measurement).toEqual(simulatedMeasurement);
  });

  it('rejects missing, malformed, catalogue and unknown IDs without consulting the reader', async () => {
    for (const component_id of ['', '  ', 1, null, 'resistor', 'absent']) {
      const result = await call({ component_id });
      expect(result.ok).toBe(false);
    }
    expect((await call({})).ok).toBe(false);
    expect(reader).not.toHaveBeenCalled();
  });

  it('preserves unsolved and unavailable results without fabricating numbers', async () => {
    const unavailable = { availability: 'unavailable', reason: 'unsolved' };
    reader.mockReturnValue(unavailable as never);
    const result = await call({ component_id: 'actual-1' });
    expect(result).toMatchObject({ ok: true, data: { measurement: unavailable } });
    expect(reader).toHaveBeenCalledOnce();
  });

  it('returns a safe failure if the utility cannot read the snapshot', async () => {
    reader.mockImplementation(() => {
      throw new Error('No solved snapshot');
    });
    expect(await call({ component_id: 'actual-1' })).toEqual({
      ok: false,
      data: { error: 'No solved snapshot' },
    });
  });
});
