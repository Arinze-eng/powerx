// Dependency-free actual-function harness: node src/__tests__/assistant-board-controls-harness.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const source = fs.readFileSync(path.join(__dirname, '../components/assistant/assistantTools.ts'), 'utf8');
function part(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert(a >= 0 && b > a);
  return source.slice(a, b);
}
let now = 0, timerId = 0;
const timers = new Map();
const state = { boards: [{ id: 'pico', boardKind: 'pico', running: false }], activeBoardId: 'pico', components: [] };
let entries = {}, listeners = [], commands = {}, connected = false;
const progress = {
  getState: () => ({ entries }),
  subscribe: (fn) => { listeners.push(fn); return () => { listeners = listeners.filter((v) => v !== fn); }; },
};
function emit() { for (const fn of [...listeners]) fn({ entries }); }
function begin(id) { entries = { ...entries, [id]: { startedAt: now, outcome: null } }; emit(); }
function finish(id, outcome) { entries = { ...entries, [id]: { ...entries[id], outcome } }; emit(); }
function advance(ms) {
  now += ms;
  for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
}
const env = {
  console, useSimulatorStore: { getState: () => state }, useCompileProgressStore: progress,
  getBoardBridge: () => ({ connected }),
  isPiBoardKind: (kind) => kind === 'pi', compileErrorsSince: () => ['error'],
  hasEditorCommand: (id) => !!commands[id], runEditorCommand: (id) => commands[id]?.(),
  waitUntil: async (predicate) => predicate(), COMPILE_START_TIMEOUT_MS: 15000, COMPILE_TIMEOUT_MS: 180000,
  setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, at: now + ms }); return id; },
  clearTimeout: (id) => timers.delete(id),
};
const code = part('function fail(', 'function sleep(') + part('type CompileWait', 'async function stopSimulation()') + '\nthis.api = {compile, startSimulation};';
vm.runInNewContext(stripTypeScriptTypes(code, { mode: 'strip' }), env);
(async () => {
  const { compile, startSimulation } = env.api;
  let runs = 0;
  commands['sim.run'] = () => { runs++; Object.assign(state.boards[0], { running: true, engineMode: 'linux', piBooted: false }); };
  state.boards[0] = { id: 'pi', boardKind: 'pi', running: false }; state.activeBoardId = 'pi';
  let result = await startSimulation();
  assert.equal(result.data.running, true); assert.equal(result.data.pi_ready, false); assert.equal(result.data.code_execution_confirmed, false);
  result = await startSimulation(); assert.equal(result.data.already_running, true); assert.equal(runs, 1);
  state.boards[0].piBooted = true;
  result = await startSimulation(); assert.equal(result.data.pi_ready, false);
  connected = true; result = await startSimulation(); assert.equal(result.data.pi_ready, true); assert.equal(result.data.code_execution_confirmed, false);
  state.boards[0].engineMode = 'instant'; result = await startSimulation(); assert.equal(result.data.pi_ready, false);
  // A boot flag left behind by a previous session is not confirmation.
  state.boards[0].running = false; state.boards[0].piBooted = true;
  commands['sim.run'] = () => { runs++; Object.assign(state.boards[0], { running: true, engineMode: 'linux' }); };
  result = await startSimulation(); assert.equal(result.data.pi_ready, false);
  state.boards[0].piBooted = false; await startSimulation(); state.boards[0].piBooted = true;
  result = await startSimulation(); assert.equal(result.data.pi_ready, true);

  state.boards[0] = { id: 'pico', boardKind: 'pico', running: false }; state.activeBoardId = 'pico';
  let builds = 0; commands['sim.compile'] = () => { builds++; };
  state.components = [{ id: 'chip', metadataId: 'custom-chip' }];
  result = await compile(); assert.equal(result.ok, false); assert.equal(builds, 0);
  assert.equal((await startSimulation()).ok, false); assert.equal(runs, 2);
  state.components = [];
  const pending = compile(); assert.equal(builds, 1); assert.equal((await compile()).ok, false);
  advance(15000); result = await pending; assert.match(result.data.error, /may still be preparing/);
  assert.equal((await compile()).ok, false); assert.equal((await startSimulation()).ok, false); assert.equal(builds, 1); assert.equal(runs, 2);
  begin('pico'); finish('pico', 'success');
  commands['sim.compile'] = () => { builds++; begin('pico'); finish('pico', 'success'); };
  result = await compile(); assert.equal(result.data.success, true); assert.equal(builds, 2);
  commands['sim.compile'] = () => { builds++; begin('pico'); };
  const delayed = compile(); advance(180000);
  result = await delayed; assert.match(result.data.error, /may still be running/);
  assert.equal((await compile()).ok, false); assert.equal(builds, 3); finish('pico', 'error');
  console.log('assistant board controls actual-function harness: PASS');
})().catch((error) => { console.error(error); process.exitCode = 1; });
