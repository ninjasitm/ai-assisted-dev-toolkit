'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const first = '1'.repeat(32);
const second = '2'.repeat(32);
const incarnation = 'a'.repeat(32);
const at = Date.parse('2026-12-28T10:00:00Z');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail('Analytics did not settle');
}

async function fixture(t, { generation = first, batchSize = 4, intervalMs = 200, refreshMs, metadata } = {}) {
  // Match fs/promises.realpath in the runtime, including expansion of Windows 8.3 aliases.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-analytics-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.git'));
  if (metadata) fs.writeFileSync(path.join(root, '.git', 'commondir'), metadata);
  const calls = [];
  const children = new Set();
  const locations = new Map([
    ['ses_parent', { id: 'ses_parent', location: { directory: root } }],
    ['ses_child', { id: 'ses_child', parentID: 'ses_parent', location: { directory: root } }],
    ['ses_fork', { id: 'ses_fork', location: { directory: root } }],
    ['ses_other', { id: 'ses_other', location: { directory: root } }],
  ]);
  let hang = false;
  let failures = 0;
  const spawn = (file, args, options) => {
    assert.equal(file, '/verified-engine');
    assert.equal(options.shell, false);
    const child = new EventEmitter();
    children.add(child);
    child.stdin = new EventEmitter();
    child.stdout = new EventEmitter();
    const close = code => {
      if (children.delete(child)) child.emit('close', code);
    };
    child.kill = () => { queueMicrotask(() => close(null)); return true; };
    child.stdin.end = input => {
      const request = JSON.parse(input);
      if (args[0] === 'analytics') {
        assert.deepEqual(args, ['analytics', 'batch', '--root', root]);
        assert.ok(Buffer.byteLength(input) <= 65536);
        calls.push(request);
        if (hang) return;
        if (failures > 0) { failures--; queueMicrotask(() => close(1)); return; }
      }
      const reply = args[0] === 'analytics'
        ? { schemaVersion: 1, enabled: Boolean(generation), generation }
        : request.sessionID === 'ses_parent'
          ? { schemaVersion: 1, decision: 'allow', job: '001-demo', incarnation }
          : request.sessionID === 'ses_other'
            ? { schemaVersion: 1, decision: 'allow', job: '002-other', incarnation: 'b'.repeat(32) }
            : { schemaVersion: 1, decision: 'unbound' };
      queueMicrotask(() => { child.stdout.emit('data', Buffer.from(JSON.stringify(reply))); close(0); });
    };
    return child;
  };
  const ctx = {
    location: { directory: root },
    session: { get: async ({ sessionID }) => locations.get(sessionID) },
    model: { list: async () => [{ providerID: 'provider', id: 'model', limit: { input: 100, context: 90 } }] },
  };
  const { createAnalytics } = await import('../bin/runtime-v7/analytics.mjs');
  const snapshot = session => {
    const info = locations.get(session);
    const owner = locations.get(info?.parentID ?? session);
    if (!info || !owner || !['ses_parent', 'ses_other'].includes(owner.id)) return;
    return { owner: owner.id, parent: info.parentID, directory: info.location.directory, checkout: owner.location.directory,
      job: owner.id === 'ses_parent' ? '001-demo' : '002-other', incarnation: owner.id === 'ses_parent' ? incarnation : 'b'.repeat(32) };
  };
  const plugin = createAnalytics({ ctx, engine: () => ({ file: '/verified-engine' }), snapshot, spawn, batchSize, intervalMs, refreshMs, timeoutMs: 100, startedAt: at });
  t.after(plugin.dispose);
  plugin.useEngine?.('/verified-engine');
  if (!metadata) await until(() => calls.length && children.size === 0);
  const emit = (type, data, id = 'evt_1') => plugin.event({
    type, data, id, created: at, location: { directory: root }, metadata: { prompt: 'NEVER_SENT' },
  });
  return {
    ...plugin, calls, children, emit, locations, hang: () => { hang = true; },
    setGeneration: value => { generation = value; },
    fail: () => { failures++; },
  };
}

