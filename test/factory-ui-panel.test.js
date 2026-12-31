'use strict';

require('./helpers/tmp-clean.js');
// The OpenChamber panel adapter: project switches, late replies and host refusals.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
let dir;
let panel;
let createClient;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ui-panel-'));
  const put = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  put('package.json', '{"type":"module"}');
  for (const name of ['internal/factoryui/web/app/client.js', 'internal/factoryui/web/app/diagram.js', 'internal/factoryui/web/app/diagram-frame.js', 'extensions/factory/src/panel.js']) put(name, fs.readFileSync(path.join(ROOT, name), 'utf8'));
  put('internal/factoryui/web/app/app.js', 'export function start() {}');
  put('node_modules/@openchamber/sdk/package.json', '{"type":"module","exports":"./index.js"}');
  put('node_modules/@openchamber/sdk/index.js', 'export function connectHost() {}');
  panel = await import(pathToFileURL(path.join(dir, 'extensions/factory/src/panel.js')).href);
  ({ createClient } = await import(pathToFileURL(path.join(dir, 'internal/factoryui/web/app/client.js')).href));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const BODY = { job: '001-demo', incarnation: 'inc-a', decisionID: 'd1', viewedDigest: 'sha256:a', replyID: 'ui-1', answer: { selected: ['approve'], feedback: '' } };
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
const settle = () => new Promise((resolve) => setImmediate(resolve));

function host({ directory = '/a', features = { serviceBytes: true } } = {}) {
  const listeners = [];
  const double = {
    calls: [],
    hold: null, // a promise the next reply waits for
    error: null,
    onReady(fn) { queueMicrotask(() => fn({ directory, features })); return () => {}; },
    onDirectory(fn) { listeners.push(fn); return () => {}; },
    switch(next) { listeners.forEach((fn) => fn(next)); },
    async serviceRequest(payload) {
      double.calls.push(payload);
      const project = payload.query.directory;
      const { hold, error } = double.reply?.(payload) ?? double;
      double.hold = null;
      double.error = null;
      if (hold) await hold;
      if (error) throw Object.assign(new Error(error), { code: error });
      let value = { jobs: [{ id: '001-demo', incarnation: `inc-${project.slice(1)}` }], projectName: project };
      if (payload.path === '/api/preferences') value = { writable: true, preferences: { theme: 'system', view: 'list', showClosed: false, collapsed: [] } };
      if (payload.path === '/api/cleanup/preview') value = { digest: `sha256:${project.slice(1)}`, jobs: [] };
      if (payload.path === '/api/answer') value = { replyID: 'ui-1', outcome: 'recorded' };
      return { status: 200, bytes: new TextEncoder().encode(JSON.stringify(value)) };
    },
  };
  return double;
}
const answers = (double) => double.calls.filter((c) => c.path === '/api/answer');
const gate = () => { let open; const promise = new Promise((resolve) => { open = resolve; }); return { promise, open }; };

