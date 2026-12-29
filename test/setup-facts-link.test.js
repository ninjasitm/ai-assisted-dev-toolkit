'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setupFactsLink } = require('../bin/setup-facts-link.js');

const id = '1'.repeat(32);
function harness(options = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  const lines = [];
  let text = '';
  child.stdin.on('data', (chunk) => {
    text += chunk;
    let at;
    while ((at = text.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(text.slice(0, at)));
      text = text.slice(at + 1);
      child.stdin.emit('line');
    }
  });
  const seen = [];
  let errors = 0;
  const link = setupFactsLink(child, { root: '/fixed', definitions: 'a'.repeat(64), ...options,
    onLine: (line) => seen.push(line), onError: () => { errors++; } });
  const wait = async (n) => {
    while (lines.length < n) await once(child.stdin, 'line');
    return lines[n - 1];
  };
  return { child, link, lines, seen, wait, errors: () => errors };
}
const request = (requestId = id) => JSON.stringify({ v: 1, type: 'request', id: requestId, op: 'setup.facts' }) + '\n';

test('split and joined lines, one hello and one reply per ID', async () => {
  const h = harness({ facts: (root) => ({ root }) });
  h.link.hello();
  h.link.hello();
  const input = JSON.stringify({ v: 1, type: 'request', id, op: 'setup.facts', root: '/untrusted' }) + '\n';
  h.child.stdout.write('{"v":1,"type":"ready"}\n' + input.slice(0, 20));
  h.child.stdout.write(input.slice(20) + request());
  const result = await h.wait(2);
  assert.equal(h.lines[0].type, 'hello');
  assert.equal(h.seen[0].type, 'ready');
  assert.deepEqual(result, { v: 1, type: 'reply', id, ok: true, facts: { root: '/fixed' } });
  assert.equal(h.lines.length, 2);
  h.child.emit('close');
});

test('throws, timeouts, oversized replies and unknown operations return bounded errors', async () => {
  for (const facts of [
    () => { throw Error('private'); },
    () => new Promise(() => {}),
    () => ({ huge: 'x'.repeat(1024 * 1024) }),
  ]) {
    const h = harness({ facts, timeout: 200 });
    h.link.hello();
    h.child.stdout.write(request());
    const result = await h.wait(2);
    assert.deepEqual(result, { v: 1, type: 'reply', id, ok: false, code: 'failed' });
    h.child.emit('close');
  }
  const h = harness();
  h.link.hello();
  h.child.stdout.write(JSON.stringify({ v: 1, type: 'request', id, op: 'other' }) + '\n');
  assert.equal((await h.wait(2)).code, 'unsupported');
  h.child.emit('close');
});

test('oversized or malformed engine lines stop parsing without logging', () => {
  for (const line of ['x'.repeat(1024 * 1024), '{bad}\n']) {
    const h = harness();
    h.child.stdout.write(line);
    assert.equal(h.errors(), 1);
    assert.deepEqual(h.lines, []);
    h.child.emit('close');
  }
});

test('a malformed request with an ID receives a failed reply', async () => {
  const h = harness();
  h.link.hello();
  h.child.stdout.write(JSON.stringify({ v: 2, type: 'request', id, op: 'setup.facts' }) + '\n');
  assert.equal((await h.wait(2)).code, 'failed');
  h.child.emit('close');
});

test('engine exit during a request cancels the worker without a late reply', async () => {
  const h = harness({ facts: () => new Promise((resolve) => setTimeout(() => resolve({}), 150)), timeout: 500 });
  h.link.hello();
  h.child.stdout.write(request());
  h.child.emit('close');
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(h.lines.length, 1);
});