const step = (sessionID = 'ses_child', assistantMessageID = 'msg_1') => ({ sessionID, assistantMessageID });
const tokens = { input: 20, output: 6, reasoning: 100, cache: { read: 66, write: 4 } };

test('Analytics sends the exact named fields from observed successful steps, tools and compaction', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.calls[0], { schemaVersion: 1, observations: [] });
  f.locations.get('ses_fork').parentID = 'ses_parent';
  f.emit('session.forked', { sessionID: 'ses_fork', parentID: 'ses_parent' });
  f.emit('session.step.ended', { ...step(), finish: 'stop', tokens });
  f.emit('session.step.started', { ...step('ses_fork'), model: { providerID: 'provider', id: 'model' } });
  f.emit('session.step.ended', { ...step('ses_fork'), finish: 'stop', tokens });
  f.emit('session.step.started', { ...step(), model: { providerID: 'provider', id: 'model', credentialID: 'NEVER_SENT' } });
  f.emit('session.step.ended', { ...step(), finish: 'stop', tokens, cost: 0.25, files: ['NEVER_SENT'] });
  f.emit('session.step.ended', { ...step(), finish: 'stop', tokens });
  f.emit('session.compaction.started', { sessionID: 'ses_child', reason: 'auto' });
  f.emit('session.compaction.ended', { sessionID: 'ses_child', reason: 'auto', summary: 'NEVER_SENT' }, 'evt_compact');
  const tool = { id: 'call_1', sessionID: 'ses_child', tool: 'skill', status: 'completed', input: { id: 'code-review', text: 'NEVER_SENT' } };
  f.before(tool);
  f.after(tool);
  f.after(tool);
  f.emit('session.skill.activated', { sessionID: 'ses_child', id: 'code-review' });
  const result = { id: 'call_2', sessionID: 'ses_child', status: 'completed', tool: 'edit' };
  f.before(result);
  f.reminder(result);
  f.after(result);
  await until(() => f.calls.some(call => call.observations.length === 4));
  const common = { job: '001-demo', incarnation };
  assert.deepEqual(f.calls.find(call => call.observations.length), { schemaVersion: 1, generation: first, observations: [
    { ...common, type: 'step', id: 'ses_child/msg_1', at: new Date(at).toISOString(), provider: 'provider', model: 'model', cost: 0.25, limit: 100,
      tokens: { input: 20, output: 6, cacheRead: 66, cacheWrite: 4 } },
    { ...common, type: 'compaction', id: 'evt_compact', at: new Date(at).toISOString() },
    { ...common, type: 'skill', id: 'call_1', at: f.calls.find(call => call.observations.length).observations[2].at, name: 'code-review' },
    { ...common, type: 'reminder', id: 'call_2', at: f.calls.find(call => call.observations.length).observations[3].at, name: 'docs' },
  ] });
  assert.doesNotMatch(JSON.stringify(f.calls), /NEVER_SENT/);
});

test('Analytics flushes at 64 observations without awaiting the age timer', async t => {
  const f = await fixture(t, { batchSize: 64, intervalMs: 60_000 });
  for (let i = 0; i < 64; i++) {
    const event = { id: `call_${i}`, sessionID: 'ses_parent', tool: 'skill', status: 'completed', input: { id: 'tdd' } };
    assert.equal(f.before(event), undefined);
    assert.equal(f.after(event), undefined);
  }
  await until(() => f.calls.length === 2);
  assert.equal(f.calls[1].observations.length, 64);
  assert.equal(new Set(f.calls[1].observations.map(o => o.id)).size, 64);
});

test('a repeated tool ID in another bound job is not a duplicate', async t => {
  const f = await fixture(t, { batchSize: 2 });
  for (const sessionID of ['ses_parent', 'ses_other']) {
    const event = { id: 'call_shared', sessionID, tool: 'skill', status: 'completed', input: { id: 'tdd' } };
    f.before(event);
    f.after(event);
  }
  await until(() => f.calls.some(call => call.observations.length === 2));
  assert.deepEqual(f.calls[1].observations.map(o => o.job), ['001-demo', '002-other']);
});

