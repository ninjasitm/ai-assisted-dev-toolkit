'use strict';

require('./helpers/tmp-clean.js');
// The OpenChamber extension: its service run from the installed package layout against real child
// processes, and the built panel. Live OpenChamber is not covered here.

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extensions', 'factory');
const dist = require('../scripts/v7-dist.js');
const { hostTarget } = require('../bin/engine.js');
const builder = require('../scripts/build-factory-panel.js');

const TOKEN = 'host-bearer';
const windows = process.platform === 'win32';
const hasGo = spawnSync('go', ['version']).status === 0;

// A stand-in for `nitm factory ui --launcher`: it answers with what it was asked.
const STUB = `#!/usr/bin/env node
const http = require('http'), fs = require('fs');
const token = require('crypto').randomBytes(32).toString('base64url');
let writes = 0;
if (fs.existsSync('broken')) { console.log('{"v":1,"type":"ready","origin":"http://10.0.0.1:1","token":"x"}'); setInterval(() => {}, 1000); }
else {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.headers['x-factory-token'] !== token) return res.writeHead(401).end();
      if (req.method !== 'GET') writes += 1;
      if (body.includes('"crash"')) process.exit(1);
      const headers = { ...req.headers }; delete headers['x-factory-token'];
      const value = { pid: process.pid, cwd: process.cwd(), argv: process.argv.slice(2), url: req.url, method: req.method, headers, body, writes,
        leaked: Object.keys(process.env).filter((k) => k.startsWith('OPENCHAMBER_')) };
      setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value)), fs.existsSync('slow') ? 300 : 0);
    });
  });
  server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ v: 1, type: 'ready', origin: 'http://127.0.0.1:' + server.address().port, token })));
  process.stdin.on('data', (d) => { if (String(d).includes('stop')) process.exit(0); });
  process.stdin.on('end', () => process.exit(0));
}
`;

let base;
const made = [];
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { stdio: 'ignore' });
function repo(name) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'start');
  return fs.realpathSync(dir);
}

