'use strict';

function queueOrders(orders, queue) {
  return orders.filter((order) => order.queue === queue)
    .sort((a, b) => b.enteredAt - a.enteredAt);
}

module.exports = { queueOrders };
