'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('Windows chooses trusted PATH executables and invokes only CMD shims through the shell', (t) => {
  const { hostCommand, findOnPath } = require('../bin/host-command.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-win-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project'), tools = path.join(root, 'Program Files');
  for (const dir of [cwd, tools]) fs.mkdirSync(dir);
  for (const name of ['npm.cmd', 'opencode.cmd', 'npx.cmd']) fs.writeFileSync(path.join(cwd, name), 'reject', { mode: 0o755 });
  for (const name of ['npm.cmd', 'opencode.exe', 'npx.cmd', 'claude.cmd']) fs.writeFileSync(path.join(tools, name), 'trusted', { mode: 0o755 });
  const env = { Path: `${cwd};.;${tools}` };
  const opts = { cwd, env };
  const npm = hostCommand('npm', ['view', 'nitm-ai-assisted-dev-toolkit@7.0.0-rc.1', 'version'], opts, 'win32');
  assert.equal(npm[0], `"${path.join(tools, 'npm.cmd')}"`);
  assert.equal(npm[2].shell, true);
  assert.equal(npm[2].env.NoDefaultCurrentDirectoryInExePath, '1');
  assert.equal(npm[2].env.Path, tools);
  const opencode = hostCommand('opencode', ['--version'], opts, 'win32');
  assert.equal(opencode[0], path.join(tools, 'opencode.exe'));
  assert.equal(opencode[2].shell, undefined);
  assert.equal(findOnPath('claude', cwd, env, 'win32'), path.join(tools, 'claude.cmd'));
  assert.equal(hostCommand(path.join(tools, 'claude.cmd'), ['--version'], { cwd: root, env }, 'win32', cwd)[0],
    `"${path.join(tools, 'claude.cmd')}"`);
  assert.throws(() => hostCommand('npx', ['install', 'untrusted&argument'], opts, 'win32'), /unsafe/i);
  const upgrade = hostCommand('npx', ['--only', 'claude,opencode', '--skip-path', 'folder with spaces/file.md'], opts, 'win32');
  assert.deepEqual(upgrade[1], ['--only', 'claude,opencode', '--skip-path', '"folder with spaces/file.md"']);
  const shortPath = 'C:\\Users\\RUNNER~1\\out';
  assert.deepEqual(hostCommand('npm', ['pack', '--pack-destination', shortPath], opts, 'win32')[1],
    ['pack', '--pack-destination', shortPath]);
  assert.deepEqual(hostCommand('npx', ['--only', ''], opts, 'win32')[1], ['--only', '""']);
  assert.deepEqual(hostCommand('npx', ['--version'], opts, 'linux'), ['npx', ['--version'], opts]);
  assert.throws(() => hostCommand('npm', ['--version'], { cwd, env: { PATH: cwd } }, 'win32'), /outside the project/);
});

test('Windows pinned upgrade uses the trusted npx shim with reviewed arguments', t => {
  const cli = require('../bin/cli.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-win-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project'), tools = path.join(root, 'Program Files');
  fs.mkdirSync(cwd); fs.mkdirSync(tools);
  fs.writeFileSync(path.join(tools, 'npx.cmd'), '', { mode: 0o755 });
  let call;
  const deps = {
    platform: 'win32', env: { PATH: tools }, npmView: () => '7.0.0',
    spawn: (...args) => { call = args; return { status: 0 }; },
  };
  const result = cli.cmdUpgrade(cwd, { _: ['upgrade', '7.0.0'], dryRun: true, only: ['claude', 'opencode'] }, deps);
  assert.equal(result.status, 0);
  assert.equal(call[0], `"${path.join(tools, 'npx.cmd')}"`);
  assert.ok(call[1].includes('claude,opencode'));
  assert.equal(call[2].stdio, 'inherit');
  cli.cmdUpgrade(cwd, { _: ['upgrade', '7.0.0'], dryRun: true, skipPath: ['folder with spaces/file.md'] }, deps);
  assert.ok(call[1].includes('"folder with spaces/file.md"'));
});

test('windows: an argument that could reach the shell is refused, a package folder path included', () => {
  const { hostCommand } = require('../bin/host-command.js');
  const bin = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'nitm-cmd-'));
  const npm = require('node:path').join(bin, 'claude.cmd');
  require('node:fs').writeFileSync(npm, '', { mode: 0o755 });
  try {
    for (const folder of ['C:\\x & calc', 'C:\\x^y', 'C:\\Program Files (x86)\\p', 'C:\\%TEMP%']) {
      assert.throws(() => hostCommand(npm, ['plugin', 'marketplace', 'add', folder], {}, 'win32', __dirname), /Unsafe Windows command/, folder);
    }
  } finally { require('node:fs').rmSync(bin, { recursive: true, force: true }); }
});

test("windows: a --skip-path with quotes, &, |, %, ^ or a newline never reaches the shell", () => {
  const { hostCommand } = require('../bin/host-command.js');
  const fs = require('node:fs'), path = require('node:path');
  const bin = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'nitm-cmd-'));
  const npx = path.join(bin, 'npx.cmd');
  fs.writeFileSync(npx, '', { mode: 0o755 });
  try {
    for (const value of ['a"b', "a'b", 'a&b', 'a|b', '%PATH%', 'a^b', 'a\nb', 'a\r\nb']) {
      assert.throws(() => hostCommand(npx, ['--yes', 'pkg@7.0.0', 'patch', '--skip-path', value], {}, 'win32', __dirname),
        /Unsafe Windows command/, JSON.stringify(value));
    }
  } finally { fs.rmSync(bin, { recursive: true, force: true }); }
});
