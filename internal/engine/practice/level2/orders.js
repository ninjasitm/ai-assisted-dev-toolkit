'use strict';

function listOrders(orders) {
  return [...orders].sort((a, b) => b.createdAt - a.createdAt);
}

module.exports = { listOrders };
