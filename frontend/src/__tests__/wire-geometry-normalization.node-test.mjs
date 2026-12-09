// Run without frontend dependencies: node --test src/__tests__/wire-geometry-normalization.node-test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { isOnlyAutoWireGeometryChange, observeWireGeometryNormalization, beginWireGeometryNormalization, canRebaseGeometry } from '../lib/wireGeometryNormalization.ts';

const wire = () => ({ id: 'w', start: { componentId: 'a', pinName: 'p', x: 1, y: 2 }, end: { componentId: 'b', pinName: 'p', x: 3, y: 4 }, waypoints: [], color: 'red', autoRouted: true });
const snapshot = (wires, extra = {}) => JSON.stringify({ code: 'source', wires_json: JSON.stringify(wires), components_json: '[]', active_board_id: 'b', ...extra });

test('only system-owned wire geometry can differ across complete snapshots', () => {
  const w = wire();
  const before = snapshot([w]);
  const normalized = { ...w, start: { ...w.start, x: 12 }, end: { ...w.end, y: 50 }, waypoints: [{ x: 12, y: 50 }] };
  assert.equal(isOnlyAutoWireGeometryChange(before, snapshot([normalized])), true);
  assert.equal(isOnlyAutoWireGeometryChange(before, snapshot([normalized], { code: 'user change' })), false);
  assert.equal(isOnlyAutoWireGeometryChange(before, snapshot([normalized], { active_board_id: 'another' })), false);
  assert.equal(isOnlyAutoWireGeometryChange(before, snapshot([{ ...normalized, color: 'blue' }])), false);
  assert.equal(isOnlyAutoWireGeometryChange(before, snapshot([{ ...normalized, end: { ...normalized.end, pinName: 'other' } }])), false);
  assert.equal(isOnlyAutoWireGeometryChange(before, snapshot([{ ...normalized, autoRouted: false }])), false);
  const manual = { ...w, autoRouted: false, waypoints: [{ x: 9, y: 9 }] };
  assert.equal(isOnlyAutoWireGeometryChange(snapshot([manual]), snapshot([{ ...manual, start: { ...manual.start, x: 10 } }])), true);
  assert.equal(isOnlyAutoWireGeometryChange(snapshot([manual]), snapshot([{ ...manual, waypoints: [{ x: 12, y: 50 }] }])), false);
  assert.equal(isOnlyAutoWireGeometryChange(before, snapshot([normalized, w])), false);
  assert.equal(isOnlyAutoWireGeometryChange(before, '{bad json'), false);
});

test('observers receive a single explicit transaction and can unsubscribe', () => {
  const seen = [];
  const stop = observeWireGeometryNormalization(() => { seen.push('before'); return (written) => seen.push(written); });
  const finish = beginWireGeometryNormalization();
  assert.deepEqual(seen, ['before']);
  finish('[{"id":"w"}]');
  assert.deepEqual(seen, ['before', '[{"id":"w"}]']);
  stop();
  beginWireGeometryNormalization()?.('ignored');
  assert.equal(seen.length, 2);
});


test('rebase decision advances only verified, uninterrupted checkpoint geometry', () => {
  const w = wire();
  const normalized = { ...w, start: { ...w.start, x: 12 }, waypoints: [{ x: 12, y: 4 }] };
  const draft = {};
  const loaded = { draft, version: 5, exampleId: null };
  const base = snapshot([w]);
  const next = snapshot([normalized]);
  const context = { draft, loaded, owner: 'user', token: 'user', version: 5, liveVersion: 5,
    projectId: 'p', originProjectId: 'p', exampleId: null, recovering: false, running: false,
    expected: base, fingerprint: base };
  const after = { ...context, fingerprint: next };
  const computed = JSON.stringify([normalized]);
  assert.equal(canRebaseGeometry(context, after, computed, computed), true);
  // A second normalization can advance from the first exact rebase.
  const second = { ...normalized, end: { ...normalized.end, x: 40 } };
  const secondStart = { ...after, expected: next };
  const secondEnd = { ...secondStart, fingerprint: snapshot([second]) };
  assert.equal(canRebaseGeometry(secondStart, secondEnd, JSON.stringify([second]), JSON.stringify([second])), true);

  const assertBlocked = (beforePatch = {}, afterPatch = {}, actual = computed, written = computed) =>
    assert.equal(canRebaseGeometry({ ...context, ...beforePatch }, { ...after, ...afterPatch }, actual, written), false);
  assertBlocked({ fingerprint: snapshot([w], { code: 'user edit' }) });
  assertBlocked({ fingerprint: snapshot([{ ...w, waypoints: [{ x: 99, y: 99 }] }]) });
  assertBlocked({ version: 6 }, { version: 6 }); // workspace replacement
  assertBlocked({}, { version: 6 });
  assertBlocked({ projectId: 'other' });
  assertBlocked({ exampleId: 'different' });
  assertBlocked({ running: true }, { running: true });
  assertBlocked({}, { running: true });
  assertBlocked({ token: 'other' });
  assertBlocked({}, { owner: 'other', token: 'other' });
  assertBlocked({ recovering: true });
  assertBlocked({}, { expected: 'changed concurrently' });
  assertBlocked({}, {}, JSON.stringify([{ ...normalized, waypoints: [{ x: 99, y: 99 }] }]));
  const manual = { ...w, autoRouted: false };
  const manualNext = { ...normalized, autoRouted: false };
  assertBlocked({ fingerprint: snapshot([manual]), expected: snapshot([manual]) },
    { fingerprint: snapshot([manualNext]), expected: snapshot([manual]) }, JSON.stringify([manualNext]), JSON.stringify([manualNext]));
});
