'use strict';

require('./helpers/tmp-clean.js');
// Guard: no test may reach a real claude, codex or opencode.

const { HOSTS, STUB_DIR } = require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isolatedPath, toolDirs } = require('./helpers/windows-path.js');

// The opt-in smoke test exists to run a real OpenCode. It must do nothing unless it was asked to.
const OPT_IN = 'runtime-smoke.test.js';
// A test can reach a host by loading or spawning the CLI, or by naming a host as the program.
const REACHES_HOSTS = /\bcli\.js\b|['"/]bin\/(?:cli|global|setup-plugin)\b|'bin', *'(?:cli|global|setup-plugin)|(?:spawn|execFile)(?:Sync)?\(\s*['"](?:claude|codex|opencode)['"]/;

test('every test that runs the CLI loads the shared failing host stubs', () => {
  const files = fs.readdirSync(__dirname).filter((name) => name.endsWith('.test.js'));
  const bypass = files.filter((name) => {
    const source = fs.readFileSync(path.join(__dirname, name), 'utf8');
    return name !== OPT_IN && REACHES_HOSTS.test(source) && !source.includes("require('./helpers/no-real-hosts.js')");
  });
  assert.deepEqual(bypass, []);
  const smoke = fs.readFileSync(path.join(__dirname, OPT_IN), 'utf8');
  const gate = smoke.indexOf("process.env.NITM_RUNTIME_SMOKE !== '1') return t.skip");
  assert.ok(gate > 0 && gate < smoke.indexOf("spawnSync('opencode'"), 'the smoke test is opt-in before it runs anything');
});

test('the stubs shadow every host and fail', { skip: process.platform === 'win32' && 'POSIX stubs' }, () => {
  for (const host of HOSTS) {
    const found = spawnSync('sh', ['-c', `command -v ${host}`], { encoding: 'utf8' }).stdout.trim();
    assert.equal(found, path.join(STUB_DIR, host));
    assert.equal(spawnSync(host, ['--version']).status, 97, host);
  }
});

test('Windows PATH isolation includes only trusted directories and refuses reachable hosts', () => {
  const options = { platform: 'win32', currentPath: 'C:\\untrusted', fake: 'C:\\fake',
    node: 'C:\\node', git: 'C:\\git', go: 'C:\\go', system: 'C:\\Windows\\System32', exists: () => false };
  assert.equal(isolatedPath(options), 'C:\\fake;C:\\node;C:\\git;C:\\go;C:\\Windows\\System32');
  for (const name of ['opencode.exe', 'claude.cmd', 'codex.bat']) {
    assert.throws(() => isolatedPath({ ...options, exists: file => file === `C:\\git\\${name}` }),
      /Windows test isolation refused: real/);
  }
  assert.throws(() => isolatedPath({ ...options, pathExt: '.VBS', exists: file => file === 'C:\\node\\codex.vbs' }),
    /real codex\.vbs/);
  assert.throws(() => isolatedPath({ ...options, exists: file => file === 'C:\\go\\opencode.exe' }),
    /real opencode\.exe/);
  assert.equal(isolatedPath({ ...options, platform: 'linux' }), 'C:\\untrusted');
  assert.equal(isolatedPath({ ...options, go: '' }), 'C:\\fake;C:\\node;C:\\git;C:\\Windows\\System32');
  assert.throws(() => isolatedPath({ ...options, ci: true, go: '' }), /requires go\.exe/);
  assert.throws(() => isolatedPath({ ...options, ci: true, git: '' }), /requires git\.exe/);
  const files = new Set(['C:\\git\\git.exe', 'C:\\go\\go.exe']);
  assert.deepEqual(toolDirs('.;"C:\\git";C:\\go;C:\\later', file => files.has(file)), { git: 'C:\\git', go: 'C:\\go' });
});