test('missing facts module answers unavailable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'missing-facts-'));
  try {
    fs.mkdirSync(path.join(root, 'bin'));
    fs.copyFileSync(path.join(__dirname, '../bin/setup-facts-link.js'), path.join(root, 'bin/setup-facts-link.js'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"version":"7.0.0"}');
    const isolated = require(path.join(root, 'bin/setup-facts-link.js'));
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    const link = isolated.setupFactsLink(child, { root, onLine() {}, onError() {} });
    const announced = once(child.stdin, 'data');
    link.hello();
    await announced;
    const received = once(child.stdin, 'data');
    child.stdout.write(request());
    assert.equal(JSON.parse(String((await received)[0])).code, 'unavailable');
    child.emit('close');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('exercise requests never wait for each other or the facts, and end with the link', async () => {
  const file = require.resolve('../bin/practice-link.js');
  const real = require(file);
  const asked = [];
  let release;
  let ended = false;
  require.cache[file].exports = { ...real, createPractice: (options) => ({
    async handle(op, data) { asked.push([options.mark, op, data]); if (op === 'exercise.send') await new Promise((ok) => { release = ok; }); return { ok: true, id: 'x', type: 'x', next: 3 }; },
    async close() { await new Promise((ok) => setTimeout(ok, 20)); ended = true; }, drop() {} }) };
  try {
    const h = harness({ facts: () => new Promise(() => {}), practice: { mark: 1 } });
    h.link.hello();
    const ask = (n, op, data) => h.child.stdout.write(`${JSON.stringify({ v: 1, type: 'request', id: String(n).repeat(32), op, data })}\n`);
    ask(2, 'setup.facts');
    ask(3, 'exercise.send', { text: 'a' });
    ask(4, 'exercise.stop', { id: 'e' });
    const stop = await h.wait(2);
    assert.ok(h.lines[0].ops.includes('exercise.stop'));
    assert.deepEqual(stop, { v: 1, type: 'reply', id: '4'.repeat(32), ok: true, next: 3 }); // what it answers can't pose as another line
    release();
    assert.equal((await h.wait(3)).id, '3'.repeat(32));
    assert.deepEqual(asked[1], [1, 'exercise.stop', { id: 'e' }]);
    h.child.emit('close');
    await h.link.close();
    assert.ok(ended, 'closing waits for the exercise to end');
  } finally { require.cache[file].exports = real; }
  const none = harness();
  none.link.hello();
  none.child.stdout.write(`${JSON.stringify({ v: 1, type: 'request', id, op: 'exercise.stop' })}\n`);
  assert.equal((await none.wait(2)).code, 'unsupported');
  assert.ok(!none.lines[0].ops.some((op) => op.startsWith('exercise.')));
  none.child.emit('close');
});

test('a missing part of an exercise is a sentence, and a typed key goes only to the relay', { skip: process.platform !== 'linux' }, async () => {
  const { createPractice } = require('../bin/practice-link.js');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'practice-link-')));
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  const say = (name, version) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho v${version}\n`, { mode: 0o755 });
  const cleaned = [];
  const engine = () => ({ file: path.join(bin, 'nitm'), cleanup: () => cleaned.push(1) });
  const env = { PATH: `relative:${bin}`, HOME: base };
  const check = async () => { const p = createPractice({ engine, env, contained: false }); try { return await p.handle('exercise.check', {}); } finally { await p.close(); } };
  say('nitm', '1.0.0');
  say('node', '26.0.0');
  say('rg', '15.0.0');
  assert.match((await check()).message, /Exercises need OpenCode 2\.6\.7\. Install it/);
  say('opencode', '2.7.0');
  assert.match((await check()).message, /need OpenCode 2\.6\.7, and this computer has 2\.7\.0/);
  say('opencode', '2.6.7');
  fs.unlinkSync(path.join(bin, 'rg'));
  assert.match((await check()).message, /ripgrep/);
  say('rg', '15.0.0');
  assert.deepEqual(await check(), { ok: true, key: false, model: '' });
  assert.equal(cleaned.length, 1);
  env.OPENAI_API_KEY = 'sk-0123456789';
  assert.deepEqual(await check(), { ok: true, key: true, model: 'GPT-5.6 from OpenAI' });

  const relay = require('../bin/practice/relay.js');
  const real = relay.createRelay;
  const got = [];
  relay.createRelay = (setup) => { got.push(setup); return { handle: async (op, data) => { got.push(data); return { ok: true }; }, close: async () => {} }; };
  try {
    const p = createPractice({ engine, env, contained: false });
    assert.equal((await p.handle('exercise.start', {})).code, 'not_checked');
    await p.handle('exercise.check', {});
    await p.handle('exercise.start', { id: 'e' });
    await p.handle('exercise.start', { id: 'e', key: 'sk-ant-0123456789', provider: 'other' });
    assert.deepEqual(got.slice(1), [{ id: 'e', provider: 'openai', model: 'gpt-5.6', key: 'sk-0123456789' }, { id: 'e', provider: 'anthropic', model: 'claude-sonnet-5-6', key: 'sk-ant-0123456789' }]);
    assert.ok(!JSON.stringify(got[0]).includes('sk-') && got[0].ripgrep === path.join(bin, 'rg') && got[0].agents.lead.mode === 'primary');
    assert.equal((await p.handle('exercise.start', { id: 'e', key: 'other' })).code, 'key');
    assert.equal((await p.handle('exercise.shell', {})).ok, false);
    await p.close();
    assert.equal((await p.handle('exercise.start', {})).ok, false);
  } finally { relay.createRelay = real; fs.rmSync(base, { recursive: true, force: true }); }
});
