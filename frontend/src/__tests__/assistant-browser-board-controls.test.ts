// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeAssistantTool } from '../components/assistant/assistantTools';
import { buildProjectContext } from '../components/assistant/assistantContext';
import { registerEditorCommand } from '../lib/editorCommands';
import { useCompileProgressStore } from '../store/useCompileProgressStore';
import { useCompileLogsStore } from '../store/useCompileLogsStore';
import { useEditorStore } from '../store/useEditorStore';
import { getBoardBridge, useSimulatorStore } from '../store/useSimulatorStore';

const initialSim = useSimulatorStore.getState();
const initialEditor = useEditorStore.getState();
const unregister: Array<() => void> = [];
const call = (name: string, args: object = {}) => executeAssistantTool(name, JSON.stringify(args));

beforeEach(() => {
  useCompileProgressStore.getState().reset();
  useCompileLogsStore.getState().clear();
});
afterEach(() => {
  unregister.splice(0).forEach((fn) => fn());
  useCompileProgressStore.getState().reset();
  useSimulatorStore.setState(initialSim, true);
  useEditorStore.setState(initialEditor, true);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('browser assistant board controls', () => {
  it('adds and activates a Pico, and edits the new board file group', async () => {
    const result = await call('add_board', { type: 'raspberry-pi-pico', x: 20, y: 40 });
    expect(result.ok).toBe(true);
    const id = result.data.id as string;
    const board = useSimulatorStore.getState().boards.find((b) => b.id === id)!;
    expect(useSimulatorStore.getState().activeBoardId).toBe(id);
    expect(useEditorStore.getState().activeGroupId).toBe(board.activeFileGroupId);
    await call('write_file', { path: 'assistant-test.ino', content: '// pico source' });
    expect(useEditorStore.getState().getGroupFiles(board.activeFileGroupId))
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: 'assistant-test.ino', content: '// pico source' })]));
  });

  it('stores real Pico pin names when routing aliases', async () => {
    const a = await call('add_board', { type: 'raspberry-pi-pico', x: 0, y: 0 });
    const b = await call('add_board', { type: 'pi-pico-w', x: 200, y: 0 });
    for (const id of [a.data.id, b.data.id] as string[]) {
      const element = document.createElement('div');
      element.id = id;
      Object.assign(element, { pinInfo: [{ name: 'GP13', x: 10, y: 20 }, { name: 'GND.1', x: 20, y: 30 }] });
      document.body.appendChild(element);
    }
    const wire = await call('add_wire', { from_component_id: a.data.id, from_pin: 'GP13', to_component_id: b.data.id, to_pin: 'GND' });
    expect(wire.ok).toBe(true);
    const saved = useSimulatorStore.getState().wires.find((w) => w.id === wire.data.id)!;
    expect(saved.start.pinName).toBe('GP13');
    expect(saved.end.pinName).toBe('GND.1');
    const audit = await call('audit_wiring');
    expect(audit.data.invalid_endpoints).toEqual([]);
  });

  it('reports a Pi needs no board compilation and does not pretend it was compiled', async () => {
    const added = await call('add_board', { type: 'raspberry-pi-3', x: 0, y: 0 });
    const result = await call('compile');
    expect(result).toMatchObject({ ok: true, data: { board_id: added.data.id, compiled: false } });
  });

  it('waits for the active Pico, not an unrelated board compile or a lingering result', async () => {
    const a = await call('add_board', { type: 'raspberry-pi-pico', x: 0, y: 0 });
    const b = await call('add_board', { type: 'pi-pico-w', x: 100, y: 0 });
    await call('set_active_board', { board_id: a.data.id });
    const aid = a.data.id as string, bid = b.data.id as string;
    useCompileProgressStore.getState().begin(aid, 'old');
    useCompileProgressStore.getState().finish(aid, 'success');
    unregister.push(registerEditorCommand('sim.compile', () => {
      useCompileProgressStore.getState().begin(bid, 'other');
      useCompileProgressStore.getState().finish(bid, 'success');
      useCompileProgressStore.getState().begin(aid, 'active');
      useCompileLogsStore.getState().appendLogs([
        { type: 'error', timestamp: new Date(), message: 'wrong board', target: { id: bid, label: 'other', kind: 'board' } },
        { type: 'error', timestamp: new Date(), message: 'pico error', target: { id: aid, label: 'active', kind: 'board' } },
      ]);
      useCompileProgressStore.getState().finish(aid, 'error');
    }));
    expect(await call('compile')).toMatchObject({ ok: true, data: { board_id: aid, success: false, errors: ['pico error'] } });
    expect(buildProjectContext().project.lastCompile).toEqual({ success: false, errors: ['pico error'] });
    await call('set_active_board', { board_id: bid });
    expect(buildProjectContext().project.lastCompile).toBeNull();
  });

  it('does not report another running board as the requested run or as stopped', async () => {
    const a = await call('add_board', { type: 'raspberry-pi-pico', x: 0, y: 0 });
    const b = await call('add_board', { type: 'pi-pico-w', x: 100, y: 0 });
    await call('set_active_board', { board_id: a.data.id });
    unregister.push(registerEditorCommand('sim.run', () => {
      useSimulatorStore.setState((s) => ({
        boards: s.boards.map((board) => board.id === b.data.id ? { ...board, running: true } : board),
      }));
    }));
    unregister.push(registerEditorCommand('sim.stop', () => {}));
    vi.useFakeTimers();
    const starting = call('start_simulation');
    await vi.advanceTimersByTimeAsync(4100);
    expect(await starting).toMatchObject({ data: { board_id: a.data.id, running: false } });
    const stopping = call('stop_simulation');
    await vi.advanceTimersByTimeAsync(3100);
    expect(await stopping).toMatchObject({ data: { running: true } });
  });

  it('distinguishes a Linux Pi start request from guest readiness and script execution', async () => {
    const added = await call('add_board', { type: 'raspberry-pi-3', x: 0, y: 0 });
    const setPi = (fields: object) => useSimulatorStore.setState((s) => ({
      boards: s.boards.map((b) => b.id === added.data.id ? { ...b, ...fields } : b),
    }));
    const run = vi.fn(() => setPi({ running: true, engineMode: 'linux', piBooted: false }));
    unregister.push(registerEditorCommand('sim.run', run));
    expect(await call('start_simulation')).toMatchObject({ ok: true, data: {
      board_id: added.data.id, running: true, start_requested: true, pi_ready: false, code_execution_confirmed: false,
    } });
    expect(await call('start_simulation')).toMatchObject({ data: { already_running: true, pi_ready: false } });
    expect(run).toHaveBeenCalledTimes(1);
    setPi({ piBooted: true });
    expect(await call('start_simulation')).toMatchObject({ data: { pi_ready: false, bridge_connected: false } });
    const connected = vi.spyOn(getBoardBridge(added.data.id as string)!, 'connected', 'get').mockReturnValue(true);
    expect(await call('start_simulation')).toMatchObject({ data: { already_running: true, pi_ready: true, code_execution_confirmed: false } });
    connected.mockRestore();
    setPi({ engineMode: 'instant' });
    expect(await call('start_simulation')).toMatchObject({ data: { pi_ready: false, code_execution_confirmed: false, engine_mode: 'instant' } });
  });

  it('refuses untrackable custom-chip preparation without launching a build', async () => {
    await call('add_board', { type: 'raspberry-pi-pico', x: 0, y: 0 });
    useSimulatorStore.setState((s) => ({ components: [...s.components, { id: 'chip', metadataId: 'custom-chip' } as never] }));
    const run = vi.fn();
    unregister.push(registerEditorCommand('sim.compile', run));
    const result = await call('compile');
    expect(result.ok).toBe(false);
    expect(result.data.error).toContain('cannot be tracked');
    expect(run).not.toHaveBeenCalled();
    const start = vi.fn();
    unregister.push(registerEditorCommand('sim.run', start));
    expect((await call('start_simulation')).ok).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it('does not claim a slow compile failed to start or issue duplicate builds after timeout', async () => {
    const added = await call('add_board', { type: 'raspberry-pi-pico', x: 0, y: 0 });
    const id = added.data.id as string;
    const run = vi.fn();
    const runSimulation = vi.fn();
    unregister.push(registerEditorCommand('sim.compile', run));
    unregister.push(registerEditorCommand('sim.run', runSimulation));
    vi.useFakeTimers();
    const first = call('compile');
    expect((await call('compile')).ok).toBe(false);
    await vi.advanceTimersByTimeAsync(15001);
    const result = await first;
    expect(result.ok).toBe(false);
    expect(result.data.error).toContain('may still be preparing');
    expect((await call('compile')).ok).toBe(false);
    expect((await call('start_simulation')).ok).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(runSimulation).not.toHaveBeenCalled();
    // A late, observable completion releases the pending-request guard.
    useCompileProgressStore.getState().begin(id, 'late');
    useCompileProgressStore.getState().finish(id, 'success');
    unregister.push(registerEditorCommand('sim.compile', () => {
      useCompileProgressStore.getState().begin(id, 'next');
      useCompileProgressStore.getState().finish(id, 'success');
    }));
    expect(await call('compile')).toMatchObject({ ok: true, data: { success: true } });
  });

  it('reads and writes the active board serial stream', async () => {
    const a = await call('add_board', { type: 'raspberry-pi-pico', x: 0, y: 0 });
    const write = vi.fn();
    useSimulatorStore.setState({ running: true, serialOutput: 'active serial', serialWrite: write });
    expect(await call('read_serial')).toMatchObject({ data: { serial: 'active serial' } });
    expect(await call('read_serial', { max_chars: 0.5 })).toMatchObject({ data: { serial: 'l', truncated: true } });
    expect(await call('write_serial', { text: 'hello' })).toMatchObject({ ok: true });
    expect(write).toHaveBeenCalledWith('hello\n');
    expect(useSimulatorStore.getState().activeBoardId).toBe(a.data.id);
  });
});
