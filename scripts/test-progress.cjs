'use strict';

// Records each running test so a timeout can name it. Node's reporter events are not enough: they
// cross processes asynchronously, so a test that blocks or is killed may never be reported. Only a
// synchronous write inside the test file's own process is on disk before the test body runs.
if (process.env.NODE_TEST_CONTEXT && process.env.NITM_TEST_PROGRESS) {
  const fs = require('node:fs');
  const { createHook } = require('node:async_hooks');
  const tests = new Map();
  createHook({
    init(id, type, trigger, resource) {
      // Relies on node:test internals: each test is an AsyncResource of type 'Test'. Its name is
      // not assigned yet at init, so keep the resource and read the name in before().
      if (type === 'Test') tests.set(id, resource);
    },
    before(id) {
      const name = tests.get(id)?.name;
      if (typeof name === 'string') try {
        fs.appendFileSync(process.env.NITM_TEST_PROGRESS, `${JSON.stringify(name)}\n`);
      } catch (_) {}
    },
    destroy(id) { tests.delete(id); },
  }).enable();
}
