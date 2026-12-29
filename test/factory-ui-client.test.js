'use strict';

require('./helpers/tmp-clean.js');
// The local app's data layer: one set of adapter tests against a fetch double (browser) and an SDK double
// (OpenChamber panel), then the shared client.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
let dir;
let client;
let browser;
let panel;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ui-client-'));
  const put = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  const copy = (name) => put(name, fs.readFileSync(path.join(ROOT, name), 'utf8'));
  put('package.json', '{"type":"module"}');
  for (const name of ['internal/factoryui/web/app/client.js', 'internal/factoryui/web/app/browser.js', 'internal/factoryui/web/app/diagram.js', 'internal/factoryui/web/app/diagram-frame.js', 'extensions/factory/src/panel.js']) copy(name);
  put('internal/factoryui/web/app/app.js', 'export function start() {}');
  put('node_modules/@openchamber/sdk/package.json', '{"type":"module","exports":"./index.js"}');
  put('node_modules/@openchamber/sdk/index.js', 'export function connectHost() {}');
  const load = (name) => import(pathToFileURL(path.join(dir, name)).href);
  client = await load('internal/factoryui/web/app/client.js');
  browser = await load('internal/factoryui/web/app/browser.js');
  panel = await load('extensions/factory/src/panel.js');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const INC = '2d03e76ae03bdf69019904eda2474d1e';
const JOB = { id: '001-demo', incarnation: INC, stage: 'needs-human', pending: [{ decisionID: 'd1', contentDigest: 'sha256:a' }] };
const PREFS = { theme: 'dark', view: 'board', showClosed: true, collapsed: ['review'], needsView: 'board' };
const BODY = { job: '001-demo', incarnation: INC, decisionID: 'd1', viewedDigest: 'sha256:a', replyID: 'ui-1', answer: { selected: ['approve'], feedback: '' } };
const RECEIPT = { replyID: 'ui-1', decisionID: 'd1', actor: 'local-browser', channel: 'local-browser', timestamp: '2026-12-28T18:31:00Z', outcome: 'recorded' };

const encode = (value) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
const json = (status, value) => ({ status, bytes: encode(value) });
const failure = (status, code) => json(status, { error: { code, message: `No: ${code}.` } });

// The server both doubles talk to. `server.next` overrides one reply; 'drop' loses it after receipt.
function fakeServer() {
  const server = {
    requests: [],
    next: null,
    job: structuredClone(JOB),
    handle(request) {
      server.requests.push(request);
      const override = server.next;
      server.next = null;
      if (override) return override;
      const { method, path: route } = request;
      if (route === '/api/pair') return json(200, { token: 'token-1' });
      if (route === '/api/jobs') return json(200, { schemaVersion: 1, projectName: request.directory ?? 'demo', jobs: [{ id: server.job.id, incarnation: server.job.incarnation }] });
      if (route === `/api/jobs/${server.job.id}`) return json(200, server.job);
      if (route.startsWith('/api/jobs/001-demo/')) return { status: 200, bytes: encode('ok\n') };
      if (route === '/api/answer') return json(200, { ...RECEIPT, replyID: JSON.parse(request.body).replyID });
      if (route === '/api/cleanup/preview') return json(200, { ...JSON.parse(request.body), digest: 'sha256:p', jobs: [], skipped: [] });
      if (route === '/api/cleanup') return json(200, { action: 'prune', done: ['001-demo'], failed: [] });
      if (route === '/api/preferences') return json(200, { writable: true, preferences: method === 'PUT' ? JSON.parse(request.body) : PREFS });
      return failure(404, 'not_found');
    },
  };
  return server;
}

function memoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function fetchDouble() {
  const server = fakeServer();
  const win = {
    opened: [],
    copied: [],
    sessionStorage: memoryStorage(),
    open: (...args) => win.opened.push(args),
    navigator: { clipboard: { writeText: async (text) => win.copied.push(text) } },
    async fetch(url, options) {
      assert.match(url, /^\/api\//, 'only same-origin API paths');
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      const reply = server.handle({ method: options.method, path: url, headers: options.headers, body: options.body, incarnation: options.headers['X-Factory-Incarnation'] });
      if (reply === 'drop') throw new TypeError('network');
      return { status: reply.status, arrayBuffer: async () => reply.bytes.slice().buffer };
    },
  };
  const transport = browser.createBrowserTransport(win);
  return { server, transport, win, opened: () => win.opened.map((a) => a[0]), copied: () => win.copied };
}

function sdkDouble({ directory = '/work/demo', features = { serviceBytes: true } } = {}) {
  const server = fakeServer();
  const listeners = { ready: [], directory: [] };
  const opened = [];
  const copied = [];
  const host = {
    onReady(fn) { listeners.ready.push(fn); queueMicrotask(() => fn({ directory, features })); return () => {}; },
    onDirectory(fn) { listeners.directory.push(fn); return () => {}; },
    async serviceRequest(payload) {
      assert.equal(payload.responseType, 'bytes');
      assert.ok(payload.query.directory, 'no project means no call');
      if (payload.method === 'GET') assert.equal(payload.body, undefined);
      const reply = server.handle({ ...payload, directory: payload.query.directory, incarnation: payload.query.incarnation });
      if (reply === 'drop') throw Object.assign(new Error('lost'), { code: 'REQUEST_FAILED' });
      if (reply.hold) await reply.hold;
      return reply;
    },
    openUrl: async (url) => opened.push(url),
    writeClipboard: async (text) => copied.push(text),
  };
  const transport = panel.createPanelTransport(host);
  const switchTo = (next) => listeners.directory.forEach((fn) => fn(next));
  return { server, transport, host, switchTo, opened: () => opened, copied: () => copied };
}

for (const [name, make] of [['browser (fetch)', fetchDouble], ['panel (SDK)', sdkDouble]]) {
  describe(`adapter: ${name}`, () => {
    const paired = async () => {
      const env = make();
      await env.transport.pair('c'.repeat(43));
      env.server.requests.length = 0;
      return env;
    };
    const rejects = (promise, expected) => assert.rejects(promise, (error) => {
      for (const [key, value] of Object.entries(expected)) assert.equal(error[key], value, key);
      return true;
    });

    it('passes analytics not-ready and real errors through without a transport retry', async () => {
      const { transport, server } = await paired();
      for (const [status, code] of [[503, 'analytics_not_ready'], [403, 'analytics_permission'], [409, 'analytics_erase_unfinished']]) {
        server.next = failure(status, code);
        await rejects(transport.enableAnalytics(), { status, code });
      }
      assert.deepEqual(server.requests.map((r) => r.path), Array(3).fill('/api/analytics/on'));
    });

    it('reads the list, a job and preferences', async () => {
      const { transport, server } = await paired();
      assert.equal((await transport.list()).jobs[0].id, '001-demo');
      assert.equal((await transport.job('001-demo')).incarnation, INC);
      assert.deepEqual(await transport.preferences(), { writable: true, preferences: PREFS });
      assert.deepEqual(server.requests.map((r) => `${r.method} ${r.path}`), ['GET /api/jobs', 'GET /api/jobs/001-demo', 'GET /api/preferences']);
    });

    it('reads and answers the job of an exercise only on the exercise’s own routes', async () => {
      const { transport, server } = await paired();
      const id = 'e'.repeat(32);
      const at = `/api/evals/exercise/${id}/jobs/001-demo`;
      const body = { job: '001-demo', incarnation: INC, decisionID: 'dec_1', viewedDigest: 'd', replyID: 'ui-1', answer: { selected: ['a'], feedback: '' } };
      await transport.job('001-demo', id).catch(() => {});
      await transport.document({ job: '001-demo', incarnation: INC, decisionID: 'dec_1', id: 'in_1', exercise: id }).catch(() => {});
      await transport.answer(body, id).catch(() => {});
      await transport.exerciseNews(7).catch(() => {});
      assert.deepEqual(server.requests.map((r) => [r.method, r.path, r.query?.after]), [['GET', at, undefined], ['GET', `${at}/decisions/dec_1/inputs/in_1`, undefined],
        ['POST', '/api/evals/exercise', undefined], name.startsWith('panel') ? ['GET', '/api/evals/exercise', '7'] : ['GET', '/api/evals/exercise?after=7', undefined]]);
      assert.deepEqual(JSON.parse(server.requests[2].body), { action: 'answer', id, ...body });
    });
    it('returns file bytes from the artifact or the decision input route', async () => {
      const { transport, server } = await paired();
      const bytes = await transport.document({ job: '001-demo', incarnation: INC, id: 'att_1' });
      assert.equal(new TextDecoder().decode(bytes), 'ok\n');
      await transport.document({ job: '001-demo', incarnation: INC, decisionID: 'd1', id: 'att_1' });
      assert.deepEqual(server.requests.map((r) => [r.path, r.incarnation]), [
        ['/api/jobs/001-demo/artifacts/att_1', INC], ['/api/jobs/001-demo/decisions/d1/inputs/att_1', INC]]);
    });

    it('returns JSON file contents as bytes, not as a value', async () => {
      const { transport, server } = await paired();
      server.next = { status: 200, bytes: encode('{"error":1}') };
      assert.equal(new TextDecoder().decode(await transport.document({ job: '001-demo', incarnation: INC, id: 'a' })), '{"error":1}');
    });

    it('refuses names that could change the route, without a request', async () => {
      const { transport, server } = await paired();
      for (const id of ['..', '.', 'a/b', 'a%2fb', 'a?b', '', 'a#b', undefined]) {
        await rejects(transport.job(id), { code: 'invalid_request' });
        await rejects(transport.document({ job: '001-demo', incarnation: INC, id }), { code: 'invalid_request' });
      }
      assert.equal(server.requests.length, 0);
    });

    it('sends the answer body as given and resolves receipts, also on 409 and 422', async () => {
      const { transport, server } = await paired();
      assert.deepEqual(await transport.answer(BODY), RECEIPT);
      assert.equal(server.requests[0].body, JSON.stringify(BODY));
      for (const [status, outcome] of [[422, 'rejected'], [409, 'superseded']]) {
        server.next = json(status, { ...RECEIPT, outcome, reason: 'x' });
        assert.equal((await transport.answer(BODY)).outcome, outcome);
      }
    });

    it('rejects common failures with status, code and message', async () => {
      const { transport, server } = await paired();
      server.next = failure(409, 'changed');
      await rejects(transport.answer(BODY), { status: 409, code: 'changed', uncertain: false });
      server.next = failure(404, 'not_found');
      await rejects(transport.document({ job: '001-demo', incarnation: INC, id: 'a' }), { status: 404, code: 'not_found', message: 'No: not_found.', uncertain: false });
      server.next = failure(503, 'unavailable');
      await rejects(transport.list(), { status: 503, uncertain: false });
      server.next = { status: 500, bytes: encode('<html>') };
      await rejects(transport.job('001-demo'), { status: 500, code: 'internal' });
    });

    it('marks a write without a clear reply uncertain, and retries it byte for byte', async () => {
      const { transport, server } = await paired();
      server.next = 'drop';
      await rejects(transport.answer(BODY), { status: 0, uncertain: true });
      assert.equal((await transport.answer(BODY)).replyID, 'ui-1');
      assert.equal(server.requests[0].body, server.requests[1].body);
      for (const reply of [failure(503, 'unavailable'), { status: 200, bytes: encode('half') }, json(200, { ...RECEIPT, replyID: 'other' })]) {
        server.next = reply;
        await rejects(transport.answer(BODY), { uncertain: true });
      }
      server.next = 'drop';
      await rejects(transport.list(), { status: 0, uncertain: false });
    });

    it('previews and runs a cleanup with exactly the contract\'s keys, and never repeats it', async () => {
      const { transport, server } = await paired();
      const choice = { action: 'prune', all: true, abandoned: false };
      assert.equal((await transport.previewCleanup({ ...choice, extra: 1 })).digest, 'sha256:p');
      assert.deepEqual((await transport.runCleanup({ ...choice, digest: 'sha256:p', extra: 1 })).done, ['001-demo']);
      assert.deepEqual(server.requests.map((r) => [r.method, r.path, JSON.parse(r.body)]), [
        ['POST', '/api/cleanup/preview', choice], ['POST', '/api/cleanup', { ...choice, digest: 'sha256:p' }]]);
      server.next = failure(409, 'changed');
      await rejects(transport.runCleanup({ ...choice, digest: 'sha256:p' }), { status: 409, code: 'changed', uncertain: false });
      server.next = 'drop';
      await rejects(transport.runCleanup({ ...choice, digest: 'sha256:p' }), { uncertain: true });
      server.next = 'drop';
      await rejects(transport.previewCleanup(choice), { uncertain: false });
      assert.equal(server.requests.length, 5);
    });

    it('sends only allowed preference changes', async () => {
      const { transport, server } = await paired();
      await transport.savePreferences({ view: 'board', fold: { review: true }, extra: 1 });
      assert.deepEqual(JSON.parse(server.requests[0].body), { view: 'board', fold: { review: true } });
      assert.equal(server.requests[0].method, 'PUT');
    });

    it('opens only HTTPS links, copies text and keeps drafts', async () => {
      const env = await paired();
      for (const url of ['http://example.com', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc', 'https://u:p@example.com', 'nonsense']) {
        await rejects(env.transport.external(url), { code: 'invalid_request' });
      }
      await env.transport.external('https://example.com/issues/1');
      await env.transport.external('https://github.com/ninjasitm/ai-assisted-dev-toolkit/issues');
      await env.transport.external('https://ninjasitm.com/');
      await env.transport.external('https://github.com/ninjasitm/ai-assisted-dev-toolkit#using-the-factory-app');
      assert.deepEqual(env.opened(), ['https://example.com/issues/1', 'https://github.com/ninjasitm/ai-assisted-dev-toolkit/issues', 'https://ninjasitm.com/', 'https://github.com/ninjasitm/ai-assisted-dev-toolkit#using-the-factory-app']);
      await env.transport.copy('/factory start 001');
      assert.deepEqual(env.copied(), ['/factory start 001']);
      const { drafts } = env.transport;
      assert.equal(drafts.get('k'), null);
      drafts.set('k', { text: 'mine' });
      assert.deepEqual(drafts.get('k'), { text: 'mine' });
      drafts.delete('k');
      assert.equal(drafts.get('k'), null);
    });
  });
}

describe('browser pairing', () => {
  it('has no access before pairing, sends the token after, and forgets a refused one', async () => {
    const { transport, server, win } = fetchDouble();
    assert.equal(transport.paired(), false);
    await assert.rejects(transport.list(), { status: 401 });
    assert.equal(server.requests.length, 0);
    await transport.pair('code-1');
    assert.deepEqual(JSON.parse(server.requests[0].body), { code: 'code-1' });
    assert.equal(server.requests[0].headers['X-Factory-Token'], undefined);
    await transport.list();
    assert.equal(server.requests[1].headers['X-Factory-Token'], 'token-1');
    assert.equal(browser.createBrowserTransport(win).paired(), true, 'a reload keeps the pairing');
    server.next = failure(401, 'pair_required');
    await assert.rejects(transport.list(), { status: 401 });
    assert.equal(transport.paired(), false);
  });

  it('takes the code out of the address and leaves routes alone', () => {
    const replaced = [];
    const at = (hash) => browser.takeCode({ location: { hash, pathname: '/' }, history: { replaceState: (...a) => replaced.push(a[2]) } });
    assert.equal(at('#Qd7m3gYRF_ZghFH9NaeiKLYLUOv0mppORkjxP3EEZcw'), 'Qd7m3gYRF_ZghFH9NaeiKLYLUOv0mppORkjxP3EEZcw');
    assert.equal(at('#/jobs/item/001-demo'), null);
    assert.equal(at(''), null);
    assert.deepEqual(replaced, ['/']);
  });

  it('reads the newer draft from memory once storage is full', () => {
    const storage = memoryStorage();
    const { drafts } = browser.createBrowserTransport({ sessionStorage: storage });
    drafts.set('k', 'older');
    storage.setItem = () => { throw new Error('QuotaExceededError'); };
    drafts.set('k', 'newer');
    assert.equal(drafts.get('k'), 'newer');
    drafts.delete('k');
    assert.equal(drafts.get('k'), null);
  });

  it('keeps drafts in memory when storage is blocked', () => {
    const blocked = { get sessionStorage() { throw new Error('blocked'); } };
    const { drafts } = browser.createBrowserTransport(blocked);
    drafts.set('k', 1);
    assert.equal(drafts.get('k'), 1);
  });
});

describe('createClient', () => {
  const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
  const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  function stub(overrides = {}) {
    return {
      list: async () => ({ jobs: [structuredClone(JOB)] }),
      job: async (id) => ({ ...structuredClone(JOB), id }),
      preferences: async () => ({ writable: true, preferences: PREFS }),
      ...overrides,
    };
  }
  const run = async (transport, fn) => {
    const made = client.createClient(transport);
    try { await tick(); await fn(made); } finally { made.dispose(); }
  };

  it('loads the view and preferences, and notifies only on change', () => run(stub(), async (c) => {
    let calls = 0;
    const off = c.subscribe(() => { calls += 1; });
    assert.deepEqual(c.getState().preferences, PREFS);
    assert.equal(c.getState().writable, true);
    assert.ok(c.getState().checkedAt);
    await c.refresh();
    await c.refresh();
    assert.equal(calls, 0);
    await c.open('001-demo');
    assert.equal(c.getState().job.id, '001-demo');
    assert.ok(calls > 0);
    off();
  }));

  it('keeps the previous views on error, marks them stale, and recovers on retry', async () => {
    let broken = false;
    await run(stub({ list: async () => { if (broken) throw { status: 503, code: 'unavailable' }; return { jobs: [1] }; } }), async (c) => {
      broken = true;
      await c.refresh();
      assert.equal(c.getState().stale, true);
      assert.deepEqual(c.getState().view.jobs, [1]);
      assert.equal(c.getState().error.code, 'unavailable');
      broken = false;
      await c.refresh();
      assert.equal(c.getState().stale, false);
      assert.equal(c.getState().error, null);
    });
  });

  it('opens the job of an exercise, which no list has, and forgets the exercise with it', async () => {
    const asked = [];
    await run(stub({ list: async () => ({ jobs: [] }), job: async (...args) => { asked.push(args); return { ...JOB, id: args[0] }; },
      document: async (ref) => { asked.push(ref.exercise); return new Uint8Array(); }, answer: async (...args) => { asked.push(args.length); return { outcome: 'recorded' }; } }), async (c) => {
      await c.open('a', 'x1');
      assert.equal(c.getState().job.id, 'a');
      assert.equal(c.getState().stale, false);
      await c.document({ job: 'a', incarnation: JOB.incarnation, id: 'f' });
      await c.answer({ job: 'a' });
      assert.deepEqual(asked.slice(0, 3), [['a', 'x1'], 'x1', 2]);
      asked.length = 0;
      await c.open('b');
      assert.deepEqual(asked.at(-1), ['b']);
    });
  });

  it('discards a late job that is no longer open', async () => {
    const slow = deferred();
    const list = async () => ({ jobs: ['a', 'b'].map((id) => ({ ...JOB, id })) });
    await run(stub({ list, job: (id) => (id === 'a' ? slow.promise : Promise.resolve({ ...JOB, id })) }), async (c) => {
      const first = c.open('a');
      await c.open('b');
      slow.resolve({ ...JOB, id: 'a' });
      await first;
      assert.equal(c.getState().job.id, 'b');
    });
  });

  it('discards a read that began before an answer, and refreshes after it', async () => {
    const reads = [];
    let answered = false;
    const transport = stub({
      list: () => { const d = deferred(); reads.push({ d, answered }); return d.promise; },
      answer: async () => { answered = true; return RECEIPT; },
    });
    await run(transport, async (c) => {
      assert.deepEqual(await c.answer(BODY), RECEIPT);
      assert.equal(reads.length, 2);
      reads[1].d.resolve({ jobs: ['after'] });
      await tick();
      reads[0].d.resolve({ jobs: ['before'] });
      await tick();
      assert.deepEqual(c.getState().view.jobs, ['after']);
    });
  });

  it('runs a cleanup once and reads again, also when the reply was lost', async () => {
    let runs = 0;
    let reads = 0;
    const lost = { status: 0, uncertain: true };
    await run(stub({ list: async () => { reads += 1; return { jobs: [] }; }, runCleanup: async () => { runs += 1; throw lost; } }), async (c) => {
      reads = 0;
      await assert.rejects(c.runCleanup({ action: 'prune', all: false, abandoned: false, digest: 'd' }), lost);
      await tick();
      assert.deepEqual([runs, reads], [1, 1]);
    });
  });

  it('drops a removed job, and pairs again after a 401', async () => {
    let status = 404;
    await run(stub({ job: async () => { throw { status, code: 'x' }; }, pair: async () => {} }), async (c) => {
      await c.open('gone');
      assert.equal(c.getState().job, null);
      assert.equal(c.getState().stale, false);
      status = 401;
      await c.refresh();
      assert.equal(c.getState().paired, false);
      status = 404;
      await c.pair('code');
      await tick();
      assert.equal(c.getState().paired, true);
    });
  });

  it('refuses a file that belongs to an older job version or a gone decision', async () => {
    const gate = { current: null };
    await run(stub({ document: () => gate.current.promise }), async (c) => {
      await c.open('001-demo');
      for (const ref of [{ job: '001-demo', incarnation: 'old', id: 'a' }, { job: '001-demo', incarnation: INC, decisionID: 'gone', id: 'a' }]) {
        gate.current = deferred();
        const read = c.document(ref);
        gate.current.resolve(new Uint8Array(1));
        await assert.rejects(read, { code: 'stale' });
      }
      gate.current = deferred();
      const read = c.document({ job: '001-demo', incarnation: INC, decisionID: 'd1', id: 'a' });
      gate.current.resolve(new Uint8Array([7]));
      assert.deepEqual(await read, new Uint8Array([7]));
    });
  });

  it('keeps defaults and tries preferences again when they fail', async () => {
    let broken = true;
    await run(stub({ preferences: async () => { if (broken) throw { status: 500 }; return { writable: true, preferences: PREFS }; } }), async (c) => {
      assert.equal(c.getState().preferences.theme, 'system');
      assert.equal(c.getState().writable, false);
      assert.equal(c.getState().stale, false);
      broken = false;
      await c.refresh();
      assert.equal(c.getState().preferences.theme, 'dark');
    });
  });

  const detail = (incarnation, digest) => ({ id: '001-demo', incarnation, pending: [{ decisionID: 'd1', contentDigest: digest }] });

  for (const [what, next] of [['incarnation', detail('new', 'sha256:a')], ['decision digest', detail(INC, 'sha256:b')]]) {
    it(`discards a read whose list and job disagree on the ${what}, and reads again`, async () => {
      let listed = detail(INC, 'sha256:a');
      let opened = listed;
      let reads = 0;
      await run(stub({ list: async () => ({ jobs: [listed] }), job: async () => { reads += 1; return opened; } }), async (c) => {
        await c.open('001-demo');
        const before = c.getState();
        listed = next; // the detail lags behind
        reads = 0;
        await c.refresh();
        assert.equal(c.getState().stale, true, 'answering is off');
        assert.deepEqual([c.getState().view, c.getState().job], [before.view, before.job], 'nothing of the mixed read is shown');
        assert.equal(reads, 2, 'read again at once, and only once');
        opened = next;
        await c.refresh();
        assert.equal(c.getState().stale, false);
        assert.deepEqual(c.getState().job, next);
      });
    });
  }

  it('refuses a file whose decision changed content while it loaded', async () => {
    let now = detail(INC, 'sha256:a');
    const gate = deferred();
    await run(stub({ list: async () => ({ jobs: [now] }), job: async () => now, document: () => gate.promise }), async (c) => {
      await c.open('001-demo');
      const read = c.document({ job: '001-demo', incarnation: INC, decisionID: 'd1', id: 'a' });
      now = detail(INC, 'sha256:b');
      await c.refresh();
      gate.resolve(new Uint8Array(1));
      await assert.rejects(read, { code: 'stale' });
    });
  });

  it('keeps the new project\'s settings when a save from the old one answers late', async () => {
    const save = deferred();
    let switchProject;
    let current = PREFS;
    const transport = stub({
      onProject: (fn) => { switchProject = fn; },
      preferences: async () => ({ writable: true, preferences: current }),
      savePreferences: () => save.promise,
    });
    await run(transport, async (c) => {
      const saving = c.savePreferences(PREFS);
      current = { ...PREFS, theme: 'light' };
      switchProject();
      await tick();
      save.resolve({ writable: false, preferences: PREFS });
      await saving;
      assert.equal(c.getState().preferences.theme, 'light');
      assert.equal(c.getState().writable, true);
    });
  });

  it('passes a "not needed" mark on to the transport', async () => {
    const sent = [];
    const transport = stub({ markNotNeeded: async (body) => { sent.push(body); return { setup: null }; } });
    await run(transport, async (c) => {
      const body = { project: 'p', id: 'design.guide', notNeeded: true };
      assert.deepEqual(await c.markNotNeeded(body), { setup: null });
      assert.deepEqual(sent, [body]);
    });
  });

  it('refreshes every two seconds, pauses while hidden, and resumes when shown', async () => {
    const real = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, document: globalThis.document };
    const timers = new Set();
    let now = 0;
    globalThis.setInterval = (fn, ms) => { const timer = { fn, ms, due: now + ms }; timers.add(timer); return timer; };
    globalThis.clearInterval = (timer) => timers.delete(timer);
    const listeners = new Set();
    globalThis.document = {
      hidden: false,
      addEventListener: (type, fn) => { if (type === 'visibilitychange') listeners.add(fn); },
      removeEventListener: (type, fn) => listeners.delete(fn),
    };
    const advance = async (ms) => {
      for (const end = now + ms; now < end;) {
        now += 100;
        for (const timer of timers) if (timer.due === now) { timer.due += timer.ms; timer.fn(); }
        await tick(0);
      }
    };
    const show = async (hidden) => { document.hidden = hidden; listeners.forEach((fn) => fn()); await tick(0); };
    let reads = 0;
    let made;
    try {
      made = client.createClient(stub({ list: async () => { reads += 1; return { jobs: [] }; } }));
      await advance(100);
      assert.equal(reads, 1);
      await advance(1800);
      assert.equal(reads, 1, 'not before two seconds');
      await advance(100);
      assert.equal(reads, 2);
      await advance(4000);
      assert.equal(reads, 4);
      await show(true);
      await advance(10000);
      assert.equal(reads, 4, 'nothing while hidden');
      await show(false);
      assert.equal(reads, 5, 'at once when shown');
      made.dispose();
      assert.deepEqual([timers.size, listeners.size], [0, 0]);
    } finally {
      made?.dispose();
      Object.assign(globalThis, real);
      if (!real.document) delete globalThis.document;
    }
  });
});

describe('Analytics activation retries', () => {
  async function exercise(results, leave = false) {
    let now = 0, calls = 0, active = true; const waits = [], notices = [];
    const run = () => { const value = results[calls++]; if (value?.code) return Promise.reject(value); return Promise.resolve(value); };
    const value = await client.analyticsActivation(run, () => active, () => notices.push('waiting'), {
      now: () => now, wait: async (ms) => { waits.push(ms); now += ms; if (leave) active = false; },
    });
    return { value, calls, waits, notices };
  }
  for (const count of [1, 2, 3]) it(`succeeds on attempt ${count}`, async () => {
    const errors = Array.from({ length: count - 1 }, () => ({ code: 'unavailable', status: 503 }));
    const out = await exercise([...errors, { enabled: true }]);
    assert.equal(out.calls, count); assert.equal(out.value.enabled, true);
    assert.deepEqual(out.waits, [500, 1500].slice(0, count - 1));
  });
  it('stops after three transient failures', async () => {
    await assert.rejects(exercise(Array(3).fill({ code: 'unavailable', status: 503 })), (e) => e.code === 'unavailable');
  });
  it('does not retry unfinished erase or definite failures', async () => {
    const out = await exercise([{ enabled: false, error: 'erase', left: ['x'] }]); assert.equal(out.calls, 1);
    await assert.rejects(exercise([{ code: 'pair_required', status: 401 }]), (e) => e.code === 'pair_required');
  });
  it('does not send another request after the project changes', async () => {
    const out = await exercise([{ code: 'unavailable', status: 0 }], true); assert.equal(out.calls, 1);
  });
  it('waits for not-ready without consuming attempts, but times out', async () => {
    const out = await exercise([{ code: 'analytics_not_ready', status: 503 }, { code: 'analytics_not_ready', status: 503 }, { enabled: true }]);
    assert.equal(out.calls, 3); assert.deepEqual(out.notices, ['waiting']);
    await assert.rejects(exercise(Array(50).fill({ code: 'analytics_not_ready', status: 503 })), (e) => e.code === 'analytics_not_ready_timeout');
  });
});

describe('Analytics report readiness', () => {
  it('waits with a growing clock and returns the report', async () => {
    let n = 0, time = 0; const waits = []; let notices = 0;
    const got = await client.analyticsReportWhenReady(async () => { if (n++ < 2) throw { code: 'analytics_not_ready' }; return { enabled: true }; }, () => true, () => { notices++; }, { now: () => time, wait: async (ms) => { waits.push(ms); time += ms; } });
    assert.equal(got.enabled, true); assert.deepEqual(waits, [500, 1500]); assert.equal(notices, 1);
  });
  it('stops waiting after thirty seconds or leaving', async () => {
    let time = 0, active = true, calls = 0;
    const run = () => { calls++; throw { code: 'analytics_not_ready' }; };
    await assert.rejects(client.analyticsReportWhenReady(run, () => active, () => {}, { now: () => time, wait: async (ms) => { time += ms; } }), (e) => e.code === 'analytics_not_ready_timeout');
    time = 0; calls = 0;
    await client.analyticsReportWhenReady(run, () => active, () => {}, { now: () => time, wait: async () => { active = false; } });
    assert.equal(calls, 1);
  });
});