// The unpacked npm package as far as the service needs it, with a bundle that passes verification.
function install(name, engineBytes) {
  const pkg = path.join(base, name);
  for (const file of ['package.json', 'bin/engine.js', 'bin/setup-facts-link.js', 'scripts/v7-dist.js', 'extensions/factory/service/main.js']) {
    fs.mkdirSync(path.dirname(path.join(pkg, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(pkg, file));
  }
  const bundle = path.join(pkg, 'bin', 'nitm-engine');
  fs.mkdirSync(bundle);
  const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  const artifacts = dist.targets.map((target) => {
    const file = `nitm-${target}${target.startsWith('windows-') ? '.exe' : ''}`;
    const bytes = target === hostTarget() ? engineBytes : Buffer.from(target);
    fs.writeFileSync(path.join(bundle, file), bytes);
    return { target, file, sha256: sha(bytes) };
  });
  const manifest = JSON.stringify({ schema: 1, goVersion: 'go1.22', sourceRevision: 'a'.repeat(40), artifacts });
  fs.writeFileSync(path.join(bundle, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(pkg, 'bin', 'nitm-engine.sha256'), `${sha(manifest)}\n`);
  return pkg;
}

const serviceFile = (pkg) => path.join(pkg, 'extensions', 'factory', 'service', 'main.js');

async function start(pkg, options = {}) {
  const { createService } = require(serviceFile(pkg));
  const service = createService({ token: TOKEN, engineModule: path.join(pkg, 'bin', 'engine.js'), ...options });
  await new Promise((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  made.push(service);
  return service;
}

function call(service, route, { directory, query = {}, method = 'GET', body, bearer = TOKEN, type = 'application/json', port } = {}) {
  const params = new URLSearchParams({ ...(directory === undefined ? {} : { directory }), ...query }).toString();
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port: port ?? service.server.address().port, method, agent: false,
      path: params ? `${route}?${params}` : route,
      headers: { authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { 'content-type': type, 'content-length': Buffer.byteLength(body) }) },
    }, (reply) => {
      const chunks = [];
      reply.on('data', (c) => chunks.push(c));
      reply.on('end', () => {
        const bytes = Buffer.concat(chunks);
        let value = null;
        try { value = JSON.parse(bytes); } catch { /* not JSON */ }
        resolve({ status: reply.statusCode, value, bytes });
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const freePort = () => new Promise((resolve) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
const copies = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('nitm-factory-ui-'));

before(() => { base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory ui ext-'))); });
afterEach(async () => { await Promise.all(made.splice(0).map((s) => s.close())); });
after(() => fs.rmSync(base, { recursive: true, force: true }));

describe('factory extension service', { skip: windows && 'the stand-in engine is a script' }, () => {
  let pkg;
  let one;
  let tree;
  before(() => {
    pkg = install('package', Buffer.from(STUB));
    one = repo('one');
    tree = path.join(base, 'one-tree');
    git(one, 'worktree', 'add', '-q', tree);
    fs.mkdirSync(path.join(one, 'sub'));
  });

  it('forwards only the fixed routes, with its own token and nothing from the query', async () => {
    const service = await start(pkg, { env: { ...process.env, OPENCHAMBER_SERVICE_TOKEN: TOKEN } });
    const list = await call(service, '/api/jobs', { directory: one });
    assert.equal(list.status, 200);
    assert.deepEqual(list.value.argv, ['factory', 'ui', '--launcher']);
    assert.equal(list.value.url, '/api/jobs');
    assert.deepEqual(list.value.leaked, []);
    assert.equal(list.value.headers.authorization, undefined);
    const file = await call(service, '/api/jobs/001-demo/artifacts/att_1', { directory: one, query: { incarnation: 'abc' } });
    assert.equal(file.value.headers['x-factory-incarnation'], 'abc');
    assert.equal(file.value.url, '/api/jobs/001-demo/artifacts/att_1');
    const on = await call(service, '/api/analytics/on', { directory: one, method: 'POST', body: '{}' });
    assert.deepEqual([on.status, on.value.url, on.value.body], [200, '/api/analytics/on', '{}']);
    assert.equal((await call(service, '/api/analytics/on', { directory: one })).status, 405);
    assert.equal((await call(service, '/api/analytics/on', { directory: one, method: 'POST', body: 'x'.repeat(1025) })).status, 413);
    const put = await call(service, '/api/preferences', { directory: one, method: 'PUT', body: '{"a":1}' });
    assert.equal(put.value.body, '{"a":1}');
    assert.equal(put.value.headers['content-type'], 'application/json');
  });

  it('refuses everything else before any engine starts', async () => {
    const service = await start(pkg);
    for (const [status, route, options] of [
      [403, '/health', { bearer: 'wrong' }], [403, '/api/jobs', { directory: one, bearer: '' }],
      [404, '/api/pair', { directory: one, method: 'POST', body: '{}' }], [404, '/', {}], [404, '/api/jobs/..', { directory: one }],
      [404, '/api/jobs/%2e%2e', { directory: one }], [405, '/api/jobs', { directory: one, method: 'POST', body: '{}' }],
      [400, '/api/jobs', {}], [400, '/api/jobs', { directory: one, query: { x: '1' } }], [400, '/api/jobs', { directory: 'relative' }],
      [400, '/api/jobs/001/artifacts/att_1', { directory: one }],
      [415, '/api/answer', { directory: one, method: 'POST', body: '{}', type: 'text/plain' }],
      [413, '/api/answer', { directory: one, method: 'POST', body: 'x'.repeat(33 * 1024) }],
    ]) {
      const reply = await call(service, route, options);
      assert.equal(reply.status, status, `${options.method ?? 'GET'} ${route}`);
    }
    assert.deepEqual((await call(service, '/health')).value, { ok: true });
    assert.deepEqual(service.engines(), []);
  });

  it('forwards the two cleanup routes as small JSON posts, and only those', async () => {
    const service = await start(pkg);
    for (const route of ['/api/cleanup/preview', '/api/cleanup']) {
      const sent = await call(service, route, { directory: one, method: 'POST', body: '{"action":"prune"}' });
      assert.deepEqual([sent.status, sent.value.url, sent.value.body], [200, route, '{"action":"prune"}']);
      assert.equal((await call(service, route, { directory: one })).status, 405);
      assert.equal((await call(service, route, { directory: one, method: 'POST', body: '{}', type: 'text/plain' })).status, 415);
      assert.equal((await call(service, route, { directory: one, method: 'POST', body: 'x'.repeat(257) })).status, 413);
    }
    assert.equal((await call(service, '/api/cleanup/other', { directory: one, method: 'POST', body: '{}' })).status, 404);
  });

  it('forwards only the eval routes with authentication and bounded JSON', async () => {
    const service = await start(pkg);
    const get = await call(service, '/api/evals', { directory: one });
    assert.deepEqual([get.status, get.value.url], [200, '/api/evals']);
    assert.equal((await call(service, '/api/evals', { directory: one, bearer: 'wrong' })).status, 403);
    for (const [route, limit] of [['/api/evals/check', 256], ['/api/evals/remove', 2048], ['/api/evals/remove/preview', 2048]]) {
      const reply = await call(service, route, { directory: one, method: 'POST', body: '{}' });
      assert.deepEqual([reply.status, reply.value.url, reply.value.body], [200, route, '{}']);
      assert.equal((await call(service, route, { directory: one })).status, 405);
      assert.equal((await call(service, route, { directory: one, method: 'POST', body: '{}', type: 'text/plain' })).status, 415);
      assert.equal((await call(service, route, { directory: one, method: 'POST', body: 'x'.repeat(limit + 1) })).status, 413);
    }
    assert.equal((await call(service, '/api/evals/other', { directory: one, method: 'POST', body: '{}' })).status, 404);
    assert.equal((await call(service, '/api/evals/erase', { directory: one, method: 'POST', body: '{}' })).status, 404);
  });

  it('forwards exactly the exercise routes', async () => {
    const service = await start(pkg);
    const id = 'e'.repeat(32);
    const at = '/api/evals/exercise';
    const news = await call(service, at, { directory: one, query: { after: '12' } });
    assert.deepEqual([news.status, news.value.url], [200, `${at}?after=12`]);
    const sent = await call(service, at, { directory: one, method: 'POST', body: '{"action":"stop"}' });
    assert.deepEqual([sent.status, sent.value.url, sent.value.body], [200, at, '{"action":"stop"}']);
    assert.equal((await call(service, `${at}/${id}/jobs/001`, { directory: one })).value.url, `${at}/${id}/jobs/001`);
    for (const file of [`${at}/${id}/jobs/001/artifacts/a`, `${at}/${id}/jobs/001/decisions/d/inputs/i`]) {
      const reply = await call(service, file, { directory: one, query: { incarnation: 'abc' } });
      assert.deepEqual([reply.value.url, reply.value.headers['x-factory-incarnation']], [file, 'abc']);
    }
    for (const [status, route, options] of [[400, at, {}], [400, at, { query: { after: '-1' } }], [400, at, { query: { after: '1&x=2' } }], [400, at, { query: { after: '1', x: '1' } }],
      [400, at, { query: { after: '1' }, method: 'POST', body: '{}' }], [400, '/api/evals', { query: { after: '1' } }], [404, `${at}/${id}`, {}], [404, `${at}/${id}/jobs`, {}],
      [404, `${at}/x/jobs/001`, {}], [404, `${at}/${id}/shell`, {}], [405, `${at}/${id}/jobs/001`, { method: 'POST', body: '{}' }], [405, at, { method: 'PUT', body: '{}' }],
      [413, at, { method: 'POST', body: 'x'.repeat(50177) }], [415, at, { method: 'POST', body: '{}', type: 'text/plain' }]]) {
      assert.equal((await call(service, route, { directory: one, ...options })).status, status, `${options.method ?? 'GET'} ${route} ${JSON.stringify(options.query)}`);
    }
  });

  it('shares one child per checkout, not between worktrees', async () => {
    const service = await start(pkg);
    const replies = await Promise.all([one, one, tree, path.join(one, 'sub')].map((directory) => call(service, '/api/jobs', { directory })));
    assert.equal(replies[0].value.pid, replies[1].value.pid);
    assert.equal(replies[0].value.pid, replies[3].value.pid);
    assert.notEqual(replies[0].value.pid, replies[2].value.pid);
    assert.equal(replies[2].value.cwd, fs.realpathSync(tree));
    assert.equal(service.engines().length, 2);
    const other = await call(service, '/api/jobs', { directory: repo('two') });
    assert.notEqual(other.value.pid, replies[0].value.pid);
    // The private copy goes once the engine is running.
    assert.deepEqual(copies(), []);
    const pids = service.engines();
    await service.close();
    await until(() => !pids.some(alive), 'engines stop with the service');
  });

  it('says what is wrong and what to do', async () => {
    const service = await start(pkg);
    fs.mkdirSync(path.join(base, 'plain'));
    const plain = await call(service, '/api/jobs', { directory: path.join(base, 'plain') });
    assert.equal(plain.value.error.code, 'not_a_repository');
    assert.match(plain.value.error.message, /Git checkout/);
    const bare = await start(pkg, { binDir: path.join(base, 'none') });
    const missing = await call(bare, '/api/jobs', { directory: one });
    assert.equal(missing.status, 424);
    assert.equal(missing.value.error.code, 'engine_missing');
    assert.match(missing.value.error.message, /Reinstall/);
    assert.ok(!JSON.stringify([plain.value, missing.value]).includes(base), 'no paths');
    assert.deepEqual([...service.engines(), ...bare.engines()], []);
  });

  it('refuses a child that does not report a loopback address', async () => {
    const service = await start(pkg);
    const dir = repo('broken');
    fs.writeFileSync(path.join(dir, 'broken'), '');
    const reply = await call(service, '/api/jobs', { directory: dir });
    assert.equal(reply.value.error.code, 'start_failed');
    await until(() => service.engines().length === 0, 'the child is killed');
  });

  it('stops an idle child and starts a new one on the next request', async () => {
    const service = await start(pkg, { idleMs: 100 });
    const first = (await call(service, '/api/jobs', { directory: one })).value.pid;
    await until(() => !alive(first), 'idle shutdown');
    const second = await call(service, '/api/jobs', { directory: one });
    assert.equal(second.status, 200);
    assert.notEqual(second.value.pid, first);
  });

  it('recovers from a crashed child and never sends a write twice', async () => {
    const service = await start(pkg);
    const first = (await call(service, '/api/jobs', { directory: one })).value.pid;
    process.kill(first, 'SIGKILL');
    await until(() => service.engines().length === 0, 'the crash is noticed');
    const second = (await call(service, '/api/jobs', { directory: one })).value.pid;
    assert.notEqual(second, first);
    const lost = await call(service, '/api/answer', { directory: one, method: 'POST', body: '{"feedback":"crash"}' });
    assert.equal(lost.status, 503);
    assert.equal(lost.value.error.code, 'unavailable');
    const next = await call(service, '/api/answer', { directory: one, method: 'POST', body: '{}' });
    assert.equal(next.value.writes, 1, 'the new child saw only the new write');
  });

  it('keeps two windows apart through a project switch during a request', async () => {
    const service = await start(pkg);
    const slow = repo('slow');
    fs.writeFileSync(path.join(slow, 'slow'), '');
    const scratch = path.join(base, 'panel-modules');
    for (const [name, value] of [
      ['package.json', '{"type":"module"}'],
      ['internal/factoryui/web/app/app.js', 'export function start() {}'],
      ['node_modules/@openchamber/sdk/package.json', '{"type":"module","exports":"./index.js"}'],
      ['node_modules/@openchamber/sdk/index.js', 'export function connectHost() {}'],
      ...['internal/factoryui/web/app/client.js', 'internal/factoryui/web/app/diagram.js', 'internal/factoryui/web/app/diagram-frame.js', 'extensions/factory/src/panel.js'].map((f) => [f, fs.readFileSync(path.join(ROOT, f), 'utf8')]),
    ]) {
      fs.mkdirSync(path.dirname(path.join(scratch, name)), { recursive: true });
      fs.writeFileSync(path.join(scratch, name), value);
    }
    const { createPanelTransport } = await import(pathToFileURL(path.join(scratch, 'extensions/factory/src/panel.js')).href);
    // What the host does with serviceRequest.
    const host = (directory) => {
      const listeners = [];
      return {
        onReady(fn) { queueMicrotask(() => fn({ directory, features: { serviceBytes: true } })); return () => {}; },
        onDirectory(fn) { listeners.push(fn); return () => {}; },
        switch(next) { listeners.forEach((fn) => fn(next)); },
        async serviceRequest({ method, path: route, query, body }) {
          const { status, bytes } = await call(service, route, { method, query, body });
          return { status, bytes: new Uint8Array(bytes) };
        },
      };
    };
    const [a, b] = [host(slow), host(slow)];
    const [first, second] = [createPanelTransport(a), createPanelTransport(b)];
    const views = await Promise.all([first.list(), second.list()]);
    assert.equal(views[0].pid, views[1].pid);
    const late = first.list();
    const kept = second.list();
    await new Promise((resolve) => setTimeout(resolve, 100));
    a.switch(one);
    await assert.rejects(late, { code: 'project_changed' });
    assert.equal((await kept).cwd, slow);
    assert.equal((await first.list()).cwd, one);
  });
});

// The service as OpenChamber runs it: a process with a port and a token, under a host that can die.
async function underHost(pkg) {
  const port = await freePort();
  const script = `const { spawn } = require('child_process');
    const child = spawn(process.execPath, [${JSON.stringify(serviceFile(pkg))}], { stdio: 'ignore', env: process.env });
    console.log(child.pid); setInterval(() => {}, 1000);`;
  const host = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: TOKEN }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const pid = Number(await new Promise((resolve) => host.stdout.once('data', resolve)));
  const end = Date.now() + 5000;
  for (;;) {
    try { await call(null, '/health', { port }); break; } catch (error) {
      if (Date.now() > end) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  return { port, pid, host };
}

function children(pid) {
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number)).filter(([, parent]) => parent === pid).map(([child]) => child);
}

async function dies(pkg, directory, kill) {
  const run = await underHost(pkg);
  let engines = [];
  try {
    assert.equal((await call(null, '/api/jobs', { directory, port: run.port })).status, 200);
    engines = children(run.pid);
    assert.equal(engines.length, 1, 'the engine is a direct child of the service');
    kill(run);
    await until(() => !alive(run.pid) && !engines.some(alive), 'service and engine exit', 8000);
  } finally {
    for (const pid of [run.host.pid, run.pid, ...engines]) if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
}

describe('factory extension service process', { skip: windows && 'uses ps and a script engine' }, () => {
  let pkg;
  let dir;
  before(() => { pkg = install('process', Buffer.from(STUB)); dir = repo('process repo'); });

  it('stops its engines when the host is killed', () => dies(pkg, dir, (run) => run.host.kill('SIGKILL')));
  it('stops its engines when the host ends it', () => dies(pkg, dir, (run) => process.kill(run.pid, 'SIGTERM')));
  it('leaves no engine when it is killed itself', () => dies(pkg, dir, (run) => process.kill(run.pid, 'SIGKILL')));
});

describe('factory extension service with the real engine', { skip: !hasGo && 'Go is not installed' }, () => {
  let pkg;
  let dir;
  before(() => {
    const built = path.join(base, `built-engine${windows ? '.exe' : ''}`);
    execFileSync('go', ['build', '-o', built, './cmd/nitm'], { cwd: ROOT });
    pkg = install('real', fs.readFileSync(built));
    dir = repo('real repo');
  });

  it('lists jobs, saves settings and reports a missing job through the launcher', async () => {
    const service = await start(pkg);
    const list = await call(service, '/api/jobs', { directory: dir });
    assert.equal(list.status, 200);
    assert.deepEqual(list.value.jobs, []);
    const settings = { theme: 'dark', view: 'board', showClosed: true, collapsed: [] };
    assert.equal((await call(service, '/api/preferences', { directory: dir, method: 'PUT', body: JSON.stringify({ theme: settings.theme, view: settings.view, showClosed: settings.showClosed }) })).status, 200);
    assert.deepEqual((await call(service, '/api/preferences', { directory: dir })).value.preferences, { ...settings, needsView: 'list' });
    assert.equal((await call(service, '/api/jobs/001-none', { directory: dir })).status, 404);
    assert.equal(service.engines().length, 1);
  });

  it('gets separate real setup checks for two worktrees', async () => {
    const other = path.join(base, 'real-tree');
    git(dir, 'worktree', 'add', '-q', other);
    const facts = require('./helpers/setup-facts-stub.js');
    const service = await start(pkg, { facts, definitions: 'a'.repeat(64) });
    for (let i = 0; i < 20; i++) {
      const [one, two] = await Promise.all([dir, other].map((directory) =>
        call(service, '/api/evals/check', { directory, method: 'POST', body: '{}' })));
      assert.equal(one.status, 200, `main check ${i + 1}`);
      assert.equal(two.status, 200, `worktree check ${i + 1}`);
      assert.equal(one.value.version, '7.0.0', `main facts ${i + 1}`);
      assert.equal(two.value.version, '7.0.0', `worktree facts ${i + 1}`);
      assert.notEqual(one.value.checkout, two.value.checkout);
    }
    assert.equal(service.engines().length, 2);
  });

  it('binds nested, worktree, monorepo app and symlink folders to their checkout', async () => {
    const tree = path.join(base, 'nested-real-tree');
    git(dir, 'worktree', 'add', '-q', tree);
    const nested = path.join(dir, 'nested', 'child');
    const app = path.join(dir, 'apps', 'shop');
    const worktreeSub = path.join(tree, 'packages', 'api');
    for (const folder of [nested, app, worktreeSub]) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"workspaces":["apps/*"]}');
    const alias = path.join(base, 'nested-app-link');
    try { fs.symlinkSync(app, alias, 'junction'); }
    catch (error) { if (!windows || !['EPERM', 'EACCES'].includes(error.code)) throw error; }
    const service = await start(pkg, { facts: require('./helpers/setup-facts-stub.js'), definitions: 'a'.repeat(64) });
    for (const directory of [nested, worktreeSub, app, ...(fs.existsSync(alias) ? [alias] : [])]) {
      const result = await call(service, '/api/evals/check', { directory, method: 'POST', body: '{}' });
      assert.equal(result.status, 200, directory);
      assert.equal(result.value.version, '7.0.0', `facts accepted for ${directory}`);
      assert.equal(result.value.checkout, path.basename(directory === worktreeSub ? tree : dir));
    }
    assert.equal(service.engines().length, 2);
  });
});

// The real engine behind the bridge: what may be confirmed, and where.
describe('removal confirmations through the panel bridge', { skip: !hasGo && 'needs Go' }, () => {
  const topics = [{ id: 'prisma', digest: 'd'.repeat(64) }];
  const facts = require('./helpers/setup-facts-stub.js');
  const build = (name, flags = []) => {
    const program = path.join(base, `${name}-program`);
    const built = spawnSync('go', ['build', ...flags, '-o', program, './cmd/nitm'], { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
    assert.equal(built.status, 0, built.stderr);
    const pkg = install(name, fs.readFileSync(program));
    // A stand-in remover: the planner has its own tests.
    fs.writeFileSync(path.join(pkg, 'bin', 'remove-unneeded.js'), 'exports.remove = () => ({ changed: false, failed: [], held: [] });\n');
    return pkg;
  };
  const session = async (pkg, names) => {
    const service = await start(pkg, { facts, definitions: 'a'.repeat(64) });
    const post = (directory, route, body) => call(service, route, { directory, method: 'POST', body: JSON.stringify(body) });
    const open = async (name) => {
      const directory = repo(`${pkg.split(path.sep).pop()}-${name}`);
      const found = await call(service, '/api/evals', { directory });
      assert.equal(found.status, 200);
      return { directory, project: found.value.project };
    };
    const all = [];
    for (const name of names) all.push(await open(name));
    const ask = async ({ directory, project }) => {
      const reply = await post(directory, '/api/evals/remove/preview', { project, topics });
      assert.equal(reply.status, 200, JSON.stringify(reply.value));
      return reply.value.digest;
    };
    const confirm = async (at, project, digest) => {
      const reply = await post(at.directory, '/api/evals/remove', { project, digest, topics });
      return [reply.status, reply.value.error?.code ?? 'done'];
    };
    return { all, ask, confirm };
  };

  it('binds a confirmation to one project, one use and what was handed out', async () => {
    const { all: [one, two], ask, confirm } = await session(build('confirms'), ['same-a', 'same-b']);
    assert.notEqual(one.project, two.project);
    const digest = await ask(one);
    // The panel switched projects while the dialog was open.
    assert.deepEqual(await confirm(two, one.project, digest), [409, 'other_project']);
    assert.deepEqual(await confirm(two, two.project, digest), [409, 'expired']);
    assert.deepEqual(await confirm(one, one.project, 'f'.repeat(64)), [409, 'expired']);
    assert.deepEqual(await confirm(one, one.project, digest), [200, 'done']);
    assert.deepEqual(await confirm(one, one.project, digest), [409, 'expired']);
  });

  it('refuses a confirmation that has expired', async () => {
    const flags = ['-ldflags', '-X github.com/ninjasitm/ai-assisted-dev-toolkit/internal/factoryui.confirmFor=1ms'];
    const { all: [one], ask, confirm } = await session(build('expires', flags), ['late']);
    const digest = await ask(one);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(await confirm(one, one.project, digest), [409, 'expired']);
  });
});

describe('factory extension panel', () => {
  const read = (file) => fs.readFileSync(path.join(EXT, file), 'utf8');

  it('asks for one rail panel and its service, and nothing else', () => {
    const { openchamber } = JSON.parse(read('package.json'));
    assert.deepEqual(Object.keys(openchamber.contributes).sort(), ['capabilities', 'panel', 'service']);
    assert.deepEqual(openchamber.contributes.capabilities, ['prompt', 'sessions']);
    assert.match(JSON.parse(read('package.json')).description, /sends a message to the open chat when you confirm it/);
    assert.deepEqual(openchamber.contributes.service, { entry: 'service/main.js', runtime: 'host', permissions: { exec: ['git', 'nitm'] } });
    assert.match(JSON.parse(read('package.json')).description, /full account access/);
    for (const file of [openchamber.icon, openchamber.contributes.panel.entry]) assert.ok(fs.existsSync(path.join(EXT, file)), file);
  });

  it('ships a classic script built from the current sources', () => {
    assert.deepEqual(builder.verify(), [], 'rebuild: node scripts/build-factory-panel.js --tools <dir>');
    assert.doesNotThrow(() => new Function(read('panel/main.js')), 'no module syntax');
    assert.match(read('panel/main.js'), /MIT License/);
    assert.match(read('panel/index.html'), /<script src="main\.js"><\/script>/);
    assert.doesNotMatch(read('panel/index.html'), /type="module"|href="\//);
  });

  it('rebuilds byte for byte', { skip: !process.env.FACTORY_PANEL_TOOLS && 'set FACTORY_PANEL_TOOLS to run' }, async () => {
    const files = await builder.build(process.env.FACTORY_PANEL_TOOLS);
    for (const [name, value] of Object.entries(files)) assert.equal(read(`panel/${name}`).replace(/\r\n/g, '\n'), value, name);
  });
});
