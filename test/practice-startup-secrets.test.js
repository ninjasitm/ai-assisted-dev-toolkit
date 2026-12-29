'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const session = require('../bin/practice/session.js');
const profile = require('../bin/practice/profile.js');
const repository = require('../bin/practice/git.js');
const { createRelay } = require('../bin/practice/relay.js');

const key = 'FAKE+KEY/MARKER=="1234';
const markers = { raw: key, url: encodeURIComponent(key), json: JSON.stringify(key).slice(1, -1), base64: Buffer.from(key).toString('base64') };
const outside = Object.values(markers).join(' ');

async function exercise(t, serve) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-startup-marker-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const practice = path.join(root, 'project'), state = path.join(root, 'state');
  fs.mkdirSync(practice);
  fs.mkdirSync(state);
  t.mock.method(session, 'serve', serve);
  t.mock.method(profile, 'checkpoint', () => {});
  t.mock.method(profile, 'writeProfile', () => {});
  t.mock.method(profile, 'globalConfig', () => ({}));
  t.mock.method(profile, 'environment', () => ({}));
  t.mock.method(repository, 'assertRepository', () => {});
  const relay = createRelay({ contained: false, node: process.execPath, engine: process.execPath, agents: {}, skills: [] });
  t.after(() => relay.close());
  const id = 'exercise-1';
  assert.equal((await relay.handle('exercise.start', { id, practice, state, provider: 'openai', model: 'm', key, request: 'go' })).ok, true);
  return (op = 'events', args = { after: 0 }) => relay.handle(`exercise.${op}`, { id, ...args });
}

test('exercise startup error events omit raw and encoded API keys', async (t) => {
  const eventsFor = await exercise(t, async () => {
    throw Object.assign(new Error(`startup failed: ${outside}`), { told: true, code: outside });
  });
  const { events } = await eventsFor();
  const ended = events.find(e => e.type === 'ended');
  assert.equal(ended?.reason, 'not_started');
  const leaked = Object.keys(markers).filter(form => ended.text.includes(markers[form]) || ended.code.includes(markers[form]));
  assert.deepEqual(leaked, []);
  assert.equal(ended.code, 'startup_failed');
});

