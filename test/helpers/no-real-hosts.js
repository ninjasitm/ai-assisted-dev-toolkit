'use strict';

// Every test that runs the toolkit CLI (spawned or in-process) requires this first. It puts failing claude,
// codex and opencode stubs ahead of everything on PATH, so no test reaches a real tool: the CLI inherits them.
// A test that needs a working host puts its own stub in front. Enforced by test/no-real-hosts.test.js.
// Windows isolates PATH instead: .cmd stubs cannot shadow a real executable.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { windowsPath } = require('./windows-path.js');
const toolStub = require('./tool-stub.js');

const HOSTS = ['claude', 'codex', 'opencode'];
const STUB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-no-real-hosts-'));
if (process.platform !== 'win32') {
  for (const host of HOSTS) {
    toolStub(STUB_DIR, host, `console.error(${JSON.stringify(`test stub: no real ${host} in tests`)}); process.exitCode = 97;`);
  }
}
process.on('exit', () => fs.rmSync(STUB_DIR, { recursive: true, force: true }));
process.env.PATH = process.platform === 'win32' ? windowsPath(STUB_DIR)
  : [STUB_DIR, process.env.PATH].filter(Boolean).join(path.delimiter);

module.exports = { HOSTS, STUB_DIR };
