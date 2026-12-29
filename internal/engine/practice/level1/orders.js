'use strict';
// An order: { id, status: 'open' | 'packed' | 'sent', createdAt: milliseconds }.

/** How many open orders were created since the cutoff. */
function openCount(orders, cutoff) {
  return orders.filter((order) => order.status === 'open' && order.createdAt > cutoff).length;
}

/** How many packed orders were created since the cutoff. */
function packedCount(orders, cutoff) {
  return orders.filter((order) => order.status === 'packed' && order.createdAt > cutoff).length;
}

/** How many sent orders were created since the cutoff. */
function sentCount(orders, cutoff) {
  return orders.filter((order) => order.status === 'sent' && order.createdAt > cutoff).length;
}

module.exports = { openCount, packedCount, sentCount };
