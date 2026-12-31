'use strict';

require('./helpers/tmp-clean.js');
// Offline tests for the v7 OpenCode plugin's light effects and toasts, with a
// fake plugin context. Event shapes follow the OpenCode 2.6.7 probe evidence;
// TUI data shapes follow the 2.6.7 plugin types and still need a live check.

const test = require('node:test');
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = (file) => import(pathToFileURL(path.join(__dirname, '..', 'bin', 'runtime-v7', file)).href);
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };

async function start(t, { bound = false, changelog = true, options = {}, models } = {}) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-effects-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.git'));
  if (changelog) fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), '# Changelog\n');
  const sessions = new Map();
  const session = (id, extra = {}) => sessions.set(id, { id, location: { directory: repo }, ...extra });
  session('ses_1');
  session('ses_other', { location: { directory: '/elsewhere' } });
  const storage = new Map(bound ? [['binding/ses_1', { job: '001-demo', incarnation: 'i1', next: 'build' }]] : []);
  const hooks = {};
  let subscribed;
  let push = () => {};
  const hook = (domain) => async (name, fn) => (hooks[`${domain} ${name}`] = fn, { dispose: async () => {} });
  const ctx = {
    location: { directory: repo },
    options,
    tool: { hook: hook('tool') },
    shell: { hook: hook('shell') },
    session: { get: async ({ sessionID }) => sessions.get(sessionID) },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => { storage.set(key, value); },
      remove: async (key) => { storage.delete(key); },
      scan: async ({ prefix }) => ({ entries: [...storage.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })) }),
    },
    model: { list: async () => ({ data: models ?? [{ providerID: 'loopback', id: 'fixture-model', limit: { context: 100000, output: 1000 } }] }) },
    event: { subscribe: ({ types }) => {
      subscribed = types;
      return (async function* () { for (;;) yield await new Promise((resolve) => { push = resolve; }); })();
    } },
  };
  const { createPlugin } = await load('server.js');
  const allow = fakeEngine();
  const boot = () => createPlugin({ engine: () => ({ file: '/engine' }), spawn: allow.spawn, configDir: path.join(repo, 'cfg') }).setup(ctx);
  let dispose = await boot();
  t.after(() => dispose());
  let call = 0, evt = 0;
  // Runs a successful call and returns the lines the plugin added to its result.
  const after = async (tool = 'read', input = {}, { sessionID = 'ses_1', result, status = 'completed', codemode = false, id } = {}) => {
    const event = { tool, input, sessionID, status, codemode, id: id ?? `call_${++call}`, result: result ?? { output: 'ok', content: [{ type: 'text', text: 'ok' }] } };
    // As OpenCode does: the before hook runs, the tool takes a moment, then after.
    await hooks['tool execute.before'](event);
    await settle();
    await hooks['tool execute.after'](event);
    await settle();
    return event.result.content.slice(1).map((part) => part.text);
  };
  return {
    repo, storage, session, hooks, after, ctx,
    get subscribed() { return subscribed; },
    reload: async () => { await dispose(); dispose = await boot(); },
    emit: async (type, data, id) => { push({ id: id ?? `evt_${++evt}`, type, data }); await settle(); },
    step: async function (input, { sessionID = 'ses_1', message = 'msg_1', ended = message, model = { providerID: 'loopback', id: 'fixture-model' }, cache = 0, output = 90000 } = {}) {
      await this.emit('session.step.started', { sessionID, assistantMessageID: message, model });
      await this.emit('session.step.ended', { sessionID, assistantMessageID: ended, tokens: { input, output, reasoning: 5, cache: { read: cache, write: 0 } } });
    },
  };
}

const ORIENT = 'nitm: recent changes are under [Unreleased] in CHANGELOG.md.';
const receipt = (stage, next, acceptance) => ({
  output: { exitCode: 0, output: `${JSON.stringify({ schemaVersion: 1, outcome: 'ok', job: { id: '001-demo', incarnation: 'i1', revision: 'r' }, stage, nextAction: { name: next }, acceptance })}\n` },
  content: [{ type: 'text', text: 'ok' }],
});

test('15.4 shell environment permits constants and reports refused options without their values', async (t) => {
  const names = ['PATH', 'LD_PRELOAD', 'NODE_OPTIONS', 'API_TOKEN', 'DB_PASSWORD', 'GIT_SSH_COMMAND', 'lower', 'MULTI', 'NUMBER', 'BIG'];
  const values = ['hidden-path', 'hidden-loader', 'hidden-node', 'hidden-token', 'hidden-password', 'hidden-command', 'hidden-lower', 'hidden\nmulti', 5, 'x'.repeat(1025)];
  const allowed = { PROJECT_NAME: 'demo', NITM_TRACKER: 'ABC' };
  const check = async (env, expected, notice) => {
    const f = await start(t, { changelog: false, options: { env } });
    const event = { command: 'true', cwd: f.repo, env: { KEEP: '1' } };
    await f.hooks['shell create.before'](event);
    assert.deepEqual(event.env, { KEEP: '1', ...expected });
    const pointer = (Array.isArray(notice) ? notice : notice ? [notice] : []).map((text) => `nitm: plugin option \`env\`${text}`);
    assert.deepEqual(await f.after(), pointer);
    assert.deepEqual(await f.after(), []);
    if (notice) {
      f.session('ses_second');
      const repeated = await f.after('read', {}, { sessionID: 'ses_second' });
      assert.deepEqual(repeated, pointer);
      assert.ok(repeated.every((line) => Buffer.byteLength(line) <= 200));
    }
  };
  for (const [i, name] of names.entries()) {
    await check({ ...allowed, [name]: values[i] }, allowed, ` ignored ${name}: not allowed.`);
  }
  await check({ ...allowed, ['evil\n\u001b[x']: 'hidden', ['K'.repeat(129)]: 'hidden' }, allowed,
    ' ignored an unusual name, an unusual name: not allowed.');
  await check({ ...allowed, 'MY-VAR': 'hidden', 'my.var': 'hidden' }, allowed, ' ignored MY-VAR, my.var: not allowed.');
  await check(Object.fromEntries(names.map((name, i) => [name, values[i]])), {}, ` ignored ${names.join(', ')}: not allowed.`);
  await check(['hidden'], {}, ' ignored: expected an object.');
  const first = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`CONST_${i}`, 'ok']));
  const long = 'PATH_' + 'K'.repeat(123);
  const alsoLong = 'API_TOKEN_' + 'L'.repeat(118);
  await check({ ...first, [long]: 'hidden', [alsoLong]: 'hidden', OVERFLOW: 'hidden' }, first, [
    ' exceeds the 64-entry limit.',
    ` ignored ${long}: not allowed.`,
    ` ignored ${alsoLong}, OVERFLOW: not allowed.`,
  ]);
  await check(allowed, allowed);
});

test('skills do not write or import legacy undated totals', async (t) => {
  const f = await start(t);
  const old = { 'old-skill': 5 };
  f.storage.set('skills', old);
  await f.after('skill', { id: 'probe-skill' }, { id: 'call_a' });
  await f.after('skill', { id: 'probe-skill' }, { id: 'call_b' });
  await f.after('skill', { id: 'probe-skill' }, { id: 'call_b' });
  await f.after('skill', { id: 'probe-skill' }, { id: 'call_c', status: 'error' });
  const activated = { sessionID: 'ses_1', id: 'probe-skill', name: 'probe-skill', text: 'body' };
  await f.emit('session.skill.activated', activated, 'evt_a');
  await f.emit('session.skill.activated', activated, 'evt_a');
  await f.emit('session.skill.activated', { ...activated, sessionID: 'ses_other' });
  assert.deepEqual(f.storage.get('skills'), old);
});

test('the changelog pointer is added once per root session, on a successful result', async (t) => {
  const f = await start(t);
  f.session('ses_child', { parentID: 'ses_1' });
  assert.deepEqual(await f.after('read', {}, { status: 'error' }), []);
  assert.deepEqual(await f.after('read', {}, { codemode: true }), []);
  assert.deepEqual(await f.after(), [ORIENT]);
  assert.deepEqual(await f.after(), []);
  assert.deepEqual(await f.after('read', {}, { sessionID: 'ses_child' }), []);
  const none = await start(t, { changelog: false });
  assert.deepEqual(await none.after(), []);
  const text = await start(t);
  const event = { tool: 'x', sessionID: 'ses_1', status: 'completed', result: { content: 'done' } };
  await text.hooks['tool execute.before'](event);
  await settle();
  await text.hooks['tool execute.after'](event);
  assert.equal(event.result.content, `done\n${ORIENT}`);
});

test('a resumed bound session is told its job; pending pointers combine within 200 bytes', async (t) => {
  const f = await start(t, { bound: true });
  const [line, ...rest] = await f.after();
  assert.deepEqual(rest, []);
  assert.equal(line, `nitm: job 001-demo is bound (next: build). Resume it with \`nitm factory transition\` before changing files. ${ORIENT.slice(6)}`);
  assert.deepEqual(await f.after(), []);

  // What does not fit waits for the next result.
  const full = await start(t, { bound: true });
  full.storage.set('binding/ses_1', { job: 'j'.repeat(100), incarnation: 'i1' });
  const [first] = await full.after();
  assert.ok(Buffer.byteLength(first) <= 200 && !first.includes('CHANGELOG'));
  assert.deepEqual(await full.after(), [ORIENT]);
});