describe('panel adapter', () => {
  it('binds every request to the open project and passes incarnation only for files', async () => {
    const double = host();
    const transport = panel.createPanelTransport(double);
    await transport.list();
    await transport.document({ job: '001-demo', incarnation: 'inc-a', id: 'x' });
    assert.deepEqual(double.calls.map((c) => c.query), [{ directory: '/a' }, { directory: '/a', incarnation: 'inc-a' }]);
  });

  it('calls nothing without a project, or without byte support', async () => {
    for (const [options, code] of [[{ directory: null }, 'no_project'], [{ features: {} }, 'unsupported']]) {
      const double = host(options);
      await assert.rejects(panel.createPanelTransport(double).list(), { code });
      assert.equal(double.calls.length, 0);
    }
  });

  const writes = [
    ['savePreferences', (t) => t.savePreferences({ theme: 'dark', view: 'list', showClosed: false, collapsed: [] }), false],
    ['answer', (t) => t.answer(BODY), true],
    ['runCleanup', (t) => t.runCleanup({ action: 'prune', all: false, abandoned: false, digest: 'sha256:a' }), false],
  ];
  for (const [name, write, uncertain] of writes) {
    it(`${name}() sends nothing when the project changes before it leaves`, async () => {
      for (const loaded of [true, false]) {
        const double = host();
        const transport = panel.createPanelTransport(double);
        if (loaded) await transport.list();
        const sent = write(transport); // when not loaded, the host has not said it is ready
        if (loaded) double.switch('/b');
        else queueMicrotask(() => double.switch('/b'));
        await assert.rejects(sent, { code: 'project_changed', uncertain }, `loaded: ${loaded}`);
        assert.equal(double.calls.filter((c) => c.method !== 'GET').length, 0);
      }
    });
  }

  it('runs a cleanup only in the project that previewed it', async () => {
    const double = host();
    const transport = panel.createPanelTransport(double);
    const choice = { action: 'prune', all: false, abandoned: false };
    const { digest } = await transport.previewCleanup(choice);
    double.switch('/b');
    await assert.rejects(transport.runCleanup({ ...choice, digest }), { code: 'project_changed', uncertain: false });
    assert.equal(double.calls.length, 1, 'only the preview was sent');
    double.switch('/a');
    await transport.runCleanup({ ...choice, digest });
    assert.equal(double.calls[1].query.directory, '/a');
  });

  it('discards a reply that arrives after a project switch, even after switching back', async () => {
    const double = host();
    const transport = panel.createPanelTransport(double);
    await transport.list();
    const held = gate();
    double.hold = held.promise;
    const read = transport.list();
    await tick();
    double.switch('/b');
    double.switch('/a');
    held.open();
    await assert.rejects(read, { code: 'project_changed', uncertain: false });
  });

  it('never retries an answer under another project', async () => {
    const double = host();
    const transport = panel.createPanelTransport(double);
    await transport.list();
    double.error = 'REQUEST_FAILED';
    await assert.rejects(transport.answer(BODY), { uncertain: true });
    double.switch('/b');
    await assert.rejects(transport.answer(BODY), { code: 'project_changed', uncertain: true });
    assert.equal(answers(double).length, 1, 'nothing was sent for the other project');
    double.switch('/a');
    assert.equal((await transport.answer(BODY)).outcome, 'recorded');
    assert.equal(answers(double)[1].body, answers(double)[0].body);
    assert.equal(answers(double)[1].query.directory, '/a');
  });

  it('does not send a first answer for a job read in another project', async () => {
    const double = host();
    const transport = panel.createPanelTransport(double);
    await transport.list();
    double.switch('/b');
    await assert.rejects(transport.answer(BODY), { code: 'project_changed' });
    assert.equal(answers(double).length, 0);
  });

  it('keeps an answer uncertain when the project changes while it is in flight', async () => {
    const double = host();
    const transport = panel.createPanelTransport(double);
    await transport.list();
    const held = gate();
    double.hold = held.promise;
    const sent = transport.answer(BODY);
    await tick();
    double.switch('/b');
    held.open();
    await assert.rejects(sent, { code: 'project_changed', uncertain: true });
  });

  it('separates refusals that sent nothing from lost replies', async () => {
    const double = host();
    const transport = panel.createPanelTransport(double);
    await transport.list();
    for (const [code, uncertain] of [['NO_SERVICE', false], ['NOT_GRANTED', false], ['SERVICE_FAILED', true], ['HOST_TIMEOUT', true], ['RESPONSE_TOO_LARGE', true]]) {
      double.error = code;
      await assert.rejects(transport.answer(BODY), { status: 0, uncertain }, code);
    }
  });

  it('shows safe host codes without echoing host messages or changing write uncertainty', async () => {
    const double = host();
    const transport = panel.createPanelTransport(double);
    await transport.list();
    for (const [code, uncertain] of [['HOST_TIMEOUT', true], ['HOST_REJECTED', true], ['REQUEST_FAILED', true], ['NO_SERVICE', false]]) {
      double.error = code;
      await assert.rejects(transport.answer(BODY), (error) => {
        assert.equal(error.code, code.toLowerCase());
        assert.notEqual(error.message, code);
        assert.ok(error.message.includes(`(${code})`));
        assert.equal(error.uncertain, uncertain);
        return true;
      });
    }
    for (const code of ['/private/project/secret-key', 'constructor']) {
      double.error = code;
      await assert.rejects(transport.list(), (error) => error.code === 'unavailable' && !error.message.includes(code));
    }
  });

  it('recovers on the next check after a short failure and only suggests reopening after repeated timeouts', async () => {
    const double = host();
    const client = createClient(panel.createPanelTransport(double));
    try {
      await tick();
      for (const code of ['HOST_TIMEOUT', 'HOST_REJECTED', 'REQUEST_FAILED']) {
        double.error = code;
        await client.refresh();
        assert.equal(client.getState().stale, true);
        assert.doesNotMatch(client.getState().error.message, /reopen/i);
        await client.refresh();
        assert.equal(client.getState().stale, false);
        assert.equal(client.getState().error, null);
      }
      for (let i = 0; i < 3; i += 1) {
        double.error = 'HOST_TIMEOUT';
        await client.refresh();
        assert.equal(client.getState().error.reopen === true, i === 2);
      }
      assert.match(client.getState().error.message, /closing and reopening the panel/i);
      await client.refresh();
      assert.equal(client.getState().error, null);
      for (const code of ['HOST_TIMEOUT', 'HOST_TIMEOUT', 'HOST_REJECTED', 'HOST_TIMEOUT']) {
        double.error = code;
        await client.refresh();
        assert.notEqual(client.getState().error.reopen, true);
      }
    } finally { client.dispose(); }
  });

  it('counts one missed check even when list, job, preferences and a document all time out', async () => {
    const double = host();
    const client = createClient(panel.createPanelTransport(double));
    double.reply = () => ({ error: 'HOST_TIMEOUT' });
    try {
      const first = client.open(BODY.job);
      const document = { job: BODY.job, incarnation: BODY.incarnation, id: 'report' };
      for (let i = 1; i <= 3; i += 1) {
        const check = i === 1 ? first : client.refresh();
        assert.equal(client.refresh(), check, 'a concurrent refresh uses the same check');
        await assert.rejects(client.document(document), (error) => error.code === 'host_timeout' && !error.reopen);
        await check;
        assert.equal(client.getState().error.reopen === true, i === 3, `after check ${i}`);
        assert.match(client.getState().error.message, /\(HOST_TIMEOUT\)/);
      }
      assert.deepEqual(double.calls.map((c) => c.path).sort(), [
        '/api/jobs', `/api/jobs/${BODY.job}`, '/api/preferences', `/api/jobs/${BODY.job}/artifacts/report`,
      ].flatMap((route) => Array(3).fill(route)).sort());
    } finally { client.dispose(); }
  });

  it('treats a genuine reply as recovery even if another poll read times out', async () => {
    const double = host();
    const client = createClient(panel.createPanelTransport(double));
    try {
      double.reply = ({ path }) => path === '/api/preferences' ? {} : { error: 'HOST_TIMEOUT' };
      await client.open(BODY.job);
      for (let i = 0; i < 3; i += 1) {
        await client.refresh();
        assert.equal(client.getState().error.code, 'host_timeout');
        assert.notEqual(client.getState().error.reopen, true);
      }
      double.reply = () => ({ error: 'HOST_TIMEOUT' });
      const document = { job: BODY.job, incarnation: BODY.incarnation, id: 'report' };
      await client.refresh();
      await client.refresh();
      double.reply = null;
      await client.document(document);
      double.reply = () => ({ error: 'HOST_TIMEOUT' });
      await client.refresh();
      assert.notEqual(client.getState().error.reopen, true, 'a current document reply also breaks the streak');
    } finally { client.dispose(); }
  });

  it('resets the timeout streak when the host refuses a document request', async () => {
    const double = host();
    const client = createClient(panel.createPanelTransport(double));
    try {
      await client.refresh();
      double.reply = () => ({ error: 'HOST_TIMEOUT' });
      await client.refresh();
      await client.refresh();
      double.reply = () => ({ error: 'HOST_REJECTED' });
      await assert.rejects(client.document({ job: BODY.job, incarnation: BODY.incarnation, id: 'report' }), { code: 'host_rejected' });
      double.reply = () => ({ error: 'HOST_TIMEOUT' });
      await client.refresh();
      assert.equal(client.getState().error.code, 'host_timeout');
      assert.notEqual(client.getState().error.reopen, true);
    } finally { client.dispose(); }
  });

  for (const [supersede, lateError] of [['project switch', 'HOST_TIMEOUT'], ['project switch', null], ['job change', 'HOST_TIMEOUT'], ['job change', null]]) {
    it(`ignores a late ${lateError ? 'timeout' : 'reply'} after a ${supersede}`, async () => {
      const double = host();
      const client = createClient(panel.createPanelTransport(double));
      const held = gate();
      try {
        await client.refresh();
        double.reply = () => ({ error: 'HOST_TIMEOUT' });
        if (supersede === 'project switch' && !lateError) {
          await client.refresh();
          await client.refresh();
        }
        double.reply = () => ({ hold: held.promise, error: lateError });
        const old = client.refresh();
        await tick();
        double.reply = () => ({ error: 'HOST_TIMEOUT' });
        if (supersede === 'project switch') double.switch('/b');
        else client.open(BODY.job);
        for (let i = 1; i <= 2; i += 1) {
          await client.refresh();
          assert.notEqual(client.getState().error.reopen, true, `after new check ${i}`);
          if (i === (lateError ? 1 : 2)) {
            held.open();
            await old;
          }
        }
        await client.refresh();
        assert.equal(client.getState().error.reopen, true, 'only the third current check asks to reopen');
      } finally { held.open(); client.dispose(); }
    });
  }

  it('ignores a late job reply when a newer check of the same job has started', async () => {
    const double = host();
    const client = createClient(panel.createPanelTransport(double));
    const held = gate();
    try {
      await client.refresh();
      double.reply = ({ path }) => path === '/api/jobs' ? { error: 'HOST_REJECTED' } : { hold: held.promise };
      await client.open(BODY.job);
      assert.equal(client.getState().error.code, 'host_rejected', 'the original error is shown without waiting for the job');
      double.reply = () => ({ error: 'HOST_TIMEOUT' });
      await client.refresh();
      await client.refresh();
      held.open();
      await tick();
      await client.refresh();
      assert.equal(client.getState().error.reopen, true);
    } finally { held.open(); client.dispose(); }
  });

  it('clears the old project at once and drops its late views', async () => {
    const double = host();
    const client = createClient(panel.createPanelTransport(double));
    try {
      await tick();
      assert.equal(client.getState().view.projectName, '/a');
      assert.equal(client.getState().paired, true);
      const held = gate();
      double.hold = held.promise;
      const late = client.refresh();
      await tick();
      const seen = [];
      client.subscribe((state) => seen.push(state.view?.projectName ?? null));
      double.switch('/b');
      held.open();
      await late;
      await tick();
      assert.equal(seen[0], null);
      assert.ok(!seen.includes('/a'));
      assert.equal(client.getState().view.projectName, '/b');
      double.switch(null);
      await tick();
      assert.equal(client.getState().view, null);
      assert.equal(client.getState().stale, false);
      assert.equal(client.getState().error.code, 'no_project');
      assert.doesNotMatch(client.getState().error.message, /^Open /);
    } finally { client.dispose(); }
  });
});