test('failed local server startup reports its exit status, not stdout or stderr', {
  skip: process.platform !== 'linux' || !fs.existsSync('/usr/bin/setpriv'),
}, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-startup-exit-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const opencode = path.join(root, 'opencode');
  fs.writeFileSync(opencode, `#!/bin/sh
if [ "$1" = --version ]; then echo 2.6.7; exit; fi
printf '%s\\n' "$MARKER"
printf '%s\\n' "$MARKER" >&2
exit 17
`, { mode: 0o700 });
  t.mock.method(profile, 'checkpoint', () => {});
  t.mock.method(profile, 'assertNoManagedConfig', () => {});
  await assert.rejects(session.serve({
    opencode, env: { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin' },
    secrets: { MARKER: outside }, practice: project, state: root, ownTable: false,
  }), { code: 'startup_exit', message: 'OpenCode stopped before its local server was ready. (code 17)' });

  fs.writeFileSync(opencode, `#!/bin/sh
if [ "$1" = --version ]; then echo 2.6.7; exit; fi
touch "$HOME/starting"
exec /usr/bin/sleep 60
`);
  const listeners = new Set(process.listeners('SIGTERM'));
  const starting = session.serve({ opencode, env: { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin' }, practice: project, state: root, ownTable: false });
  await Promise.all([
    assert.rejects(starting, { code: 'stopped', message: 'The exercise was stopped by a system signal.' }),
    (async () => {
      for (let i = 0; i < 200 && !fs.existsSync(path.join(root, 'starting')); i++) await sleep(10);
      const handler = process.listeners('SIGTERM').find((fn) => !listeners.has(fn));
      assert.ok(handler);
      handler('SIGTERM'); // simulate delivery just to this session, not to the test runner
    })(),
  ]);
});

test('provider diagnostics map known causes without showing outside text', async (t) => {
  const cases = [
    [{ type: 'provider.invalid-request', status: 400 }, 'provider.request', /refused.*request/i],
    [{ status: 401 }, 'provider.auth', /rejected.*key/i],
    [{ type: 'provider.content-filter', status: 403 }, 'provider.content-filter', /content policy/i],
    [{ type: 'provider.auth', status: 403 }, 'provider.access', /access.*model/i],
    [{ status: 402 }, 'provider.credit', /credit/i],
    [{ status: 429 }, 'provider.rate-limit', /rate-limit/i],
    [{ status: 503 }, 'provider.unavailable', /try again later/i],
    [{ status: 529 }, 'provider.unavailable', /try again later/i],
    [{ type: 'provider.internal' }, 'provider.unavailable', /try again later/i],
    [{ type: 'provider.transport' }, 'provider.transport', /network/i],
    [{ type: 'provider.auth', status: 529 }, 'provider.auth', /rejected.*key/i],
    [{ type: outside }, 'provider.failed', /cause.*unknown/i],
    [{ type: 'provider.invalid-request', status: 400, message: `Your credit balance is too low to access the Anthropic API. ${outside}` }, 'provider.credit', /credit/i],
  ];
  let end;
  let polled;
  const sawPoll = new Promise((resolve) => { polled = resolve; });
  const eventsFor = await exercise(t, async () => ({
    hide: (s) => s,
    over: new Promise((resolve) => { end = resolve; }),
    end: () => end({ reason: outside, left: [{ pid: 123, path: outside }], complete: true }),
    request: async (_, at) => {
      const data = at.includes('/message?') ? cases.map(([error], i) => ({ type: 'assistant', id: `m${i}`, error: { message: outside, ...error } }))
        : at.startsWith('/api/form?') ? (polled(), []) : { id: 'ses_fixture01' };
      return { status: 200, body: { data } };
    },
  }));
  await sawPoll;
  const { events } = await eventsFor();
  const errors = events.filter((e) => e.type === 'error').reverse();
  assert.deepEqual(errors.map((e) => e.code), cases.map(([, code]) => code));
  cases.forEach(([, , expected], i) => assert.match(errors[i].text, expected));
  for (const value of Object.values(markers)) assert.equal(JSON.stringify(errors).includes(value), false);
  end({ reason: outside, left: [{ pid: 123, path: outside }], complete: true });
  await Promise.resolve();
  const ended = (await eventsFor()).events.find((e) => e.type === 'ended');
  assert.equal(ended.code, 'checkpoint_failed');
  assert.deepEqual(ended.left, [{ pid: 123, path: 'unknown' }]);
  for (const value of Object.values(markers)) assert.equal(JSON.stringify(ended).includes(value), false);
});

test('startup and request errors keep the actual stop or failure cause', async (t) => {
  for (const [label, rejectAt, stopped, reason, code, text] of [
    ['startup signal', null, true, 'stopped', 'stopped', 'The exercise was stopped by a system signal.'],
    ['running signal', '', true, 'stopped', 'stopped', 'The exercise was stopped by a system signal.'],
    ['signal during creation', '/api/session', true, 'stopped', 'stopped', 'The exercise was stopped by a system signal.'],
    ['signal during first prompt', '/prompt', true, 'stopped', 'stopped', 'The exercise was stopped by a system signal.'],
    ['first prompt failure without a signal', '/prompt', false, 'not_started', 'open_code_timeout', 'OpenCode did not answer its local app in time.'],
  ]) await t.test(label, async (t) => {
    const eventsFor = await exercise(t, async () => {
      if (rejectAt === null) throw new session.Failure('stopped');
      return { hide: (s) => s, over: Promise.resolve({ reason: stopped ? 'stopped' : '', left: [], complete: true }), end() {},
        request: async (_, at) => {
          if (rejectAt && at.endsWith(rejectAt)) throw new session.Failure('open_code_timeout');
          return { status: 200, body: { data: at.includes('/message?') || at.startsWith('/api/form?') ? [] : { id: 'ses_fixture01' } } };
        } };
    });
    let events = [];
    for (let i = 0; i < 50 && !events.some((e) => e.type === 'ended'); i++) {
      ({ events } = await eventsFor());
      if (!events.some((e) => e.type === 'ended')) await sleep(10);
    }
    assert.deepEqual(events.filter((e) => e.type === 'ended').map(({ reason, code, text }) => ({ reason, code, text })), [{ reason, code, text }]);
  });
});

test('later send and reply return fixed timeout diagnostics', async (t) => {
  const form = { id: 'frm_fixture01', sessionID: 'ses_fixture01', metadata: { kind: 'question' },
    fields: [{ key: 'response', type: 'string', custom: true }] };
  let end, ready;
  const polled = new Promise((resolve) => { ready = resolve; });
  const exerciseCall = await exercise(t, async () => ({
    hide: (s) => s, over: new Promise((resolve) => { end = resolve; }),
    end: () => end({ reason: 'stopped', left: [], complete: true }),
    request: async (_, at, body) => {
      if (body?.text === 'later' || body?.answer) throw new session.Failure('open_code_timeout');
      const data = at.includes('/message?') ? [] : at.startsWith('/api/form?') ? (ready(), [form]) : { id: 'ses_fixture01' };
      return { status: 200, body: { data } };
    },
  }));
  await polled;
  for (const [op, args] of [['send', { text: 'later' }], ['reply', { question: form.id, answers: [{ text: 'later' }] }]]) {
    assert.deepEqual(await exerciseCall(op, args), { ok: false, code: 'open_code_timeout', message: 'OpenCode did not answer its local app in time.' });
  }
});