test('Analytics suppresses repeated successful calls within one job', async t => {
  const f = await fixture(t, { batchSize: 2 });
  for (const id of ['repeat', 'repeat', 'other']) {
    const event = { id, sessionID: 'ses_parent', tool: 'skill', status: 'completed', input: { id: 'tdd' } };
    f.before(event);
    f.after(event);
  }
  await until(() => f.calls.length === 2);
  assert.deepEqual(f.calls[1].observations.map(o => o.id), ['repeat', 'other']);
});

test('Analytics fixes the child parent and binding at intake, not dequeue', async t => {
  const f = await fixture(t, { batchSize: 1 });
  f.emit('session.step.started', { ...step(), model: { providerID: 'openrouter', id: 'vendor/model-2.1' } });
  f.emit('session.step.ended', { ...step(), finish: 'stop', tokens });
  f.locations.get('ses_child').parentID = 'ses_other';
  await until(() => f.calls.length === 2);
  assert.equal(f.calls[1].observations[0].job, '001-demo');
  assert.equal(f.calls[1].observations[0].model, 'vendor/model-2.1');
});

test('Analytics replaces path-shaped provider and model labels', async t => {
  const f = await fixture(t, { batchSize: 5 });
  for (const [i, id] of ['models/../private/file.gguf', 'private/credentials.json', 'Qwen.gguf', 'C:private', '.hidden'].entries()) {
    const data = step('ses_child', `msg_${i}`);
    f.emit('session.step.started', { ...data, model: { providerID: i ? '~local' : 'local', id } });
    f.emit('session.step.ended', { ...data, finish: 'stop', tokens });
  }
  await until(() => f.calls.length === 2);
  assert.deepEqual(f.calls[1].observations.map(o => [o.provider, o.model]),
    [['local', 'other'], ['other', 'private/credentials.json'], ['other', 'Qwen.gguf'], ...Array(2).fill(['other', 'other'])]);
});

test('Analytics refuses oversized Git metadata instead of reading the whole file', async t => {
  const f = await fixture(t, { metadata: '.'.padEnd(8193, ' ') });
  await delay(75);
  assert.deepEqual(f.calls, []);
});

test('a completed skill can use its live before-hook ID without reading the result', async t => {
  const f = await fixture(t, { batchSize: 1 });
  const identity = { id: 'call_skill', sessionID: 'ses_parent', tool: 'skill' };
  f.before({ ...identity, input: { id: 'code-review' } });
  f.after({ ...identity, status: 'completed', result: { content: 'never read' } });
  await until(() => f.calls.length === 2);
  assert.equal(f.calls[1].observations[0].name, 'code-review');
});

test('Analytics drops invalid or interrupted work; a fresh generation never relabels a queued step', async t => {
  const f = await fixture(t, { batchSize: 1 });
  const run = (message, values = tokens) => {
    f.emit('session.step.started', { ...step('ses_child', message), model: { providerID: '/private', id: 'model' } });
    f.emit('session.step.ended', { ...step('ses_child', message), finish: 'stop', tokens: values, cost: '12' });
  };
  run('bad', { ...tokens, output: null });
  f.event({ type: 'session.step.started', data: step('ses_child', 'replay'), created: at - 1 });
  f.emit('session.step.ended', { ...step('ses_child', 'replay'), finish: 'stop', tokens });
  f.emit('session.step.started', { ...step('ses_child', 'failed') });
  f.emit('session.step.failed', { ...step('ses_child', 'failed') });
  f.emit('session.step.ended', { ...step('ses_child', 'failed'), finish: 'stop', tokens });
  f.emit('session.step.started', { ...step('ses_child', 'moved') });
  f.emit('session.moved', { sessionID: 'ses_child' });
  f.emit('session.step.ended', { ...step('ses_child', 'moved'), finish: 'stop', tokens });
  f.setGeneration(second);
  run('old');
  await until(() => f.calls.length === 2 && f.children.size === 0);
  run('new');
  await until(() => f.calls.length === 3);
  assert.deepEqual(f.calls.slice(1).map(({ generation, observations }) => [generation, observations.map(o => o.id)]),
    [[first, ['ses_child/old']], [second, ['ses_child/new']]]);
  for (const call of f.calls.slice(1)) {
    const o = call.observations[0];
    assert.equal(o.provider, 'other');
    assert.equal(o.model, 'model');
    assert.equal(o.cost ?? o.limit, undefined);
  }
});

