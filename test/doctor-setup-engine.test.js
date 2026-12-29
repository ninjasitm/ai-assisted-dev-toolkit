'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cli = require('../bin/cli.js');
const engine = require('../bin/engine.js');

test('doctor sends the same facts to setup check, and incompatible engines stay unchecked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-engine-'));
  const saved = { resolveEngine: engine.resolveEngine, runEngine: engine.runEngine };
  const oldLog = console.log;
  const output = [];
  console.log = (...args) => output.push(args.join(' '));
  const exitCode = process.exitCode;
  try {
    const verified = { status: 'verified', target: 'linux-amd64' };
    engine.resolveEngine = () => verified;
    let received;
    engine.runEngine = (_engine, args, options) => {
      if (args[0] === 'roadmap') return { status: 0, stdout: '{}' };
      assert.ok(args.includes('--transient'), 'explicit --env must not replace the saved result');
      received = JSON.parse(options.input);
      return { status: 0, stdout: JSON.stringify({ schemaVersion: 1, setup: {
        status: 'gaps', gaps: [{ title: 'Example gap', detail: 'Review it' }], unchecked: [],
      } }) };
    };
    const result = cli.cmdDoctor(root, { env: 'codex' });
    assert.deepEqual(received, require('../bin/doctor-facts.js').setupFacts(root, { env: 'codex' }));
    assert.equal(result.engine.setup.setup.status, 'gaps');
    assert.match(output.join('\n'), /Setup checks: gaps/);
    assert.match(output.join('\n'), /Example gap: Review it/);
    engine.runEngine = (_engine, args) => args[0] === 'roadmap'
      ? { status: 0, stdout: '{}' } : { status: 1, stdout: 'not a setup report' };
    output.length = 0;
    assert.equal(cli.cmdDoctor(root, {}).engine.setup, null);
    assert.match(output.join('\n'), /Setup checks: unchecked/);
    engine.runEngine = () => { throw new Error('engine cannot start'); };
    output.length = 0;
    assert.equal(cli.cmdDoctor(root, {}).engine.setup, null);
    assert.match(output.join('\n'), /Setup checks: unchecked/);
    engine.resolveEngine = () => ({ status: 'unavailable', reason: 'not packaged' });
    output.length = 0;
    cli.cmdDoctor(root, {});
    assert.match(output.join('\n'), /Setup checks: unchecked/);
    engine.resolveEngine = () => { throw new Error('integrity mismatch'); };
    output.length = 0;
    cli.cmdDoctor(root, {});
    assert.match(output.join('\n'), /Setup checks: unchecked/);
    assert.equal(process.exitCode, exitCode);
  } finally {
    Object.assign(engine, saved);
    console.log = oldLog;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
