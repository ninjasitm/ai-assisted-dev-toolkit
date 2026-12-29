'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const HELPER = path.join(__dirname, 'helpers', 'tmp-clean.js');
const MAKE = "require('fs').mkdtempSync(require('path').join(require('os').tmpdir(),'left-'));";

test('every test entry point also isolates direct runs without the preload', () => {
  const files = fs.readdirSync(__dirname).filter(name => name.endsWith('.test.js'));
  assert.deepEqual(files.filter(name => !/^require\('\.\/helpers\/tmp-clean\.js'\);$/m
    .test(fs.readFileSync(path.join(__dirname, name), 'utf8'))), []);
});

function base(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clean-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir } };
}

test('children inherit decoy homes and restoring the original home fails the run', (t) => {
  const { dir, env } = base(t);
  const original = path.join(dir, 'operator');
  fs.mkdirSync(original);
  const keys = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
    'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR'];
  for (const key of keys) env[key] = original;
  env.OPENCODE_CONFIG_DIR = original;
  const script = `
    const { execFileSync } = require('node:child_process');
    const vars = ${JSON.stringify([...keys, 'GOCACHE', 'OPENCODE_CONFIG_DIR'])};
    const child = 'console.log(JSON.stringify(Object.fromEntries(' + JSON.stringify(vars) +
      '.map(key => [key, process.env[key]]))))';
    console.log(execFileSync(process.execPath, ['-e', child], { encoding: 'utf8' }).trim());
  `;
  const run = (code) => spawnSync(process.execPath, ['-r', HELPER, '-e', code], { env, encoding: 'utf8' });
  const ok = run(script);
  assert.equal(ok.status, 0, ok.stderr);
  const inherited = JSON.parse(ok.stdout);
  for (const key of keys) assert.match(path.relative(dir, inherited[key]), /^nitm-t-/);
  assert.equal(inherited.GOCACHE, env.GOCACHE);
  assert.equal(inherited.OPENCODE_CONFIG_DIR, undefined);
  const failed = run(`process.env.HOME = ${JSON.stringify(original)}`);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /user directory isolation lost: HOME/);
  assert.deepEqual(fs.readdirSync(dir), ['operator']);
});

test('test temp folders are removed after a pass and after a failure', (t) => {
  const { dir, env } = base(t);
  for (const [end, status] of [['', 0], ["throw new Error('x')", 1]]) {
    assert.equal(spawnSync(process.execPath, ['-r', HELPER, '-e', MAKE + end], { env }).status, status);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('an interrupted run cleans up; a killed one is cleaned by the next; a live one is left alone', { skip: process.platform === 'win32' && 'POSIX SIGTERM and SIGKILL semantics are required' }, async (t) => {
  const { dir, env } = base(t);
  const run = async () => {
    const child = spawn(process.execPath, ['-r', HELPER, '-e', `${MAKE}console.log('up');setInterval(()=>{},1000)`], { env });
    t.after(() => child.kill('SIGKILL'));
    await new Promise((resolve) => child.stdout.once('data', resolve));
    return child;
  };
  const stop = (child, signal) => new Promise((resolve) => { child.once('exit', resolve); child.kill(signal); });

  await stop(await run(), 'SIGTERM');
  assert.deepEqual(fs.readdirSync(dir), []);

  await stop(await run(), 'SIGKILL');
  assert.equal(fs.readdirSync(dir).length, 1);
  const live = await run();
  assert.deepEqual(fs.readdirSync(dir).map((name) => Number(name.split('-')[2])), [live.pid]);
  assert.equal(spawnSync(process.execPath, ['-r', HELPER, '-e', '0'], { env }).status, 0);
  assert.equal(fs.readdirSync(dir).length, 1);
  await stop(live, 'SIGTERM');
});