test('Analytics never retries failed payloads and cancels an in-flight child on dispose', async t => {
  const f = await fixture(t, { batchSize: 1 });
  const tool = id => ({ id, sessionID: 'ses_parent', tool: 'skill', status: 'completed', input: { id: 'tdd' } });
  f.fail();
  f.before(tool('first'));
  f.after(tool('first'));
  await until(() => f.calls.length === 2 && f.children.size === 0);
  f.hang();
  f.before(tool('last'));
  f.after(tool('last'));
  await until(() => f.calls.length === 3);
  assert.equal(f.children.size, 1);
  await f.dispose();
  assert.equal(f.children.size, 0);
  assert.deepEqual(f.calls.slice(1).map(call => call.observations[0].id), ['first', 'last']);
});

test('Analytics polls while off, drops off observations, and flushes a partial batch on age', async t => {
  const f = await fixture(t, { generation: '', intervalMs: 75 });
  const skill = id => ({ id, tool: 'skill', status: 'completed', sessionID: 'ses_parent', input: { id: 'tdd' } });
  f.before(skill('while_off'));
  f.after(skill('while_off'));
  assert.equal(f.calls.length, 1);
  f.setGeneration(first);
  await until(() => f.calls.length === 2 && f.children.size === 0);
  f.before(skill('while_on'));
  f.after(skill('while_on'));
  await until(() => f.calls.length === 3);
  assert.deepEqual(f.calls.map(call => call.observations.map(o => o.id)), [[], [], ['while_on']]);
});

test('Analytics refreshes before sending stale queued data and ignores cascaded event data while off', async t => {
  const f = await fixture(t, { intervalMs: 100, refreshMs: 45 });
  const skill = { id: 'pending', tool: 'skill', status: 'completed', sessionID: 'ses_parent', input: { id: 'tdd' } };
  f.before(skill);
  f.after(skill);
  f.setGeneration('');
  await until(() => f.calls.length === 2 && f.children.size === 0);
  assert.deepEqual(f.calls[1], { schemaVersion: 1, observations: [] });
  let accessed = 0;
  f.event({ type: 'session.forked', get data() { accessed++; return { sessionID: 'ses_fork' }; } });
  assert.equal(accessed, 0);
});

test('the reminder callback runs only for docs content actually appended by effects', async () => {
  const { createEffects } = await import('../bin/runtime-v7/sink.mjs');
  const reminders = [];
  let blocked = true;
  const effects = createEffects({ ctx: {}, sessions: { info: async () => undefined, resolve: async () => null, peek: () => ({}), beganWith: () => undefined },
    gateDown: () => blocked, reminded: event => reminders.push(event.id) });
  const event = { id: 'commit', sessionID: 's', tool: 'shell', status: 'completed', input: { command: 'git commit -m done' },
    result: { output: { exitCode: 0 }, content: 'ok' } };
  await effects.after(event);
  assert.deepEqual(reminders, []);
  blocked = false;
  const later = { ...event, id: 'read', tool: 'read', result: { content: 'ok' } };
  await effects.after(later);
  assert.match(later.result.content, /update the docs/);
  assert.deepEqual(reminders, ['read']);
  await effects.after({ ...later, id: 'next' });
  assert.deepEqual(reminders, ['read']);
  effects.dispose();
});