describe('sending a fix to the chat', () => {
  const PROMPT = 'Fill the blanks. Show me the change before making it.';
  const gap = { id: 'files.placeholders', prompt: PROMPT };

  async function open({ session = { id: 's1', title: 'Tidy up', busy: false }, gaps = [gap], sent = 'sent' } = {}) {
    const double = host();
    let toDirectory;
    let toSession;
    // Every chat OpenChamber knows, and the folder each belongs to. Project a has a worktree.
    Object.assign(double, { sends: [], destinations: [], gaps, sent, refuse: null, wait: null, deny: null, folders: { s1: '/a', s2: '/a', sW: '/a/.worktrees/x', sB: '/b' } });
    double.listProjects = async () => {
      if (double.deny) throw Object.assign(new Error(double.deny), { code: double.deny });
      return { kind: 'projects', state: double.projects ?? 'ready', projects: [{ id: 'pa', directory: '/a' }, { id: 'pb', directory: '/b' }] };
    };
    // `state` and `covered` let a test serve a list that isn't ready, or one that misses a folder.
    Object.assign(double, { state: 'ready', covered: ['/a', '/a/.worktrees/x', '/b'] });
    double.listSessions = async (projectId) => {
      const mine = (dir) => dir.startsWith(projectId === 'pa' ? '/a' : '/b');
      return { kind: 'sessions', projectId, state: double.state, coverage: double.covered.filter(mine).map((directory) => ({ directory, state: double.state })),
        sessions: Object.entries(double.folders).filter(([, dir]) => mine(dir)).map(([id, directory]) => ({ id, directory })) };
    };
    double.onDirectory = (fn) => { toDirectory = fn; return () => {}; };
    double.onSession = (fn) => { toSession = fn; fn(session); return () => {}; };
    double.onReady = (fn) => { queueMicrotask(() => fn({ directory: '/a', features: { serviceBytes: true }, session })); return () => {}; };
    double.switch = (next) => toDirectory(next);
    let active = session;
    double.talk = (next) => { active = next; toSession(next); };
    double.serviceRequest = async () => ({ status: 200, bytes: new TextEncoder().encode(JSON.stringify({ setup: { gaps: double.gaps } })) });
    double.prompt = async (request) => {
      double.sends.push(request);
      double.destinations.push(active?.id);
      await double.wait;
      if (double.refuse) throw Object.assign(new Error(double.refuse), { code: double.refuse });
      return { sent: double.sent };
    };
    const transport = panel.createPanelTransport(double);
    await transport.evals();
    const fix = transport.fix(gap.id);
    await settle();
    return { double, transport, fix };
  }
  const B = { id: 'sB', title: 'B work', busy: false };
  const A = { id: 's1', title: 'Tidy up', busy: false };
  // Project b's checks are read (the same prompt, the worst case) and a fix is opened there.
  async function inB(transport) {
    await transport.evals();
    const fix = transport.fix(gap.id);
    await tick();
    return fix;
  }

  it('sends the prompt of a check to the named chat, and says sent only for sent', async () => {
    const { double, transport, fix } = await open();
    assert.deepEqual(transport.chat(fix), { session: 's1', title: 'Tidy up' });
    assert.deepEqual(await transport.sendFix(fix, 's1'), { sent: true });
    assert.deepEqual(double.sends, [{ text: PROMPT, send: true }]);
    for (const [sent, why] of [['no-model', 'no-model'], ['skipped', 'skipped'], ['failed', 'failed']]) {
      double.sent = sent;
      assert.deepEqual(await transport.sendFix(fix, 's1'), { why }, sent);
    }
  });

  it('freezes and sends the same trimmed text, and refuses blank prompts', async () => {
    const { double, transport, fix } = await open({ gaps: [{ ...gap, prompt: '  \nFill the blanks.\n  ' }] });
    assert.equal(fix.prompt, 'Fill the blanks.');
    assert.deepEqual(await transport.sendFix(fix, 's1'), { sent: true });
    assert.deepEqual(double.sends, [{ text: 'Fill the blanks.', send: true }]);
    const text = transport.textFix('  \nResume this job.\n ');
    assert.equal(text.prompt, 'Resume this job.');
    assert.deepEqual(await transport.sendFix(text, 's1'), { sent: true });
    const empty = transport.textFix('  \n ');
    assert.equal(transport.chat(empty).why, 'empty');
    assert.deepEqual(await transport.sendFix(empty, 's1'), { why: 'empty' });
    assert.equal(double.sends.length, 2);
  });

  it('turns a host refusal into a reason, and an unanswered send into an unknown one', async () => {
    const { double, transport, fix } = await open();
    for (const [code, why] of [['SESSION_BUSY', 'busy'], ['NO_SESSION', 'none'], ['NOT_GRANTED', 'denied'], ['UNSUPPORTED', 'unsupported'], ['HOST_REJECTED', 'failed'], ['HOST_TIMEOUT', 'unknown'], ['SOMETHING_NEW', 'unknown']]) {
      double.refuse = code;
      assert.deepEqual(await transport.sendFix(fix, 's1'), { why }, code);
    }
  });

  it('takes no text from the page: only a check it read can be named', async () => {
    const { double, transport } = await open();
    assert.equal(transport.fix('anything else'), null);
    assert.deepEqual(await transport.sendFix({ id: gap.id, prompt: 'rm -rf', directory: '/a' }, 's1'), { why: 'changed' });
    assert.equal(double.sends.length, 0);
  });

  it('forgets the chat when the folder changes: b is never sent to a’s chat', async () => {
    const { double, transport } = await open();
    double.switch('/b'); // the folder only, no chat notice yet
    const fix = await inB(transport);
    assert.deepEqual(transport.chat(fix), { why: 'none' });
    assert.deepEqual(await transport.sendFix(fix, 's1'), { why: 'none' });
    assert.equal(double.sends.length, 0);
  });

  const orders = [
    ['the folder, then the chat', (d) => { d.switch('/b'); d.talk(B); }, 'sB'],
    ['the chat, then the folder', (d) => { d.talk(B); d.switch('/b'); }, null],
    ['only the folder', (d) => { d.switch('/b'); }, null],
    ['only the chat', (d) => { d.talk(B); }, null],
    ['both, twice each', (d) => { d.switch('/b'); d.talk(B); d.switch('/b'); d.talk(B); }, 'sB'],
    ['a late notice from the old project', (d) => { d.switch('/b'); d.talk(B); d.talk(A); }, null],
    ['only a late notice from the old project', (d) => { d.switch('/b'); d.talk(A); }, null],
    ['a late notice of another old chat', (d) => { d.switch('/b'); d.talk({ id: 's2', title: 'Older', busy: false }); }, null],
  ];
  for (const [name, events, allowed] of orders) {
    it(`sends only to a chat of the folder shown: ${name}`, async () => {
      const { double, transport, fix: before } = await open();
      events(double);
      await tick();
      const fix = await inB(transport);
      for (const id of ['s1', 's2', 'sB']) {
        const result = fix ? await transport.sendFix(fix, id) : null;
        if (id === allowed) assert.deepEqual(result, { sent: true }, id);
        else assert.ok(!result?.sent, `${id} must not get it: ${JSON.stringify(result)}`);
      }
      assert.equal(double.sends.length, allowed ? 1 : 0);
      // "only the chat" never left project a; a fix opened before a switch is dead in every other order.
      if (name !== 'only the chat') assert.deepEqual(await transport.sendFix(before, 's1'), { why: 'elsewhere' });
    });
  }

  it('never sends a fix opened before a switch, even back in its own project', async () => {
    const { double, transport, fix } = await open();
    double.switch('/b');
    double.switch('/a');
    double.talk(A);
    await inB(transport); // reads project a again
    assert.deepEqual(await transport.sendFix(fix, 's1'), { why: 'elsewhere' });
    assert.equal(double.sends.length, 0);
  });

  it('asks the session list again at the click, and sends nothing it cannot confirm', async () => {
    const { double, transport, fix } = await open();
    for (const change of [(d) => { d.folders.s1 = '/a/.worktrees/x'; }, (d) => { delete d.folders.s1; }]) {
      change(double);
      assert.deepEqual(await transport.sendFix(fix, 's1'), { why: 'none' });
    }
    double.folders.s1 = '/a';
    for (const [code, why] of [['NOT_GRANTED', 'denied'], ['UNSUPPORTED', 'unsupported'], ['HOST_TIMEOUT', 'unconfirmed']]) {
      double.deny = code;
      assert.deepEqual(await transport.sendFix(fix, 's1'), { why }, code);
    }
    assert.equal(double.sends.length, 0);
  });

  // The records are all there and right: only the state of the list differs.
  const notReady = [
    ['a loading list', (d) => { d.state = 'loading'; }, 'loading'],
    ['a failed list', (d) => { d.state = 'error'; }, 'unconfirmed'],
    ['a ready list that does not cover the folder', (d) => { d.covered = ['/b']; }, 'unconfirmed'],
    ['a loading project list', (d) => { d.projects = 'loading'; }, 'loading'],
    ['a failed project list', (d) => { d.projects = 'error'; }, 'unconfirmed'],
  ];
  for (const [name, spoil, why] of notReady) {
    it(`takes no folder from ${name}`, async () => {
      const { double, transport, fix } = await open();
      spoil(double);
      // Ready when the fix was opened, not at the click.
      assert.deepEqual(await transport.sendFix(fix, 's1'), { why });
      assert.deepEqual(transport.chat(fix), { why });
      // Nor when the fix is opened.
      const again = transport.fix(gap.id);
      await tick();
      assert.deepEqual(transport.chat(again), { why });
      assert.deepEqual(await transport.sendFix(again, 's1'), { why });
      assert.equal(double.sends.length, 0);
      transport.dispose();
    });
  }

  it('waits while the list loads, and is ready once it is', async () => {
    const { double, transport } = await open();
    double.state = 'loading';
    const fix = transport.fix(gap.id);
    await tick();
    let told = 0;
    transport.onChat(() => { told += 1; });
    double.state = 'ready';
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.ok(told > 0);
    assert.deepEqual(transport.chat(fix), { session: 's1', title: 'Tidy up' });
    transport.dispose();
  });

  it('checks everything again after the session list answers', async () => {
    for (const change of [(d) => d.switch('/b'), (d) => d.talk(null), (d) => d.talk({ id: 's2', title: 'Other', busy: false }), (d) => d.talk({ ...A, busy: true })]) {
      const { double, transport, fix } = await open();
      const list = double.listProjects;
      const held = gate();
      double.listProjects = async () => { await held.promise; return list(); };
      const sending = transport.sendFix(fix, 's1');
      change(double);
      held.open();
      assert.ok((await sending).why);
      assert.equal(double.sends.length, 0);
    }
  });

  it('checks the chat again at the click', async () => {
    const { double, transport, fix } = await open();
    double.talk({ id: 's2', title: 'Other', busy: false });
    assert.deepEqual(await transport.sendFix(fix, 's1'), { why: 'switched' });
    double.talk({ id: 's1', title: 's1', busy: true });
    assert.deepEqual(transport.chat(fix), { session: 's1', title: '', why: 'busy' });
    assert.deepEqual(await transport.sendFix(fix, 's1'), { why: 'busy' });
    double.talk(null);
    assert.deepEqual(await transport.sendFix(fix, 's1'), { why: 'none' });
    double.talk({ id: 's1', title: 'Tidy up', busy: false });
    // A chat in another project or worktree moves the panel's folder.
    for (const elsewhere of ['/b', '/a/.worktrees/x', null]) {
      double.switch(elsewhere);
      assert.deepEqual(await transport.sendFix(fix, 's1'), { why: 'elsewhere' }, String(elsewhere));
      assert.equal(transport.fix(gap.id), null);
    }
    assert.equal(double.sends.length, 0);
  });

  it('refuses a prompt that a later check changed, or that the host would cut', async () => {
    const { double, transport, fix } = await open();
    double.gaps = [{ ...gap, prompt: 'Different now.' }];
    await transport.checkSetup();
    assert.deepEqual(await transport.sendFix(fix, 's1'), { why: 'changed' });
    for (const [length, why] of [[16001, 'long'], [16000, undefined]]) {
      double.gaps = [{ ...gap, prompt: 'x'.repeat(length) }];
      await transport.checkSetup();
      assert.equal(transport.chat(transport.fix(gap.id)).why, why, String(length));
    }
    assert.equal(double.sends.length, 0);
  });

  it('sends once however often it is asked while sending', async () => {
    const { double, transport, fix } = await open();
    const held = gate();
    double.wait = held.promise;
    const first = transport.sendFix(fix, 's1');
    assert.deepEqual(await transport.sendFix(fix, 's1'), { why: 'sending' });
    held.open();
    assert.deepEqual(await first, { sent: true });
    assert.equal(double.sends.length, 1);
  });

  it('says so on a host without the method', async () => {
    const { double, transport, fix } = await open();
    delete double.prompt;
    assert.deepEqual(await transport.sendFix(fix, 's1'), { why: 'unsupported' });
  });

  describe('queued sends', () => {
    const busy = { ...A, busy: true };
    const other = { ...A, id: 's2' }; // Same title, not the same chat.
    const queue = async (t, holdOne = true) => {
      // Node 18's own mock timers lose timers when another one is cleared.
      let now = 10_000;
      const timers = new Set();
      t.mock.method(Date, 'now', () => now);
      t.mock.method(globalThis, 'setTimeout', (run, ms = 0) => {
        const timer = { run, at: now + ms };
        timers.add(timer);
        return timer;
      });
      t.mock.method(globalThis, 'clearTimeout', (timer) => { timers.delete(timer); });
      const advance = async (ms) => {
        const end = now + ms;
        for (;;) {
          const next = [...timers].filter(({ at }) => at <= end).sort((x, y) => x.at - y.at)[0];
          if (!next) break;
          timers.delete(next);
          now = next.at;
          next.run();
        }
        now = end;
        await settle();
      };
      const opened = await open({ session: busy });
      t.after(() => opened.transport.dispose());
      if (holdOne) {
        assert.deepEqual(await opened.transport.queueFix(opened.fix, A.id), { queued: true });
        assert.equal(opened.transport.chatQueue().waiting.title, A.title);
        assert.deepEqual(opened.double.sends, [], 'queueing while busy must not call prompt');
      }
      return { ...opened, advance };
    };

    it('does not queue when busy is not the only blocker', async (t) => {
      for (const [label, change] of [
        ['unnamed', (d) => d.talk({ ...busy, title: A.id })],
        ['permission denied', (d) => { d.deny = 'NOT_GRANTED'; }],
        ['unconfirmed home', (d) => { d.state = 'error'; }],
        ['different checkout', (d) => { d.folders.s1 = '/a/.worktrees/x'; }],
        ['not the shown chat', (d) => d.talk({ ...other, busy: true })],
        ['unsupported', (d) => { delete d.prompt; }],
      ]) {
        const { double, transport, fix } = await open({ session: busy });
        t.after(() => transport.dispose());
        change(double);
        assert.ok(!(await transport.queueFix(fix, A.id)).queued, label);
        assert.equal(transport.chatQueue().waiting, null, label);
        assert.deepEqual(double.sends, [], label);
      }
    });

    it('reports that a direct send won while a queue lookup was held', async (t) => {
      const { double, transport, fix, advance } = await queue(t, false);
      const directFix = transport.textFix('Send this immediately.');
      await settle(); // Let the text dialog’s initial chat check finish.
      const list = double.listProjects;
      const lookup = gate();
      const prompt = gate();
      t.after(() => { lookup.open(); prompt.open(); });
      let entered = false;
      double.listProjects = async () => {
        double.listProjects = list;
        entered = true;
        await lookup.promise;
        return list();
      };
      const queued = transport.queueFix(fix, A.id);
      await settle();
      assert.ok(entered, 'the queue is still checking the chat');
      double.talk(A);
      double.wait = prompt.promise;
      const direct = transport.sendFix(directFix, A.id);
      await settle();
      assert.deepEqual(double.sends.map(({ text }) => text), [directFix.prompt]);

      double.talk(busy);
      lookup.open();
      assert.deepEqual(await queued, { why: 'sending' }, 'the queue must report the conflict, not silently accept or replace');
      assert.equal(transport.chatQueue().waiting, null);
      prompt.open();
      assert.deepEqual(await direct, { sent: true });

      assert.deepEqual(await transport.queueFix(fix, A.id), { queued: true }, 'a fresh user action can hold the original message');
      double.talk(A);
      await advance(2000);
      await advance(3000);
      assert.deepEqual(double.sends.map(({ text }) => text), [directFix.prompt, fix.prompt]);
      assert.deepEqual(double.destinations, [A.id, A.id]);
      assert.equal(transport.chatQueue().waiting, null);
      assert.match(transport.chatQueue().notice, /Sent to chat/);
    });

    it('requires 2 uninterrupted seconds on the exact chat without restarting for duplicate notices', async (t) => {
      const { double, transport, advance } = await queue(t);
      let updates = 0;
      const off = transport.onChat(() => { updates += 1; });
      t.after(off);
      double.talk(A);
      await settle();
      await advance(1999);
      assert.deepEqual(double.sends, [], 'the first free window is still one millisecond short');
      double.talk(busy);
      await settle();
      double.talk(A);
      await settle();
      await advance(1999);
      assert.deepEqual(double.sends, [], 'busy interrupted the first window');
      double.talk(other);
      await settle();
      await advance(2000);
      assert.deepEqual(double.sends, [], 'a different chat with the same name is not the destination');
      assert.equal(transport.chatQueue().waiting.title, A.title);
      const prompt = gate();
      double.wait = prompt.promise;
      double.talk(A);
      await settle();
      await advance(1000);
      double.talk({ ...A });
      await settle();
      await advance(999);
      assert.deepEqual(double.sends, [], 'returning to the original chat starts a new window');
      await advance(1);
      assert.deepEqual(double.sends, [{ text: PROMPT, send: true }]);
      assert.deepEqual(double.destinations, [A.id]);
      double.talk(A);
      await advance(2000);
      assert.equal(double.sends.length, 1);
      const beforeReply = updates;
      prompt.open();
      await settle();
      assert.equal(transport.chatQueue().waiting, null);
      assert.ok(updates > beforeReply, 'the view is notified when the queued send finishes');
      double.talk(A);
      await advance(2000);
      assert.equal(double.sends.length, 1);
    });

    it('does not use a final lookup that outlived a switch away and back', async (t) => {
      const { double, transport, advance } = await queue(t);
      const list = double.listProjects;
      const lookup = gate();
      let asked = false;
      double.listProjects = async () => { asked = true; await lookup.promise; return list(); };
      double.talk(A);
      await settle();
      await advance(2000);
      assert.ok(asked, 'the host lookup is in flight at the send deadline');
      assert.deepEqual(double.sends, []);
      double.talk(other);
      double.talk(A);
      await settle();
      lookup.open();
      await settle();
      assert.deepEqual(double.sends, [], 'the old lookup must not approve the interrupted window');
      assert.equal(transport.chatQueue().waiting.title, A.title);
      await advance(1999);
      assert.deepEqual(double.sends, []);
      await advance(1);
      assert.deepEqual(double.destinations, [A.id]);
    });

    it('says the message may be in another chat if the host reports one before acknowledging', async (t) => {
      const { double, transport, advance } = await queue(t);
      const prompt = gate();
      double.wait = prompt.promise;
      double.talk(A);
      await settle();
      await advance(2000);
      assert.deepEqual(double.destinations, [A.id]);
      double.talk(other);
      double.talk(A);
      prompt.open();
      await settle();
      assert.equal(transport.chatQueue().waiting, null);
      assert.match(transport.chatQueue().notice, /may be in another chat/i);
      assert.doesNotMatch(transport.chatQueue().notice, /sent (?:it )?to [“"‘']?Tidy up/i);
      await advance(2000);
      assert.equal(double.sends.length, 1, 'an uncertain destination does not authorize another send');
    });

    it('warns about a changed destination reported 500ms after host acknowledgment', async (t) => {
      const { double, transport, advance } = await queue(t);
      double.talk(A);
      await settle();
      await advance(2000);
      assert.deepEqual(double.destinations, [A.id]);
      assert.equal(transport.chatQueue().waiting, null, 'the host has acknowledged');
      await advance(500);
      double.talk(other);
      await settle();
      assert.match(transport.chatQueue().notice, /may be in another chat/i);
      assert.equal(transport.chatQueue().waiting, null);
      double.talk(A);
      await advance(2000);
      assert.equal(double.sends.length, 1, 'a delayed chat event must not cause a duplicate');
    });

    it('can retry a SESSION_BUSY refusal but never retries an uncertain HOST_TIMEOUT', async (t) => {
      const { double, transport, advance } = await queue(t);
      double.refuse = 'SESSION_BUSY';
      double.talk(A);
      await settle();
      await advance(2000);
      assert.equal(double.sends.length, 1);
      assert.equal(transport.chatQueue().waiting.title, A.title);
      double.talk(busy);
      await settle();
      assert.equal(double.sends.length, 1);
      double.refuse = 'HOST_TIMEOUT';
      double.talk(A);
      await settle();
      await advance(2000);
      assert.equal(double.sends.length, 2);
      assert.equal(transport.chatQueue().waiting, null);
      assert.match(transport.chatQueue().notice, /may have been sent|couldn.t confirm|uncertain/i);
      double.refuse = null;
      double.talk(busy);
      double.talk(A);
      await settle();
      await advance(2000);
      assert.equal(double.sends.length, 2);
    });

    it('does not carry a destination change from a SESSION_BUSY refusal into a successful retry', async (t) => {
      const { double, transport, advance } = await queue(t);
      const first = gate();
      double.wait = first.promise;
      double.refuse = 'SESSION_BUSY';
      double.talk(A);
      await settle();
      await advance(2000);
      assert.deepEqual(double.destinations, [A.id]);
      double.talk(other);
      double.talk(A);
      first.open();
      await settle();
      assert.equal(transport.chatQueue().waiting.title, A.title, 'a definite refusal leaves the message waiting');

      double.refuse = null;
      double.talk(busy);
      double.talk(A);
      await settle();
      await advance(1999);
      assert.deepEqual(double.destinations, [A.id]);
      await advance(1);
      assert.deepEqual(double.destinations, [A.id, A.id]);
      assert.equal(transport.chatQueue().waiting, null);
      assert.match(transport.chatQueue().notice, /\bsent to chat\b/i);
      assert.doesNotMatch(transport.chatQueue().notice, /may be in another chat/i);
    });

    for (const [label, invalidate] of [
      ['switching projects and back', async (d) => { d.switch('/b'); d.switch('/a'); }],
      ['updating the check prompt', async (d, p) => { d.gaps = [{ ...gap, prompt: 'Different now.' }]; await p.checkSetup(); }],
      ['removing the check', async (d, p) => { d.gaps = []; await p.checkSetup(); }],
      ['cancelling explicitly', async (_d, p) => { await p.cancelChatQueue(); }],
    ]) {
      it(`cancels without sending after ${label}`, async (t) => {
        const { double, transport, advance } = await queue(t);
        await invalidate(double, transport);
        assert.equal(transport.chatQueue().waiting, null);
        double.talk(A);
        await advance(2000);
        assert.deepEqual(double.sends, []);
      });
    }

    it('does not mistake an incomplete list for deletion, but cancels when a ready list proves absence', async (t) => {
      const { double, transport, advance } = await queue(t);
      delete double.folders.s1;
      double.state = 'error';
      double.talk(other);
      await settle();
      assert.equal(transport.chatQueue().waiting.title, A.title);
      assert.deepEqual(double.sends, []);
      double.state = 'ready';
      double.talk(other);
      await settle();
      assert.equal(transport.chatQueue().waiting, null);
      double.folders.s1 = '/a';
      double.talk(A);
      await advance(2000);
      assert.deepEqual(double.sends, []);
    });

    it('keeps one draft unless replacement is confirmed, then sends only the replacement', async (t) => {
      const { double, transport, advance } = await queue(t);
      const next = { ...other, title: 'Second chat' };
      double.talk({ ...next, busy: true });
      const second = transport.textFix('Follow up on the job.');
      await settle();
      assert.deepEqual(await transport.queueFix(second, next.id), { why: 'replace' });
      assert.equal(transport.chatQueue().waiting.title, A.title);
      assert.deepEqual(await transport.queueFix(second, next.id, true), { queued: true });
      assert.equal(transport.chatQueue().waiting.title, next.title);
      double.talk(A);
      await advance(2000);
      assert.deepEqual(double.sends, []);
      double.talk(next);
      await settle();
      await advance(2000);
      assert.deepEqual(double.sends, [{ text: second.prompt, send: true }]);
      assert.deepEqual(double.destinations, [next.id]);
    });
  });
});
