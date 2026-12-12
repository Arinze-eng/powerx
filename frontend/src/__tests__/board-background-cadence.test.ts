import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { PinManager } from '../simulation/PinManager';
import { RP2040 } from 'rp2040js';
import { startBoardFrameScheduler } from '../simulation/boardFrameScheduler';

const RJMP_SELF_HEX = ':02000000FFCF30\n:00000001FF\n';
let doc: EventTarget & { visibilityState: DocumentVisibilityState };
let frames: Map<number, FrameRequestCallback>;
let nextId: number;
let now: number;

function visibility(state: DocumentVisibilityState) {
  doc.visibilityState = state;
  doc.dispatchEvent(new Event('visibilitychange'));
}
function frame() {
  expect(frames.size).toBe(1);
  const [id, callback] = [...frames.entries()][0];
  frames.delete(id);
  callback(now);
}
function tick(ms: number, wallMs = ms) {
  now += wallMs;
  vi.advanceTimersByTime(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
  vi.stubGlobal('document', doc);
  frames = new Map();
  nextId = 1;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextId++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('browser board background cadence', () => {
  it('moves AVR between RAF and one hidden timer, clamps a frozen gap, and cleans up', () => {
    const sim = new AVRSimulator(new PinManager());
    sim.loadHex(RJMP_SELF_HEX);
    sim.start();
    frame();
    const staleRaf = [...frames.values()][0];
    visibility('hidden');
    expect(frames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    staleRaf(now); // A callback already queued at the transition must be harmless.
    expect(vi.getTimerCount()).toBe(1);
    let cycles = sim.getCurrentCycles();
    tick(100);
    expect(sim.getCurrentCycles() - cycles).toBe(50 * 16_000);
    expect(vi.getTimerCount()).toBe(1);
    cycles = sim.getCurrentCycles();
    tick(100, 10_000); // Browser/OS suspended the tab; no multi-second catch-up.
    expect(sim.getCurrentCycles() - cycles).toBe(50 * 16_000);
    visibility('visible');
    expect(vi.getTimerCount()).toBe(0);
    expect(frames.size).toBe(1);
    now += 16;
    cycles = sim.getCurrentCycles();
    frame();
    expect(sim.getCurrentCycles() - cycles).toBe(16 * 16_000);
    sim.stop();
    expect(frames.size).toBe(0);
    visibility('hidden');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs RP2040 hidden ticks using elapsed time and resumes RAF without duplicates', () => {
    const sim = new RP2040Simulator(new PinManager());
    sim.loadBinary(btoa('\0'.repeat(1024)));
    // Exercise the real scheduler and budget selection without emulating 125 MHz here.
    const run = vi
      .spyOn(sim, 'runFrameForTime')
      .mockReturnValue({ cyclesAdvanced: 0, instructionsExecuted: 0 });
    sim.start();
    frame();
    visibility('hidden');
    tick(100);
    expect(run).toHaveBeenLastCalledWith(100);
    tick(100, 10_000);
    expect(run).toHaveBeenLastCalledWith(10_000); // runFrameForTime clamps this to 50ms.
    expect(vi.getTimerCount()).toBe(1);
    visibility('visible');
    expect(vi.getTimerCount()).toBe(0);
    now += 16;
    frame();
    expect(run).toHaveBeenLastCalledWith(16);
    sim.stop();
    expect(frames.size).toBe(0);
  });

  it('advances a real RP2040 core in the background and bounds freeze catch-up', () => {
    const sim = new RP2040Simulator(new PinManager());
    const rp = new RP2040();
    const ram = 0x20000000;
    rp.writeUint16(ram, 0xbf00); // nop
    rp.writeUint16(ram + 2, 0xe7fd); // branch back to nop
    rp.core.PC = ram;
    (sim as unknown as { rp2040: RP2040 }).rp2040 = rp;
    sim.start();
    frame();
    visibility('hidden');
    let cycles = sim.getCurrentCycles();
    tick(100);
    const advanced = sim.getCurrentCycles() - cycles;
    expect(advanced).toBeGreaterThan(6_100_000);
    expect(advanced).toBeLessThan(6_450_000);
    cycles = sim.getCurrentCycles();
    tick(100, 10_000);
    const afterFreeze = sim.getCurrentCycles() - cycles;
    expect(afterFreeze).toBeGreaterThan(6_100_000);
    expect(afterFreeze).toBeLessThan(6_450_000);
    sim.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts hidden, cancels on stop, and ignores stale callbacks after restart', () => {
    visibility('hidden');
    const sim = new AVRSimulator(new PinManager());
    sim.loadHex(RJMP_SELF_HEX);
    sim.start();
    expect(frames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    sim.stop();
    expect(vi.getTimerCount()).toBe(0);
    visibility('visible');
    sim.start();
    const stale = [...frames.values()][0];
    sim.stop();
    sim.start();
    const cycles = sim.getCurrentCycles();
    stale(now);
    expect(sim.getCurrentCycles()).toBe(cycles);
    expect(frames.size).toBe(1);
    sim.stop();
  });

  it('waits after each hidden callback and ignores a stale timer on return to visible', () => {
    visibility('hidden');
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const callback = vi.fn();
    const stop = startBoardFrameScheduler(callback);
    const stale = timer.mock.calls[0][0] as () => void;
    tick(99);
    expect(callback).not.toHaveBeenCalled();
    tick(1);
    expect(callback).toHaveBeenCalledTimes(1);
    tick(99);
    expect(callback).toHaveBeenCalledTimes(1);
    visibility('visible');
    stale();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(frames.size).toBe(1);
    stop();
  });

  it('does not rearm if stopped from inside a callback', () => {
    visibility('hidden');
    const callback = vi.fn(() => stop());
    const stop = startBoardFrameScheduler(callback);
    tick(100);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up when a frame declines to reschedule, including a visibility change inside it', () => {
    const remove = vi.spyOn(doc, 'removeEventListener');
    const callback = vi.fn(() => {
      visibility('hidden'); // Schedules a replacement before this callback returns.
      return false as const;
    });
    startBoardFrameScheduler(callback);
    frame();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(frames.size).toBe(0);
    expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    visibility('visible');
    expect(frames.size).toBe(0);
  });

  it('cleans up on a thrown frame and does not restart on visibility change', () => {
    const remove = vi.spyOn(doc, 'removeEventListener');
    const onError = vi.fn();
    visibility('hidden');
    startBoardFrameScheduler(() => {
      visibility('visible'); // A replacement RAF exists when the frame throws.
      throw new Error('frame failed');
    }, onError);
    expect(() => tick(100)).toThrow('frame failed');
    expect(onError).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
    expect(frames.size).toBe(0);
    visibility('hidden');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops a simulator if an unexpected frame error escapes', () => {
    const sim = new AVRSimulator(new PinManager());
    sim.loadHex(RJMP_SELF_HEX);
    sim.start();
    // Timestamp arithmetic precedes the simulator's own try/catch.
    const [id, callback] = [...frames.entries()][0];
    frames.delete(id);
    expect(() => callback(Symbol('bad timestamp') as unknown as number)).toThrow();
    expect(sim.isRunning()).toBe(false);
    expect(frames.size).toBe(0);
    visibility('hidden');
    expect(vi.getTimerCount()).toBe(0);
  });
});
