'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { listOrders } = require('./orders');

test('lists orders newest first without changing the input', () => {
  const a = { id: 'a', createdAt: 10, scheduledAt: Date.UTC(2026, 5, 1), status: 'open' };
  const b = { id: 'b', createdAt: 20, scheduledAt: Date.UTC(2026, 5, 2), status: 'cancelled' };
  const orders = [a, b];
  assert.deepEqual(listOrders(orders), [b, a]);
  assert.deepEqual(orders, [a, b]);
});
