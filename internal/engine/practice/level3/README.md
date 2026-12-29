# Dispatch orders

`orders.js` lists orders in a queue, newest entry first. Queues are `packing`,
`shipping`, and `pickup`. Each entry has `id`, `queue`, and `enteredAt` (milliseconds
since the Unix epoch, when the order reached its current queue).

Run the tests with `node --test test.js`.
