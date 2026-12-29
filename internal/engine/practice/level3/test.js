'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { queueOrders } = require('./orders');

test('lists only the requested queue, newest entry first', () => {
  const a = { id: 'a', queue: 'packing', enteredAt: 100 };
  const b = { id: 'b', queue: 'packing', enteredAt: 200 };
  const c = { id: 'c', queue: 'shipping', enteredAt: 300 };
  assert.deepEqual(queueOrders([a, b, c], 'packing'), [b, a]);
});
