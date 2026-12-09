import test from 'node:test';
import assert from 'node:assert/strict';
import { orderDraftWrite, waitForDraftWrites } from '../lib/orderedDraftWrites.ts';

test('delayed old writes cannot overwrite newer geometry or resurrect a cleared draft', async () => {
  const order = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = orderDraftWrite('owner', async () => { await gate; order.push('old'); });
  const second = orderDraftWrite('owner', async () => { order.push('normalized'); });
  const last = orderDraftWrite('owner', async () => { order.push('clear'); });
  await Promise.resolve();
  assert.deepEqual(order, []);
  release();
  await Promise.all([first, second, last, waitForDraftWrites('owner')]);
  assert.deepEqual(order, ['old', 'normalized', 'clear']);
});

test('a failed write does not stop the next update and owners are separate', async () => {
  const order = [];
  const failing = orderDraftWrite('a', async () => { throw new Error('storage unavailable'); });
  const following = orderDraftWrite('a', async () => { order.push('a-new'); });
  const other = orderDraftWrite('b', async () => { order.push('b'); });
  await assert.rejects(failing, /storage unavailable/);
  await Promise.all([following, other]);
  assert.equal(order.includes('a-new'), true);
  assert.equal(order.includes('b'), true);
});
