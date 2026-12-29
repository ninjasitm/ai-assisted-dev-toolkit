'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openCount, packedCount, sentCount } = require('./orders');

const orders = ['open', 'packed', 'sent'].flatMap((status) => [
  { id: `${status}-old`, status, createdAt: 500 },
  { id: `${status}-new`, status, createdAt: 1500 },
]);

test('counts newer orders by status', () => {
  assert.strictEqual(openCount(orders, 1000), 1);
  assert.strictEqual(packedCount(orders, 1000), 1);
  assert.strictEqual(sentCount(orders, 1000), 1);
});