test('receipts give the recorded stage once, a retro offer only after acceptance', async (t) => {
  const f = await start(t, { changelog: false });
  const run = async (stage, next, acceptance) => {
    const result = receipt(stage, next, acceptance);
    await f.after('shell', { command: 'nitm factory transition' }, { result });
    return result.content.slice(1).map((part) => part.text);
  };
  assert.deepEqual(await run('spec', 'write_spec', 'unaccepted'), ['nitm: job 001-demo is at spec; next: write_spec.']);
  assert.deepEqual(await run('spec', 'write_spec', 'unaccepted'), []);
  assert.match((await run('merged', 'none', 'accepted')).join(), /accepted\. Offer a retro/);
  assert.deepEqual(await run('merged', 'none', 'accepted'), []);
});

test('bound commits and artifact edits get a reminder; unbound ones do not', async (t) => {
  const f = await start(t, { bound: true, changelog: false });
  await f.after();
  const ok = () => ({ result: { output: { exitCode: 0, output: '' }, content: [{ type: 'text', text: '' }] } });
  assert.match((await f.after('shell', { command: 'git add -A && git commit -m x' }, ok())).join(), /update the docs or record why none/);
  assert.deepEqual(await f.after('shell', { command: 'git commit -m x' }, { result: { output: { exitCode: 1, output: '' }, content: [{ type: 'text', text: '' }] } }), []);
  assert.match((await f.after('patch', { patchText: '*** Begin Patch\n*** Update File: docs/PRD.md\n*** End Patch' })).join(), /prd\.md changed/);
  assert.deepEqual(await f.after('write', { path: 'src/a.js' }), []);

  const unbound = await start(t, { changelog: false });
  assert.deepEqual(await unbound.after('shell', { command: 'git commit -m x' }, ok()), []);
  assert.deepEqual(await unbound.after('write', { path: 'spec.md' }), []);
});

test('15.5 context advice requires a known window and matching step evidence', async (t) => {
  const f = await start(t, { changelog: false });
  await f.emit('session.step.ended', { sessionID: 'ses_1', assistantMessageID: 'msg_missing', tokens: { input: 95000, cache: { read: 0, write: 0 } } });
  assert.deepEqual(await f.after(), []);
  await f.step(95000, { ended: 'msg_2' });
  assert.deepEqual(await f.after(), []);
  await f.step(undefined);
  assert.deepEqual(await f.after(), []);
  await f.step(90000, { model: { providerID: 'loopback', id: 'unknown' } });
  assert.deepEqual(await f.after(), []);
  const noWindow = await start(t, { changelog: false, models: [{ providerID: 'loopback', id: 'fixture-model', limit: { output: 1000 } }] });
  await noWindow.step(95000);
  assert.deepEqual(await noWindow.after(), []);
  await f.step(90000, { sessionID: 'ses_other' });
  assert.deepEqual(await f.after(), []);
});

test('15.6 verified 89% and 89.99% do not produce context advice', async (t) => {
  const f = await start(t, { changelog: false });
  for (const input of [89000, 89990, 89999]) {
    await f.step(input);
    assert.deepEqual(await f.after(), [], `input: ${input}`);
  }
});

test('15.7 context advice starts at exactly 90%, once per fill-up, without compacting', async (t) => {
  const f = await start(t, { changelog: false });
  const compactions = [];
  f.ctx.session.compact = (...args) => { compactions.push(args); };
  f.ctx.session.summarize = f.ctx.session.compact;
  await f.step(40000, { cache: 50000 });
  assert.match((await f.after()).join(), /over 90% full/);
  await f.step(95000);
  assert.deepEqual(await f.after(), []);
  await f.emit('session.compaction.started', { sessionID: 'ses_1', reason: 'manual' });
  await f.emit('session.compaction.ended', { sessionID: 'ses_1', reason: 'manual' });
  await f.step(90000);
  assert.match((await f.after()).join(), /over 90% full/);
  await f.step(95000);
  assert.deepEqual(await f.after(), []);
  assert.deepEqual(compactions, []);
});

test('context advice ignores threshold wobble and re-arms after a verified drop', async (t) => {
  const f = await start(t, { changelog: false });
  const notices = [];
  for (const input of [89000, 91000, 89000, 91000]) {
    await f.step(input);
    notices.push(...await f.after());
  }
  assert.equal(notices.length, 1);
  assert.match(notices[0], /over 90% full/);
  await f.step(80000);
  assert.deepEqual(await f.after(), []);
  await f.step(90000);
  assert.match((await f.after()).join(), /over 90% full/);
});

test('failed and cancelled compactions do not re-arm context advice', async (t) => {
  const f = await start(t, { changelog: false });
  await f.step(90000);
  assert.match((await f.after()).join(), /over 90% full/);
  for (const type of ['compaction.failed', 'aborted']) {
    await f.emit('session.compaction.started', { sessionID: 'ses_1' });
    await f.emit('session.compaction.failed', { sessionID: 'ses_1', error: { type } });
    await f.step(91000);
    assert.deepEqual(await f.after(), []);
  }
});

test('context refill state is independent for child and other chats', async (t) => {
  const f = await start(t, { changelog: false });
  f.session('ses_child', { parentID: 'ses_1' });
  f.session('ses_second');
  const high = async (sessionID) => {
    await f.step(90000, { sessionID });
    return f.after('read', {}, { sessionID });
  };
  for (const id of ['ses_child', 'ses_second', 'ses_1']) assert.match((await high(id)).join(), /over 90% full/);
  await f.emit('session.compaction.ended', { sessionID: 'ses_child' });
  assert.match((await high('ses_child')).join(), /over 90% full/);
  assert.deepEqual(await high('ses_1'), []);
  assert.deepEqual(await high('ses_second'), []);
});

