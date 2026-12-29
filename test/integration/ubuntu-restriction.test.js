'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const contain = require('../../bin/practice/contain.js');

const flag = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';
const unavailable = process.platform !== 'linux' || !fs.existsSync(flag) ? `${flag} is unavailable`
  : fs.readFileSync(flag, 'utf8').trim() !== '1' ? `${flag} is not enabled (expected 1)` : '';

test('real Ubuntu AppArmor restriction explains how to enable bubblewrap alone', async (t) => {
  if (unavailable) {
    if (process.env.CI) assert.fail(unavailable);
    t.skip(unavailable);
    return;
  }
  // Both are sentinels: a refusal must come before either executable is used.
  const result = await contain.selfTest({ node: '/nonexistent', engine: '/nonexistent' });
  assert.equal(result.ok, false);
  assert.match(result.code, /^(bubblewrap_blocked|namespaces_blocked)$/);
  assert.equal(result.message, "Exercises can't run with this system's current protection. An administrator can add an AppArmor profile for bubblewrap alone: https://discourse.ubuntu.com/t/understanding-apparmor-user-namespace-restriction/58007 (section \"Define bwrap profile\").");
});