test('compaction clears queued context advice and old step evidence', async (t) => {
  const f = await start(t, { changelog: false });
  await f.step(90000);
  await f.emit('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'old', model: { providerID: 'loopback', id: 'fixture-model' } });
  await f.emit('session.compaction.ended', { sessionID: 'ses_1' });
  await f.emit('session.step.ended', { sessionID: 'ses_1', assistantMessageID: 'old', tokens: { input: 91000, cache: { read: 0, write: 0 } } });
  assert.deepEqual(await f.after(), []);
  await f.step(90000);
  assert.match((await f.after()).join(), /over 90% full/);
});

test('late step events after compaction do not erase newer context advice evidence', async (t) => {
  for (const [label, type, oldID] of [['old end', 'ended', 'old'], ['old failure', 'failed', 'old'], ['unidentified failure', 'failed', undefined]]) {
    await t.test(label, async (t) => {
      const f = await start(t, { changelog: false });
      const event = { sessionID: 'ses_1' };
      const model = { providerID: 'loopback', id: 'fixture-model' };
      const tokens = { input: 95000, cache: { read: 0, write: 0 } };
      await f.emit('session.step.started', { ...event, assistantMessageID: 'old', model });
      await f.emit('session.compaction.ended', event);
      await f.emit('session.step.started', { ...event, assistantMessageID: 'new', model });
      await f.emit(`session.step.${type}`, { ...event, ...(oldID && { assistantMessageID: oldID }), tokens });
      assert.deepEqual(await f.after(), [], 'stale evidence cannot produce a notice');
      await f.emit('session.step.ended', { ...event, assistantMessageID: 'new', tokens });
      assert.match((await f.after()).join(), /over 90% full/);
    });
  }
});

test('a matching step failure discards context advice evidence', async (t) => {
  const f = await start(t, { changelog: false });
  const event = { sessionID: 'ses_1', assistantMessageID: 'failed' };
  await f.emit('session.step.started', { ...event, model: { providerID: 'loopback', id: 'fixture-model' } });
  await f.emit('session.step.failed', event);
  await f.emit('session.step.ended', { ...event, tokens: { input: 95000, cache: { read: 0, write: 0 } } });
  assert.deepEqual(await f.after(), []);
});

test('context step retention evicts the oldest unresolved evidence at 2048 sessions', async (t) => {
  const f = await start(t, { changelog: false });
  const model = { providerID: 'loopback', id: 'fixture-model' };
  const tokens = { input: 95000, cache: { read: 0, write: 0 } };
  for (let i = 0; i < 2100; i++) {
    const sessionID = `ses_retention_${i}`;
    f.session(sessionID);
    await f.emit('session.step.started', { sessionID, assistantMessageID: 'step', model });
    await f.emit('session.step.failed', { sessionID });
  }
  const notice = async (i) => {
    const sessionID = `ses_retention_${i}`;
    await f.emit('session.step.ended', { sessionID, assistantMessageID: 'step', tokens });
    return f.after('read', {}, { sessionID });
  };
  assert.deepEqual(await notice(0), []);
  assert.deepEqual(await notice(51), []);
  assert.match((await notice(52)).join(), /over 90% full/);
});

test('deletion and starts without message IDs discard old context evidence', async (t) => {
  for (const [label, type, data] of [
    ['deletion', 'session.deleted', {}],
    ['missing ID', 'session.step.started', {}],
    ['empty ID', 'session.step.started', { assistantMessageID: '' }],
  ]) {
    await t.test(label, async (t) => {
      const f = await start(t, { changelog: false });
      const sessionID = 'ses_1';
      const event = { sessionID, assistantMessageID: 'old' };
      await f.emit('session.step.started', { ...event, model: { providerID: 'loopback', id: 'fixture-model' } });
      await f.emit(type, { sessionID, ...data });
      await f.emit('session.step.ended', { ...event, tokens: { input: 95000, cache: { read: 0, write: 0 } } });
      assert.deepEqual(await f.after(), []);
      assert.ok(f.subscribed.includes(type));
    });
  }
});

test('short steps and model switches use the starting model window for context advice', async (t) => {
  const model = (id) => ({ providerID: 'loopback', id });
  const f = await start(t, { changelog: false, models: [
    { ...model('fixture-model'), limit: { context: 100000 } },
    { ...model('larger'), limit: { context: 200000 } },
    { ...model('smaller'), limit: { context: 50000 } },
  ] });
  await f.step(95000, { output: 1 });
  assert.match((await f.after()).join(), /over 90% full/);
  for (const input of [179000, 180000, 95000]) {
    await f.step(input, { model: model('larger'), output: 1 });
    assert.deepEqual(await f.after(), []);
  }
  await f.step(44999, { model: model('smaller'), output: 1 });
  assert.deepEqual(await f.after(), []);
  await f.step(45000, { model: model('smaller'), output: 1 });
  assert.match((await f.after()).join(), /over 90% full/);
});

test('re-arming context advice preserves other queued notices', async (t) => {
  for (const compaction of [false, true]) {
    const f = await start(t, { options: { env: { PATH: '/not-allowed' } } });
    await f.after('read', {}, { codemode: true });
    await f.step(90000);
    if (compaction) await f.emit('session.compaction.ended', { sessionID: 'ses_1' });
    else await f.step(80000);
    const notices = [...await f.after(), ...await f.after()];
    assert.deepEqual(notices, ['nitm: plugin option `env` ignored PATH: not allowed.', ORIENT]);
    await f.step(90000);
    assert.match((await f.after()).join(), /over 90% full/);
  }
});

test('a plugin reload still starts a fresh in-memory context advice latch', async (t) => {
  const f = await start(t, { changelog: false });
  await f.step(90000);
  assert.match((await f.after()).join(), /over 90% full/);
  await f.reload();
  assert.deepEqual(await f.after(), [], 'reload alone does not replay a warning');
  await f.step(90000);
  assert.match((await f.after()).join(), /over 90% full/);
  await f.step(90000);
  assert.deepEqual(await f.after(), []);
});

test('15.8 native help stays quiet without using up later advice eligibility', async (t) => {
  const options = { nativeAssist: true };
  const helped = await start(t, { changelog: false, options });
  await helped.step(95000);
  assert.deepEqual(await helped.after(), []);
  options.nativeAssist = false;
  await helped.step(95000);
  assert.match((await helped.after()).join(), /over 90% full/);

  for (const outcome of ['failed', 'ended']) {
    const compacting = await start(t, { changelog: false });
    await compacting.emit('session.compaction.started', { sessionID: 'ses_1', reason: 'auto' });
    await compacting.step(95000);
    assert.deepEqual(await compacting.after(), []);
    await compacting.emit(`session.compaction.${outcome}`, { sessionID: 'ses_1', reason: 'auto' });
    await compacting.step(95000);
    assert.match((await compacting.after()).join(), /over 90% full/);
  }
});

test('only a completed compaction restores the pointer', async (t) => {
  const f = await start(t, { bound: true });
  await f.after();
  await f.after();
  await f.emit('session.compaction.started', { sessionID: 'ses_1', reason: 'manual' });
  await f.emit('session.compaction.failed', { sessionID: 'ses_1', reason: 'manual', error: { type: 'compaction.failed' } });
  assert.deepEqual(await f.after(), []);
  await f.emit('session.compaction.ended', { sessionID: 'ses_1', reason: 'manual', text: 'summary' });
  assert.match((await f.after()).join(), /job 001-demo is bound/);
  assert.deepEqual(await f.after(), []);

  const unbound = await start(t);
  await unbound.after();
  await unbound.emit('session.compaction.ended', { sessionID: 'ses_1' });
  assert.deepEqual(await unbound.after(), [ORIENT]);
});

test('a fork of a bound session is told it is not bound', async (t) => {
  const f = await start(t, { bound: true, changelog: false });
  f.session('ses_fork', { fork: { sessionID: 'ses_1' } });
  await f.emit('session.forked', { sessionID: 'ses_fork', parentID: 'ses_1' });
  assert.match((await f.after('read', {}, { sessionID: 'ses_fork' })).join(), /fork is not bound to job 001-demo/);
  assert.equal(f.storage.has('binding/ses_fork'), false);
});

test('drained pointer queues are deleted and waiting ones are bounded', async () => {
  const { createEffects } = await load('sink.mjs');
  const { createSessions } = await load('opencode-adapter.mjs');
  const ctx = { options: {}, location: { directory: '/' }, session: { get: async () => undefined }, storage: { get: async () => ({ job: 'j', incarnation: 'i' }) } };
  const effects = createEffects({ ctx, sessions: createSessions(ctx) });
  await effects.start('ses_1');
  assert.equal(effects.queued(), 1);
  effects.after({ tool: 'read', sessionID: 'ses_1', status: 'completed', result: { content: [] } });
  assert.equal(effects.queued(), 0);
  for (let i = 0; i < 400; i++) await effects.start(`idle_${i}`);
  assert.equal(effects.queued(), 256);
});

test('a stalled skill store holds nothing up', async (t) => {
  const f = await start(t);
  f.ctx.storage.get = () => new Promise(() => {});
  const began = Date.now();
  await f.after('skill', { id: 'a' });
  assert.ok(Date.now() - began < 200);
});

// ---- answers from the local Factory app ----------------------------------

// Stands in for the engine. `claim`, `own` and `settle` answer `factory delivery`
// (a value or a function of the request), `session` the live-session report.
function fakeEngine() {
  const held = [];
  const engine = { claim: { status: 'none' }, own: { status: 'owner' }, settle: undefined, session: { outcome: 'ok' }, gate: { decision: 'allow' }, calls: [], fail: false, hold: false };
  const sent = (op) => engine.calls.filter((c) => c.args[1] === 'delivery' && c.request.op === op);
  engine.claims = () => sent('claim');
  // The pause before the nth claim: a lower bound a loaded machine cannot break.
  engine.gap = (n) => engine.claims()[n].at - engine.claims()[n - 1].at;
  engine.owns = () => sent('own');
  engine.confirms = () => sent('confirm');
  engine.releases = () => sent('release');
  engine.reports = () => engine.calls.filter((c) => c.args[1] === 'session').map((c) => c.request.bound);
  engine.release = () => {
    engine.hold = false;
    held.splice(0).forEach((answer) => answer());
  };
  const answerFor = (args, request) => {
    if (args[1] === 'session') return engine.session;
    if (args[1] !== 'delivery') return engine.gate;
    const value = request.op === 'claim' ? engine.claim : request.op === 'own' ? engine.own
      : engine.settle ?? { status: request.op === 'confirm' ? 'confirmed' : 'released' };
    if (request.op === 'bind' && !engine.bind) engine.bound?.(request.session);
    if (request.op === 'bind') return engine.bind ?? { outcome: 'ok', status: 'bound' };
    if (request.op === 'number') return { outcome: 'ok', number: 5 };
    // The engine names the job it decided for; by default the one asked about.
    return { outcome: 'ok', job: request.job, incarnation: request.incarnation, ...(typeof value === 'function' ? value(request) : value) };
  };
  engine.spawn = (file, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    child.stdin = Object.assign(new EventEmitter(), {
      end: (input) => {
        const call = { args, cwd: options.cwd, request: input && JSON.parse(input), at: Date.now() };
        if (args[0] === 'analytics') {
          queueMicrotask(() => {
            child.stdout.emit('data', Buffer.from('{"schemaVersion":1,"enabled":false,"generation":""}'));
            child.emit('close', 0);
          });
          return;
        }
        engine.calls.push(call);
        engine.onCall?.(args, call.request);
        if (call.request?.op === 'own' && engine.ownFault) {
          const fault = engine.ownFault;
          engine.ownFault = undefined;
          const killed = () => queueMicrotask(() => child.emit('close', null, 'SIGKILL'));
          if (fault === 'hang') child.kill = killed;
          else if (fault === 'SIGKILL') killed();
          else queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn failed'), { code: fault })));
          return;
        }
        const value = answerFor(args, call.request);
        const reply = typeof value.raw === 'string' ? value.raw : JSON.stringify({ schemaVersion: 1, ...value });
        const answer = () => setImmediate(() => {
          if (!engine.fail) child.stdout.emit('data', Buffer.from(reply));
          child.emit('close', engine.fail ? 1 : 0);
        });
        if (engine.hold || (engine.holdReports && args[1] === 'session')) held.push(answer);
        else answer();
      },
    });
    return child;
  };
  return engine;
}

// One OpenCode server's shared state; `boot` is a plugin instance on it.
async function server(t, { info = {}, bound = true } = {}) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-answers-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.git'));
  fs.mkdirSync(path.join(repo, 'factory/jobs/001-demo'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'factory/jobs/001-demo/job.json'), '{}');
  const sessions = new Map();
  const session = (id, extra = {}) => sessions.set(id, { id, location: { directory: repo }, outcome: 'succeeded', time: { busy: 1, idle: 2 }, ...extra });
  session('ses_1', info);
  const storage = new Map(bound ? [['binding/ses_1', { job: '001-demo', incarnation: 'i1', last: 0 }]] : []);
  // The engine's own record of the job a session works on.
  const sum = (text) => require('node:crypto').createHash('sha256').update(text).digest('hex');
  const bind = (id, root = repo) => fs.mkdirSync(path.join(repo, 'cfg/nitm/factory', `${sum(path.join(root, '.git'))}.delivery/bound`, sum(id).slice(0, 32)), { recursive: true, mode: 0o700 });
  if (bound) bind('ses_1');
  const seen = { gets: [], rejects: 0, hangs: 0, throws: 0 };
  const sends = [];
  const engine = fakeEngine();
  engine.bound = bind;
  const boot = async (options = {}) => {
    let push = () => {};
    const hooks = {};
    const hook = (domain) => async (name, fn) => {
      hooks[`${domain} ${name}`] = fn;
      return { dispose: () => seen.unregister?.(domain, name) };
    };
    const { createPlugin } = await load('server.js');
    const dispose = await createPlugin({ engine: () => ({ file: '/engine' }), spawn: engine.spawn, pollMs: 5, configDir: path.join(repo, 'cfg'), ...options }).setup({
      location: { directory: repo },
      options: {},
      tool: { hook: hook('tool') },
      shell: { hook: hook('shell') },
      session: {
        get: async ({ sessionID }) => (seen.gets.push(sessionID), sessions.get(sessionID)),
        synthetic: (input) => {
          sends.push(input);
          if (seen.throws-- > 0) throw new Error('never sent');
          seen.admit?.(input);
          return (async () => {
            if (seen.rejects-- > 0) throw new Error('response lost');
            if (seen.hangs-- > 0) await new Promise(() => {});
          })();
        },
      },
      storage: {
        get: async (key) => {
          if (seen.cannotRead?.(key)) throw new Error('unreadable');
          if (seen.missingRead?.(key)) return undefined;
          if (seen.removeBeforeRead === key) { storage.delete(key); return null; }
          return storage.get(key);
        },
        set: async (key, value) => {
          if (seen.cannotWrite && await seen.cannotWrite(key)) throw new Error('unwritable');
          storage.set(key, value);
          seen.stored?.(key);
        },
        remove: async (key) => { seen.removing?.(key); storage.delete(key); seen.removed?.(key); },
        scan: async ({ prefix, after }) => {
          const keys = [...storage.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort();
          const size = seen.pageSize ?? keys.length;
          return { entries: keys.slice(0, size).map((key) => ({ key })), next: keys.length > size ? keys[size - 1] : undefined };
        },
      },
      model: { list: async () => [] },
      event: { subscribe: () => (async function* () { for (;;) yield await new Promise((resolve) => { push = resolve; }); })() },
    });
    t.after(dispose);
    await wait();
    return {
      dispose, hooks,
      end: async (outcome = 'succeeded', { sessionID = 'ses_1', reason = 'user' } = {}) => {
        const found = sessions.get(sessionID);
        if (found) found.outcome = outcome;
        push({ id: 'e', type: `session.execution.${outcome}`, data: { sessionID, reason } });
        await wait();
      },
      started: async () => { push({ id: 's', type: 'session.execution.started', data: { sessionID: 'ses_1' } }); await wait(); },
      // A transition receipt that published `decisionID`.
      receipt: async (sessionID, decisionID, command = 'nitm factory transition') => {
        const output = JSON.stringify({ schemaVersion: 1, outcome: 'ok', job: { id: '001-demo', incarnation: 'i1', revision: 'r' }, decision: { decisionID, status: 'pending' } });
        const call = { tool: 'shell', input: { command }, sessionID, id: 'c' };
        await hooks['tool execute.before'](call);
        await hooks['tool execute.after']({
          ...call, status: 'completed',
          result: { output: { exitCode: 0, output }, content: [] },
        });
        await wait();
      },
    };
  };
  return { repo, engine, storage, bind, sends, session, sessions, seen, boot };
}

const wait = () => new Promise((resolve) => setTimeout(resolve, 40));
// For what must happen: a loaded machine can need more than one wait.
const until = async (done) => { for (let i = 0; i < 100 && !done(); i++) await wait(); };
const ID1 = `msg_nitm${'1'.repeat(32)}`;
const PENDING = { status: 'pending' };
// `factory delivery` claim replies (internal/engine/delivery.go).
const granted = (extra = {}, answer = {}) => () => ({
  status: 'granted', job: '001-demo', incarnation: 'i1', decisionID: 'd1', deliveryID: ID1,
  leaseUntil: new Date(Date.now() + 30_000).toISOString(),
  answer: { source: 'user', decisionID: 'd1', kind: 'plan_confirmation', outcome: 'recorded', selected: ['approve'], feedback: 'SECRET FEEDBACK', ...answer },
  ...extra,
});
// Grants once, as the engine does for a delivery that is then confirmed.
const once = (reply = granted()) => {
  let done = false;
  return (request) => {
    if (done) return { status: 'none' };
    done = true;
    return reply(request);
  };
};
const RETRY_ANSWER = { kind: 'stuck', selected: ['retry'] };

test('a publish is owned, and its app answer continues the idle session once', async (t) => {
  const s = await server(t);
  const plugin = await s.boot();
  s.engine.claim = PENDING;
  await plugin.receipt('ses_1', 'd1');
  assert.deepEqual(s.engine.owns().map((c) => c.request),
    [{ schemaVersion: 1, op: 'own', job: '001-demo', incarnation: 'i1', decisionID: 'd1', session: 'ses_1' }]);
  await plugin.end();
  await until(() => s.engine.claims().length >= 3);
  assert.deepEqual(s.engine.claims().at(-1).request,
    { schemaVersion: 1, op: 'claim', session: 'ses_1', job: '001-demo', incarnation: 'i1', last: 5 });
  assert.equal(s.engine.claims().at(-1).cwd, s.repo);
  assert.deepEqual(s.engine.reports(), [true], 'reported once, not on every poll');
  s.engine.claim = once();
  await until(() => s.engine.confirms().length);
  assert.deepEqual(s.sends.map((x) => [x.id, x.sessionID, x.delivery]), [[ID1, 'ses_1', 'queue']]);
  assert.match(s.sends[0].text, /001-demo.*factory start 001-demo/);
  assert.doesNotMatch(JSON.stringify(s.sends[0]), /SECRET|approve/);
  assert.deepEqual(s.engine.confirms()[0].request, { schemaVersion: 1, op: 'confirm', session: 'ses_1', deliveryID: ID1 });
  await until(() => s.engine.reports().at(-1) === false);
  assert.deepEqual(s.engine.reports(), [true, true, false], 'checked once more before the send, then no longer waiting');
  const calls = s.engine.calls.length;
  await wait();
  assert.equal(s.engine.calls.length, calls, 'no polling after the send');
  await plugin.end();
  assert.equal(s.sends.length, 1);
  assert.deepEqual([...s.storage.keys()], ['binding/ses_1'], 'nothing about delivery is stored');
});

test('nothing pending means no polling; a restarted server asks once per bound session', async (t) => {
  const s = await server(t);
  const first = await s.boot();
  assert.equal(s.engine.claims().length, 1);
  await first.end();
  const calls = s.engine.calls.length;
  await wait();
  assert.equal(s.engine.calls.length, calls);
  await first.dispose();
  s.engine.claim = once();
  await s.boot();
  await until(() => s.sends.length);
  assert.equal(s.sends.length, 1, 'an answer given while it was closed arrives');
});

test('an answer that is not whole never continues the session', async (t) => {
  const cases = {
    'no job at all': { job: undefined, incarnation: undefined },
    'no decision': { decisionID: undefined },
    'no delivery ID': { deliveryID: undefined },
    'a made-up delivery ID': { deliveryID: 'msg_other' },
    'no lease': { leaseUntil: undefined },
    'a lease already over': { leaseUntil: '2000-01-01T00:00:00Z' },
    'no answer': { answer: undefined },
    'the answer to another decision': { answer: { decisionID: 'd2', kind: 'stuck' } },
    'not ok': { outcome: 'failure' },
    'unknown status': { status: 'delivered' },
  };
  for (const [name, extra] of Object.entries(cases)) {
    const s = await server(t);
    s.engine.claim = granted(extra);
    const plugin = await s.boot();
    await plugin.end();
    await until(() => s.engine.claims().length >= 3);
    assert.equal(s.sends.length, 0, name);
    assert.equal(s.engine.confirms().length, 0, name);
    assert.ok(s.engine.claims().length >= 3, `${name}: tried again later`);
    await plugin.dispose();
  }
});

test('an unclear result is retried ever more slowly and never given up', async (t) => {
  const cases = {
    'no output': (e) => { e.fail = true; e.claim = PENDING; },
    'not JSON': (e) => { e.claim = { raw: 'oops' }; },
    refused: (e) => { e.claim = { outcome: 'refused', code: 'job_not_found' }; },
    failure: (e) => { e.claim = { outcome: 'failure', code: 'unavailable' }; },
  };
  for (const [name, breakIt] of Object.entries(cases)) {
    const s = await server(t);
    const plugin = await s.boot({ pollMs: 2 });
    breakIt(s.engine);
    const base = s.engine.claims().length;
    await plugin.end();
    await until(() => s.engine.claims().length >= base + 8);
    assert.ok(s.engine.gap(base + 7) >= 50, `${name}: ${s.engine.gap(base + 7)} ms`); // 64 nominal or more
    s.engine.fail = false;
    s.engine.claim = once();
    await until(() => s.sends.length);
    assert.equal(s.sends.length, 1, name);
    await plugin.dispose();
  }
});

test('an own that fails is repeated until the engine takes it', async (t) => {
  const s = await server(t);
  const plugin = await s.boot();
  s.engine.claim = PENDING;
  s.engine.own = { outcome: 'failure', code: 'unavailable' };
  await plugin.receipt('ses_1', 'd1');
  await plugin.end();
  await until(() => s.engine.owns().length >= 3);
  assert.ok(s.engine.owns().length >= 3);
  let taken = 0;
  s.engine.own = () => (taken++, { status: 'owner' });
  await until(() => taken);
  const claims = s.engine.claims().length;
  await until(() => s.engine.claims().length >= claims + 3);
  assert.equal(taken, 1, 'owned once, then only claims');
});

test('the ownership poll retries without waiting for the root session to become idle', async (t) => {
  for (const time of [{ busy: 1, idle: 2 }, { busy: 3, idle: 2 }]) {
    const s = await server(t, { info: { time } });
    const plugin = await s.boot();
    let attempts = 0;
    s.engine.own = () => ++attempts === 1 ? { outcome: 'failure', code: 'unavailable' } : { status: 'owner' };
    await plugin.receipt('ses_1', 'd1');
    await until(() => !s.storage.has('own/d1'));
    assert.equal(attempts, 2, `ownership attempts with busy=${time.busy}, idle=${time.idle}`);
    assert.equal(s.storage.has('own/d1'), false);
    assert.equal(s.sends.length, 0);
    await plugin.dispose();
  }
});

test('idle ownership retries an ambiguous first engine result', async (t) => {
  for (const fault of ['hang', 'SIGKILL', 'EAGAIN', 'ENOENT', 'truncated JSON', 'incomplete reply']) {
    await t.test(fault, async (t) => {
      const s = await server(t);
      const plugin = await s.boot({ timeoutMs: 100 });
      if (fault === 'truncated JSON') s.engine.own = () => s.engine.owns().length === 1 ? { raw: '{"schemaVersion":1,' } : { status: 'owner' };
      else if (fault === 'incomplete reply') s.engine.own = () => s.engine.owns().length === 1 ? {} : { status: 'owner' };
      else s.engine.ownFault = fault;
      await plugin.receipt('ses_1', 'd1');
      await until(() => !s.storage.has('own/d1'));
      assert.equal(s.engine.owns().length, 2);
      assert.equal(s.storage.has('own/d1'), false);
    });
  }
});

test('idle ownership retries if the engine lookup promise rejects', async (t) => {
  const s = await server(t);
  s.storage.set('own/d1', { cwd: s.repo, job: '001-demo', incarnation: 'i1', decisionID: 'd1', publisher: 'ses_1' });
  let lookups = 0;
  await s.boot({ engine: async () => {
    if (++lookups === 1) throw new Error('temporary lookup failure');
    return { file: '/engine' };
  } });
  await until(() => s.engine.owns().length > 0);
  assert.equal(lookups, 2);
  assert.equal(s.engine.owns().length, 1);
});

test('idle ownership retries a rejected poll', async (t) => {
  const s = await server(t);
  const { createAnswers } = await load('sink.mjs');
  const question = { cwd: s.repo, job: '001-demo', incarnation: 'i1', decisionID: 'd1', publisher: 'ses_1' };
  let probes = 0;
  let attempts = 0;
  const answers = createAnswers({
    ctx: { location: { directory: s.repo }, storage: { get: async () => question, remove: async () => {} } },
    sessions: { info: async () => ({}), couldBeBound: async () => {
      if (++probes === 1) throw new Error('temporary poll failure');
      return null;
    } },
    call: async () => ++attempts === 1 ? null : { outcome: 'ok', status: 'owner' },
    pollMs: 5,
  });
  t.after(() => answers.dispose());
  await answers.unowned(question);
  await until(() => attempts === 2);
  assert.equal(attempts, 2);
});

test('idle ownership retries an apparent storage miss on live handoff and restore', async (t) => {
  for (const restore of [false, true]) {
    const s = await server(t);
    if (restore) s.storage.set('own/d1', { cwd: s.repo, job: '001-demo', incarnation: 'i1', decisionID: 'd1', publisher: 'ses_1' });
    let reads = 0;
    const missAt = restore ? 2 : 1; // On restore the audit reads the question first.
    s.seen.missingRead = (key) => key === 'own/d1' && ++reads === missAt;
    const plugin = await s.boot();
    if (!restore) await plugin.receipt('ses_1', 'd1');
    await until(() => s.engine.owns().length > 0);
    assert.ok(reads > missAt);
    assert.equal(s.engine.owns().length, 1, restore ? 'restore' : 'live handoff');
  }
});

test('a deploy question survives a transient storage write failure without binding', async (t) => {
  const s = await server(t);
  const plugin = await s.boot();
  let writes = 0;
  s.seen.cannotWrite = (key) => key === 'own/d1' && ++writes === 1;
  await plugin.receipt('ses_1', 'd1', 'nitm factory deploy-log');
  await until(() => s.engine.owns().length > 0);
  assert.equal(writes, 2);
  assert.equal(s.engine.owns().length, 1);
  assert.equal(s.engine.calls.some((c) => c.request?.op === 'bind'), false);
});

// The host may have taken a message whose reply never came.
test('a send with no reply is not given back; the same ID is sent again', async (t) => {
  const s = await server(t);
  s.seen.hangs = 1;
  s.engine.claim = granted();
  s.engine.onCall = (args, request) => { if (request?.op === 'confirm') s.engine.claim = { status: 'none' }; };
  const plugin = await s.boot({ pollMs: 2, sendMs: 20 });
  await plugin.end();
  await until(() => s.engine.confirms().length);
  assert.equal(s.sends.length, 2);
  assert.equal(new Set(s.sends.map((x) => x.id)).size, 1);
  assert.equal(s.engine.releases().length, 0);
});

test('a child\'s publish wakes its idle root without a root completion event', async (t) => {
  const s = await server(t);
  s.session('ses_child', { parentID: 'ses_1' });
  const ready = once();
  s.engine.claim = (request) => s.engine.owns().some(({ request: own }) => own.session === request.session)
    ? ready(request) : { status: 'none' };
  const plugin = await s.boot();
  await plugin.receipt('ses_child', 'd1');
  await plugin.end('succeeded', { sessionID: 'ses_child' });
  await until(() => s.engine.confirms().length > 0);
  assert.deepEqual(s.engine.owns().map((c) => c.request.session), ['ses_1']);
  assert.deepEqual(s.sends.map(({ sessionID, id }) => [sessionID, id]), [['ses_1', ID1]]);
});

test('a question not yet owned survives a restart, until the engine answers for it', async (t) => {
  const s = await server(t);
  const first = await s.boot();
  s.engine.claim = PENDING;
  s.engine.own = { outcome: 'failure', code: 'unavailable' };
  s.session('ses_1', { time: { busy: 3, idle: 2 } });
  await first.receipt('ses_1', 'd1');
  await until(() => s.engine.owns().length);
  await first.dispose();
  await wait(); // nothing of the first server is left running
  s.session('ses_1');
  const before = s.engine.owns().length;
  s.engine.own = { status: 'owner' };
  // Owned by the restarted server, without any event; then its answer arrives.
  const second = await s.boot();
  await until(() => s.engine.owns().length > before);
  assert.deepEqual(s.engine.owns().at(-1).request, s.engine.owns()[0].request);
  s.engine.claim = once();
  await until(() => s.sends.length);
  assert.equal(s.sends.length, 1);
  assert.deepEqual([...s.storage.keys()], ['binding/ses_1'], 'forgotten once the engine has it');
  await second.dispose();
});

test('a published question completed during hook teardown reaches its publisher after restart', async (t) => {
  const s = await server(t);
  const first = await s.boot();
  const call = { tool: 'shell', input: { command: 'nitm factory transition' }, sessionID: 'ses_1', id: 'call' };
  const completed = (decisionID) => ({ ...call, status: 'completed', result: { content: [], output: { exitCode: 0,
    output: JSON.stringify({ schemaVersion: 1, outcome: 'ok', job: { id: '001-demo', incarnation: 'i1' },
      decision: { decisionID, status: 'pending' } }) } } });
  await first.hooks['tool execute.before'](call);
  let unregistering, release;
  const entered = new Promise((resolve) => { unregistering = resolve; });
  const teardown = new Promise((resolve) => { release = resolve; });
  s.seen.unregister = async (domain, name) => {
    if (domain === 'tool' && name === 'execute.after') {
      unregistering();
      await teardown;
    }
  };
  const stopping = first.dispose();
  try {
    await entered;
    // The engine has published this question, but the shell receipt arrives during unregister.
    await first.hooks['tool execute.after'](completed('d1'));
    assert.equal(s.engine.owns().length, 0, 'the closing plugin does not try to deliver');
    assert.ok(s.storage.has('own/d1') || [...s.storage.values()].some((entry) => entry.question?.decisionID === 'd1'));
  } finally {
    release();
    await stopping;
  }
  await first.hooks['tool execute.after'](completed('d2'));
  s.session('ses_other');
  s.storage.set('binding/ses_other', s.storage.get('binding/ses_1'));
  const ready = once();
  s.engine.claim = (request) => s.engine.owns().some(({ request: own }) => own.session === request.session)
    ? ready(request) : { status: 'none' };
  const restarted = await s.boot();
  await until(() => s.engine.confirms().length > 0);
  await restarted.end();
  assert.deepEqual(s.engine.owns().map(({ request }) => [request.decisionID, request.session]), [['d1', 'ses_1']]);
  assert.deepEqual(s.sends.map(({ sessionID, id }) => [sessionID, id]), [['ses_1', ID1]]);
});

test('shutdown retries a failed deploy handoff once', async (t) => {
  for (const hangs of [false, true]) {
    await t.test(hangs ? 'retry hangs' : 'retry succeeds', { timeout: 3000 }, async (t) => {
      const s = await server(t);
      const plugin = await s.boot();
      let writes = 0;
      s.seen.cannotWrite = (key) => {
        if (key !== 'own/d1') return false;
        if (++writes === 1) return true;
        return hangs ? new Promise(() => {}) : false;
      };
      s.seen.unregister = async (domain, name) => {
        if (domain !== 'tool' || name !== 'execute.after') return;
        await plugin.receipt('ses_1', 'd1', 'nitm factory deploy-log');
      };
      await plugin.dispose();
      assert.equal(writes, 2);
      assert.equal(s.storage.has('own/d1'), !hangs);
      assert.equal(s.engine.owns().length, 0);
    });
  }
});

test('an acknowledged owner or permanent refusal is not repeated', async (t) => {
  const refusals = ['no_such_decision', 'job_not_found', 'superseded', 'job_archived', 'unbound']
    .map((code) => ({ outcome: 'refused', code }));
  for (const reply of [{ status: 'owned' }, ...refusals]) {
    const s = await server(t);
    const plugin = await s.boot({ pollMs: 2 });
    s.engine.claim = PENDING;
    s.engine.own = reply;
    await plugin.receipt('ses_1', 'd1');
    await plugin.end();
    await until(() => s.engine.claims().length >= 5);
    assert.equal(s.engine.owns().length, 1, reply.code ?? reply.status);
    await plugin.dispose();
  }
});

test('a send that never left gives the delivery back and tries again with the same ID', async (t) => {
  const s = await server(t);
  s.seen.throws = 2;
  s.engine.claim = granted();
  s.engine.onCall = (args, request) => { if (request?.op === 'confirm') s.engine.claim = { status: 'none' }; };
  const plugin = await s.boot({ pollMs: 2 });
  await plugin.end();
  await until(() => s.engine.confirms().length);
  assert.equal(s.sends.length, 3);
  assert.equal(new Set(s.sends.map((x) => x.id)).size, 1);
  assert.equal(s.engine.releases().length, 2);
  assert.equal(s.engine.confirms().length, 1);
});

// OpenCode does more work after admitting a message, and any of it can fail.
test('a send the host rejects may have arrived: it is not given back', async (t) => {
  const s = await server(t);
  s.seen.rejects = 1;
  s.engine.claim = granted();
  s.engine.onCall = (args, request) => { if (request?.op === 'confirm') s.engine.claim = { status: 'none' }; };
  const plugin = await s.boot({ pollMs: 2 });
  await plugin.end();
  await until(() => s.engine.confirms().length);
  assert.equal(s.sends.length, 2);
  assert.equal(new Set(s.sends.map((x) => x.id)).size, 1);
  assert.equal(s.engine.releases().length, 0);
});

test('a session another window moved to another job is claimed for that job', async (t) => {
  const s = await server(t);
  s.engine.claim = PENDING;
  const plugin = await s.boot({ pollMs: 2 });
  await plugin.end();
  s.storage.set('binding/ses_1', { job: '002-next', incarnation: 'i2', last: 9 });
  const before = s.engine.claims().length;
  await plugin.end();
  await until(() => s.engine.claims().length > before + 1);
  assert.equal(s.engine.claims().at(-1).request.job, '002-next');
});

test('a session moved between the claim and the send is not sent to', async (t) => {
  const s = await server(t);
  s.engine.claim = once();
  s.engine.session = { outcome: 'refused', code: 'not_bound' }; // asked right before the send
  const plugin = await s.boot({ pollMs: 2 });
  await plugin.end();
  await until(() => s.engine.releases().length);
  assert.equal(s.sends.length, 0);
  assert.equal(s.engine.releases().length, 1);
});

test('a session moved to another project in the last lookup does not get the old project answer', async (t) => {
  const s = await server(t);
  const plugin = await s.boot();
  s.engine.claim = once(granted());
  s.engine.onCall = (_, request) => {
    if (request?.op === 'claim') s.session('ses_1', { location: { directory: '/another/project' } });
  };
  await plugin.end();
  await until(() => s.engine.releases().length || s.sends.length);
  assert.equal(s.sends.length, 0);
  assert.equal(s.engine.releases().length, 1);
});

test('a switch another window finishes during the last look at the session stops the send', async (t) => {
  const s = await server(t);
  s.engine.claim = once();
  const { get } = s.sessions;
  let granted = false, moved = false;
  s.engine.onCall = (args, request) => {
    if (request?.op === 'claim') granted = true;
    if (args[1] === 'session' && request.bound) s.engine.session = moved ? { outcome: 'refused', code: 'not_bound' } : { outcome: 'ok' };
  };
  // The look at the session comes back only after the other window is done.
  s.sessions.get = (id) => { if (granted) moved = true; return get.call(s.sessions, id); };
  const plugin = await s.boot({ pollMs: 2 });
  await plugin.end();
  await until(() => s.engine.releases().length || s.sends.length);
  assert.equal(s.sends.length, 0);
  assert.equal(s.engine.releases().length, 1);
  await plugin.dispose();
});

test('a child cannot give its root a job the root does not work on', async (t) => {
  const s = await server(t);
  s.storage.set('binding/ses_1', { job: '002-next', incarnation: 'i2', last: 9 });
  s.session('ses_child', { parentID: 'ses_1' });
  s.engine.claim = PENDING;
  s.engine.own = { outcome: 'refused', code: 'not_bound' };
  const plugin = await s.boot({ pollMs: 2 });
  await plugin.receipt('ses_child', 'd1');
  await plugin.end();
  await until(() => s.engine.claims().length >= 3);
  const owns = s.engine.owns();
  assert.ok(owns.length && owns.every((c) => c.request.session === 'ses_1' && c.request.forChild && c.request.last === undefined),
    'the child\'s receipt is not passed off as the root\'s');
  const asked = owns.length;
  await until(() => s.engine.claims().length >= 6);
  assert.equal(s.engine.owns().length, asked, 'a refusal is final');
});

test('nothing is asked for unbound, child, archived, reverted, running or foreign sessions', async (t) => {
  const cases = {
    child: { info: { parentID: 'ses_0' } },
    archived: { info: { time: { busy: 1, idle: 2, archived: 3 } } },
    reverted: { info: { revert: { messageID: 'msg_1' } } },
    running: { info: { time: { busy: 3, idle: 2 } } },
    'another project': { info: { location: { directory: '/elsewhere' } } },
    unbound: { bound: false },
  };
  for (const [name, options] of Object.entries(cases)) {
    const s = await server(t, options);
    s.engine.claim = granted();
    const plugin = await s.boot();
    await plugin.end();
    assert.deepEqual([s.engine.calls.length, s.sends.length], [0, 0], name);
    await plugin.dispose();
  }
});

test('a session that changes between the claim and the send is not sent to', async (t) => {
  const cases = {
    'a run starts': async (s, plugin) => { s.session('ses_1', { time: { busy: 5, idle: 2 } }); await plugin.started(); },
    'it is busy, not yet announced': (s) => { s.session('ses_1', { time: { busy: 5, idle: 2 } }); },
    'it is interrupted': (s) => { s.session('ses_1', { outcome: 'interrupted' }); },
    'it is archived': (s) => { s.session('ses_1', { time: { busy: 1, idle: 2, archived: 3 } }); },
    'it is reverted': (s) => { s.session('ses_1', { revert: { messageID: 'msg_1' } }); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const s = await server(t);
    const plugin = await s.boot();
    s.engine.claim = granted();
    let changed = false;
    s.engine.onCall = (args, request) => {
      if (request?.op !== 'claim' || changed) return;
      changed = true;
      void change(s, plugin);
    };
    await plugin.end();
    await until(() => s.engine.releases().length);
    assert.equal(s.sends.length, 0, name);
    assert.ok(s.engine.releases().length, `${name}: given back`);
    await plugin.dispose();
  }
});

test('after an interruption only a stuck retry may continue', async (t) => {
  const s = await server(t);
  const plugin = await s.boot();
  s.engine.claim = granted(); // an ordinary answer, whatever the engine was asked
  await plugin.end('interrupted');
  await until(() => s.engine.releases().length);
  assert.equal(s.engine.claims().at(-1).request.afterInterrupt, true);
  assert.equal(s.sends.length, 0);
  s.engine.claim = once(granted({}, RETRY_ANSWER));
  await until(() => s.sends.length);
  assert.equal(s.sends.length, 1);
});

test('a shutdown interruption is not treated as a run ending; a new run pauses polling', async (t) => {
  const s = await server(t);
  const plugin = await s.boot();
  s.engine.claim = PENDING;
  const before = s.engine.claims().length;
  await plugin.end('interrupted', { reason: 'shutdown' });
  assert.equal(s.engine.claims().length, before);
  await plugin.end();
  s.session('ses_1', { time: { busy: 5, idle: 2 } });
  await plugin.started();
  const calls = s.engine.claims().length;
  await wait();
  assert.equal(s.engine.claims().length, calls);
});

test('finished runs of unbound and foreign sessions cost no engine run and leave nothing behind', async (t) => {
  const s = await server(t);
  const plugin = await s.boot();
  for (let i = 0; i < 3; i++) await plugin.end('succeeded', { sessionID: 'ses_unbound' });
  assert.deepEqual(s.seen.gets.filter((id) => id === 'ses_unbound'), []);

  const { createAnswers } = await load('sink.mjs');
  const { createSessions } = await load('opencode-adapter.mjs');
  let lookups = 0, engineRuns = 0;
  s.bind('ses_far');
  const ctx = {
    location: { directory: s.repo },
    session: { get: async () => (lookups++, { location: { directory: '/elsewhere' } }) },
    storage: {
      get: async (key) => key === 'binding/ses_far' ? { job: '001-demo', incarnation: 'i1' } : undefined,
      scan: async () => ({ entries: [] }),
    },
  };
  const answers = createAnswers({ ctx, sessions: createSessions(ctx, { configDir: path.join(s.repo, 'cfg') }), call: async () => { engineRuns++; } });
  for (const sessionID of [...Array.from({ length: 50 }, (_, i) => `ses_free_${i}`), ...Array(5).fill('ses_far')]) {
    await answers.event({ type: 'session.execution.started', data: { sessionID } });
    await answers.event({ type: 'session.execution.succeeded', data: { sessionID } });
  }
  // A bound session elsewhere is read each time (it may have moved), at no engine cost.
  assert.deepEqual([lookups, engineRuns, answers.tracked()], [5, 0, 0]);
});

test('the live-session report follows what is pending', async (t) => {
  const cases = {
    'nothing left': (s) => { s.engine.claim = { status: 'none' }; },
    delivered: (s) => { s.engine.claim = once(); },
    archived: (s) => { s.session('ses_1', { time: { busy: 1, idle: 2, archived: 3 } }); },
    gone: (s) => { s.sessions.delete('ses_1'); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const s = await server(t);
    s.engine.claim = PENDING;
    const plugin = await s.boot();
    await until(() => s.engine.reports().length);
    assert.deepEqual(s.engine.reports(), [true], name);
    change(s);
    await until(() => s.engine.reports().at(-1) === false);
    assert.equal(s.engine.reports().at(-1), false, name);
    await plugin.dispose();
  }
});

test('the report is withdrawn once after an interruption or on dispose; a released job is dropped', async (t) => {
  const s = await server(t);
  s.engine.claim = PENDING;
  const plugin = await s.boot();
  await until(() => s.engine.reports().length);
  s.engine.holdReports = true; // the first withdrawal is still in flight when the next check runs
  await plugin.end('interrupted');
  await plugin.end('interrupted');
  s.engine.holdReports = false;
  s.engine.release();
  await wait();
  assert.deepEqual(s.engine.reports(), [true, false]);
  await plugin.end();
  await plugin.dispose();
  assert.deepEqual(s.engine.reports(), [true, false, true, false]);

  const released = await server(t);
  released.engine.session = { outcome: 'refused', code: 'not_bound' };
  released.engine.claim = once();
  await (await released.boot()).end();
  await wait();
  assert.equal(released.sends.length, 0);
  assert.equal(released.engine.releases().length, 1);
});

// ---- TUI -----------------------------------------------------------------

async function tui(t) {
  try { t.mock.timers.enable({ apis: ['setTimeout'] }); } catch { t.mock.timers.enable(['setTimeout']); } // Node 18
  const toasts = [];
  const handlers = new Map();
  const pending = { permission: [], form: [] };
  const sessions = {
    ses_1: { id: 'ses_1', location: { directory: '/repo' } },
    ses_child: { id: 'ses_child', parentID: 'ses_1', location: { directory: '/repo' } },
    ses_other: { id: 'ses_other', location: { directory: '/elsewhere' } },
  };
  const store = (kind) => ({ sync: async () => {}, list: (id) => pending[kind].filter((item) => item.sessionID === id) });
  const { default: plugin } = await load('tui.js');
  const dispose = await plugin.setup({
    location: { directory: '/repo' },
    ui: { toast: { show: (toast) => toasts.push(toast) } },
    data: {
      on: (type, handler) => (handlers.set(type, handler), () => handlers.delete(type)),
      location: { default: () => ({ directory: '/repo' }) },
      session: { get: (id) => sessions[id], sync: async () => {}, permission: store('permission'), form: store('form') },
    },
  });
  let evt = 0;
  return {
    toasts, pending, handlers, dispose,
    emit: async (type, data, id) => { handlers.get(type)?.({ id: id ?? `evt_${++evt}`, type, data }); await settle(); },
    tick: async (ms) => { t.mock.timers.tick(ms); await settle(); },
  };
}

test('one toast for success or failure, none for interruption, children or other projects', async (t) => {
  const f = await tui(t);
  await f.emit('session.execution.succeeded', { sessionID: 'ses_1' }, 'evt_a');
  await f.emit('session.execution.succeeded', { sessionID: 'ses_1' }, 'evt_a');
  await f.emit('session.execution.failed', { sessionID: 'ses_1', error: { message: 'private' } });
  await f.emit('session.execution.interrupted', { sessionID: 'ses_1', reason: 'user' });
  await f.emit('session.execution.succeeded', { sessionID: 'ses_child' });
  await f.emit('session.execution.succeeded', { sessionID: 'ses_other' });
  await f.emit('session.execution.succeeded', { sessionID: 'ses_unknown' });
  assert.deepEqual(f.toasts.map((x) => [x.variant, x.message]), [['success', 'Session completed.'], ['error', 'Session failed.']]);
});

test('decision toast only after 2 s and only while that exact request is pending', async (t) => {
  const f = await tui(t);
  const ask = async (id, sessionID = 'ses_1') => {
    f.pending.permission.push({ id, sessionID });
    await f.emit('permission.asked', { id, sessionID });
  };
  await ask('per_quick');
  await f.emit('permission.replied', { sessionID: 'ses_1', requestID: 'per_quick' });
  await ask('per_gone');
  f.pending.permission.length = 0;
  await ask('per_other', 'ses_other');
  await f.tick(2000);
  assert.equal(f.toasts.length, 0);

  await ask('per_open', 'ses_child');
  await ask('per_open', 'ses_child');
  await f.tick(1999);
  assert.equal(f.toasts.length, 0);
  await f.tick(1);
  await ask('per_open', 'ses_child');
  await f.tick(5000);
  assert.deepEqual(f.toasts.map((x) => x.message), ['A decision is waiting for you.']);
});

// The TUI's list holds FormInfo, which has no state (plugin/src/tui/context.ts). The server lists
// only pending forms and reply/cancel events remove them, so presence means pending. The server
// plugin's `form.get` differs: it keeps an answered form and carries `state.status`.
test('a form toast needs the form still listed; dispose clears timers and listeners', async (t) => {
  const f = await tui(t);
  const info = (id) => ({ id, sessionID: 'ses_1', title: 'Questions', metadata: { kind: 'question' }, fields: [] });
  const form = async (id) => {
    f.pending.form.push(info(id));
    await f.emit('form.created', { form: info(id) });
  };
  const resolve = (id) => f.pending.form.splice(f.pending.form.findIndex((item) => item.id === id), 1);
  await form('frm_replied');
  resolve('frm_replied');
  await f.emit('form.replied', { id: 'frm_replied', sessionID: 'ses_1' });
  await form('frm_cancelled');
  resolve('frm_cancelled');
  await f.emit('form.cancelled', { id: 'frm_cancelled', sessionID: 'ses_1' });
  await form('frm_removed'); // dropped from the list without an event reaching the plugin
  resolve('frm_removed');
  await f.tick(2000);
  assert.equal(f.toasts.length, 0);
  await form('frm_open');
  await f.tick(2000);
  assert.equal(f.toasts.length, 1);
  await form('frm_late');
  f.dispose();
  await f.tick(5000);
  assert.equal(f.toasts.length, 1);
  assert.equal(f.handlers.size, 0);
});

test('the live-session report follows the job the session works on', async (t) => {
  const s = await server(t);
  s.engine.claim = PENDING;
  const plugin = await s.boot({ pollMs: 2 });
  await plugin.end();
  await plugin.hooks['tool execute.before']({ tool: 'shell', input: { command: 'nitm factory transition' }, sessionID: 'ses_1', id: 'c2' });
  await plugin.hooks['tool execute.after']({
    tool: 'shell', input: { command: 'nitm factory transition' }, sessionID: 'ses_1', id: 'c2', status: 'completed',
    result: { output: { exitCode: 0, output: JSON.stringify({ schemaVersion: 1, outcome: 'ok', job: { id: '002-next', incarnation: 'i2', revision: 'r' } }) }, content: [] },
  });
  await plugin.end();
  const reports = () => s.engine.calls.filter((c) => c.args[1] === 'session').map((c) => `${c.request.job} ${c.request.bound}`);
  await until(() => reports().length >= 3);
  assert.deepEqual(reports(), ['001-demo true', '001-demo false', '002-next true']);
});

test('a confirm with no answer is not taken as done', async (t) => {
  const s = await server(t);
  s.engine.claim = granted();
  s.engine.settle = { outcome: 'failure', code: 'unavailable' };
  const plugin = await s.boot({ pollMs: 2 });
  await plugin.end();
  await until(() => s.engine.confirms().length >= 2);
  assert.ok(s.engine.confirms().length >= 2, 'sent and confirmed again');
  assert.equal(new Set(s.sends.map((x) => x.id)).size, 1);
  await plugin.dispose();
});

test('a receipt is told to the engine once, and goes with every later claim', async (t) => {
  const s = await server(t);
  const plugin = await s.boot({ pollMs: 2 });
  s.engine.claim = PENDING;
  const binds = () => s.engine.calls.filter((c) => c.request?.op === 'bind').map((c) => c.request);
  await plugin.receipt('ses_1', 'd1');
  assert.deepEqual(binds(), [{ schemaVersion: 1, op: 'bind', session: 'ses_1', job: '001-demo', incarnation: 'i1', last: 5 }]);
  const before = s.engine.claims().length;
  await plugin.end();
  await until(() => s.engine.claims().length >= before + 2);
  assert.equal(s.engine.claims().at(-1).request.last, 5);
  assert.equal(binds().length, 1);
  await plugin.dispose();
});

test('the engine names the job a claim is for, whatever this window believed', async (t) => {
  const s = await server(t);
  s.engine.claim = once(granted({ job: '002-next', incarnation: 'i2' }));
  const plugin = await s.boot({ pollMs: 2 });
  await until(() => s.engine.confirms().length);
  assert.match(s.sends[0].text, /002-next/);
  assert.equal(s.engine.calls.find((c) => c.args[1] === 'session').request.job, '002-next');
  await plugin.dispose();
});

test('a switch the engine refuses is not announced; the agent is told how to settle it', async (t) => {
  const s = await server(t);
  let plugin = await s.boot();
  const transition = async (bind) => {
    s.engine.bind = bind;
    const call = { tool: 'shell', input: { command: 'nitm factory transition' }, sessionID: 'ses_1', id: 'c' };
    await plugin.hooks['tool execute.before'](call);
    const result = { output: { exitCode: 0, output: JSON.stringify({ schemaVersion: 1, outcome: 'ok', stage: 'build', acceptance: 'accepted', job: { id: '002-next', incarnation: 'i2', revision: 'r' } }) }, content: [] };
    await plugin.hooks['tool execute.after']({ ...call, status: 'completed', result });
    return JSON.stringify(result.content);
  };
  const refused = { outcome: 'refused', code: 'unclear' };
  for (let n = 0; n < 2; n++) {
    const said = await transition(refused);
    assert.match(said, /Two jobs started at once\..*Run `\/nitm:factory start <job>`/);
    assert.doesNotMatch(said, /at build|accepted|is bound/);
  }
  await plugin.dispose();
  // Nor is it called bound after a restart.
  plugin = await s.boot();
  const event = { tool: 'read', input: {}, sessionID: 'ses_1', id: 'r', status: 'completed', result: { output: '', content: [] } };
  for (let n = 0; n < 2; n++) {
    await plugin.hooks['tool execute.before'](event);
    await wait();
    await plugin.hooks['tool execute.after'](event);
  }
  assert.doesNotMatch(JSON.stringify(event.result.content), /is bound/);
  assert.match(await transition(), /002-next is at build/);
  await plugin.dispose();
});

test('after a restart the unreported switch goes first, and a saved question carries no switch', async (t) => {
  const s = await server(t);
  s.storage.set('own/d0', { cwd: s.repo, job: '001-demo', incarnation: 'i1', last: 5, decisionID: 'd0', publisher: 'ses_1' });
  s.storage.set('bind/ses_1/5-002-next', { cwd: s.repo, job: '002-next', incarnation: 'i2', last: 5 });
  s.engine.own = { outcome: 'refused', code: 'no_such_decision' };
  const plugin = await s.boot();
  await until(() => s.engine.claims().length);
  assert.deepEqual(s.engine.calls.map((c) => c.request?.op).slice(0, 3), ['bind', 'own', 'claim']);
  assert.equal(s.engine.calls[0].request.job, '002-next');
  assert.deepEqual([...s.storage.keys()], ['binding/ses_1']);
  await plugin.dispose();
});

test('a restart at each binding and question handoff recovers both intents', async (t) => {
  const s = await server(t, { bound: false });
  const plugin = await s.boot();
  const cuts = new Map();
  const cut = (step) => cuts.set(step, structuredClone(s.storage));
  s.seen.stored = (key) => {
    if (key.startsWith('bind/')) cut(s.storage.get(key).question ? 'journal saved' : 'handoff recorded');
    if (key.startsWith('own/')) cut('question saved');
    if (key.startsWith('binding/')) cut('hint saved');
  };
  s.seen.removing = (key) => { if (key.startsWith('own/')) cut('ownership acknowledged'); };
  s.seen.removed = (key) => {
    if (key.startsWith('bind/')) cut('switch retired');
    if (key.startsWith('own/')) cut('ownership retired');
  };
  s.engine.onCall = (_, request) => { if (['bind', 'own'].includes(request?.op)) cut(`${request.op} in flight`); };
  await plugin.receipt('ses_1', 'd1');
  assert.deepEqual(new Set(cuts.keys()), new Set(['journal saved', 'bind in flight', 'question saved', 'handoff recorded', 'own in flight', 'hint saved', 'switch retired', 'ownership acknowledged', 'ownership retired']));
  const initial = [...cuts.get('journal saved').values()][0];
  assert.deepEqual([initial.job, initial.question.decisionID], ['001-demo', 'd1'], 'the first storage write contains both intents');
  await plugin.dispose();
  s.seen.stored = s.seen.removing = s.seen.removed = s.engine.onCall = undefined;
  for (const [step, snapshot] of cuts) {
    const has = (prefix) => [...snapshot.keys()].some((key) => key.startsWith(prefix));
    // If the own record was already retired, the engine took the question.
    const expected = [
      ...(has('bind/') ? ['bind'] : []),
      ...(has('own/') || [...snapshot.values()].some((value) => value.question) ? ['own'] : []),
    ];
    s.storage.clear();
    for (const [key, value] of snapshot) s.storage.set(key, value);
    s.engine.calls.length = 0;
    const admitted = [];
    let owned = !expected.includes('own'), confirmed = false;
    s.seen.admit = ({ id }) => { if (!admitted.includes(id)) admitted.push(id); };
    s.engine.own = () => { owned = true; return { status: 'owner' }; };
    s.engine.claim = () => confirmed ? { status: 'none' } : owned ? granted()() : { status: 'pending' };
    s.engine.onCall = (_, request) => { if (request?.op === 'confirm') confirmed = true; };
    const restarted = await s.boot();
    const seen = () => s.engine.calls.filter((c) => ['bind', 'own'].includes(c.request?.op)).map((c) => c.request.op);
    await until(() => seen().length >= expected.length && s.storage.size === 1 && s.storage.has('binding/ses_1'));
    assert.deepEqual(seen(), expected, step);
    assert.deepEqual([...s.storage.keys()], ['binding/ses_1'], step);
    await until(() => confirmed);
    await restarted.end();
    assert.deepEqual(admitted, [ID1], step);
    await restarted.dispose();
  }
});

test('a saved question on a partially readable store is retried without a run event', async (t) => {
  const s = await server(t);
  s.storage.set('own/d1', { cwd: s.repo, job: '001-demo', incarnation: 'i1', decisionID: 'd1', publisher: 'ses_1' });
  s.seen.cannotRead = (key) => key === 'own/d1';
  const plugin = await s.boot({ pollMs: 2 });
  assert.equal(s.engine.calls.filter((c) => c.request?.op === 'own').length, 0);
  assert.equal(s.storage.has('own/d1'), true);
  assert.ok(![...s.storage.keys()].some((key) => key.startsWith('damaged/')));
  s.seen.cannotRead = undefined;
  await until(() => s.engine.calls.some((c) => c.request?.op === 'own'));
  assert.equal(s.engine.calls.filter((c) => c.request?.op === 'own').length, 1);
  await plugin.dispose();
});

test('a damage warning survives a restart before it was shown and is then shown only once', async (t) => {
  const s = await server(t);
  s.storage.set('own/lost', { publisher: 'ses_1' });
  let plugin = await s.boot();
  await until(() => !s.storage.has('own/lost'));
  await plugin.dispose();
  const notice = async () => {
    const result = { content: [] };
    await plugin.hooks['tool execute.after']({ tool: 'read', status: 'completed', sessionID: 'ses_1', result });
    return result.content.map(({ text }) => text).join('\n');
  };
  plugin = await s.boot();
  assert.match(await notice(), /damaged.*ses_1.*\/nitm:factory start <job>/i);
  assert.doesNotMatch(await notice(), /damaged/i);
  await plugin.dispose();
  plugin = await s.boot();
  assert.doesNotMatch(await notice(), /damaged/i);
});

test('an otherwise complete question with a damaged extra field is never sent or silently retired', async (t) => {
  const s = await server(t);
  const key = 'own/d-extra';
  const value = { cwd: s.repo, job: '001-demo', incarnation: 'i1', publisher: 'ses_1', decisionID: 'd-extra', unexpected: 'damaged' };
  s.storage.set(key, value);
  s.engine.own = { outcome: 'failure', code: 'invalid_request' };
  const plugin = await s.boot();
  await assert.rejects(plugin.hooks['tool execute.before']({ tool: 'write', input: { path: 'a.go' }, sessionID: 'ses_1' }), /\/nitm:factory start <job>/);
  assert.deepEqual(s.engine.owns(), []);
  assert.deepEqual([...s.storage].find(([key]) => key.startsWith('damaged/'))?.[1], { key, value });
});

test('a second window removing an intent before its read is not corruption', async (t) => {
  const s = await server(t);
  const key = 'bind/ses_1/old';
  s.storage.set(key, { cwd: s.repo, job: '001-demo', incarnation: 'i1', last: 0 });
  s.seen.removeBeforeRead = key;
  const plugin = await s.boot();
  await until(() => !s.storage.has(key));
  assert.ok(!s.storage.has(key));
  await plugin.end();
  assert.ok(![...s.storage.keys()].some((key) => key.startsWith('damaged/')));
});

test('damage archives are bounded without evicting the session stops', async (t) => {
  const s = await server(t);
  for (let i = 0; i < 66; i++) s.storage.set(`own/d${i}`, { publisher: `ses_${i}` });
  const plugin = await s.boot();
  await until(() => ![...s.storage.keys()].some((key) => key.startsWith('own/')));
  assert.equal([...s.storage.keys()].filter((key) => key.startsWith('damaged/')).length, 64);
  for (const sessionID of ['ses_0', 'ses_65']) {
    s.session(sessionID);
    s.bind(sessionID);
    await assert.rejects(plugin.hooks['tool execute.before']({ tool: 'write', input: { path: 'a.go' }, sessionID }), /\/nitm:factory start <job>/);
  }
});

test('a transition run in another checkout is reported from there', async (t) => {
  const s = await server(t);
  const other = path.join(s.repo, 'other');
  fs.mkdirSync(path.join(other, '.git'), { recursive: true });
  const plugin = await s.boot();
  await plugin.hooks['tool execute.before']({ tool: 'shell', input: { command: 'cd other && nitm factory transition' }, sessionID: 'ses_1', id: 'c3' });
  await plugin.hooks['tool execute.after']({
    tool: 'shell', input: { command: 'cd other && nitm factory transition' }, sessionID: 'ses_1', id: 'c3', status: 'completed',
    result: { output: { exitCode: 0, output: JSON.stringify({ schemaVersion: 1, outcome: 'ok', job: { id: '002-next', incarnation: 'i2', revision: 'r' } }) }, content: [] },
  });
  await until(() => s.engine.calls.some((c) => c.request?.op === 'bind'));
  assert.equal(s.engine.calls.find((c) => c.request?.op === 'bind').cwd, other);
});
