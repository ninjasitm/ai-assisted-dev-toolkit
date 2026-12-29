'use strict';

// The Factory panel's service: a thin proxy between OpenChamber and `nitm factory ui --launcher`.
// It runs one verified engine per repository, forwards only the routes below and holds the engine's
// token, which never reaches the panel, a log, an argument, the environment or a file.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFile, spawn } = require('child_process');

// Installed from the panel zip, the engine sits inside the extension, one platform only. Run from
// the npm package's own layout, it is the package's.
const OWN_ENGINE_MODULE = path.join(__dirname, '..', 'bin', 'engine.js');
const DEFAULT_ENGINE_MODULE = fs.existsSync(OWN_ENGINE_MODULE) ? OWN_ENGINE_MODULE
  : path.join(__dirname, '..', '..', '..', 'bin', 'engine.js');
const FACTS_LINK = path.join(path.dirname(DEFAULT_ENGINE_MODULE), 'setup-facts-link.js');

// Beside the service in a panel zip; in the npm package's own layout, where the engine embeds it from.
const DIAGRAMS = [path.join(__dirname, 'mermaid.tiny.js.gz'),
  path.join(__dirname, '..', '..', '..', 'internal', 'factoryui', 'web', 'vendor', 'mermaid.tiny.js.gz')];
const START_MS = 10000;
const REQUEST_MS = 15000;
const IDLE_MS = 10 * 60 * 1000;
const KILL_MS = 1500;
const PARENT_MS = 500;
const MAX_REPLY = 64 * 1024 * 1024;
// The same prefix as bin/factory-ui.js, so either one removes what a killed one left behind.
const COPY_PREFIX = 'nitm-factory-ui-';

const ID = '(?!\\.)[A-Za-z0-9._-]{1,200}';
const ROUTES = [
  { path: /^\/api\/jobs$/, methods: ['GET'] },
  { path: /^\/api\/analytics\/on$/, methods: ['POST'], limit: 1024 },
  { path: /^\/api\/analytics\/(day|week|month|year)\/(latest|\d{4}-\d{2}-\d{2})$/, methods: ['GET'] },
  { path: /^\/api\/evals$/, methods: ['GET'] },
  { path: /^\/api\/evals\/check$/, methods: ['POST'], limit: 256 },
  { path: /^\/api\/evals\/remove(\/preview)?$/, methods: ['POST'], limit: 2048 },
  { path: /^\/api\/evals\/not-needed$/, methods: ['POST'], limit: 256 },
  // The practice exercise: its messages since "after", what the user does, and the job it asks a decision about.
  { path: /^\/api\/evals\/exercise$/, methods: ['GET', 'POST'], limit: 50176, after: true },
  { path: new RegExp(`^/api/evals/exercise/[0-9a-f]{32}/jobs/${ID}$`), methods: ['GET'] },
  { path: new RegExp(`^/api/evals/exercise/[0-9a-f]{32}/jobs/${ID}/artifacts/${ID}$`), methods: ['GET'], file: true },
  { path: new RegExp(`^/api/evals/exercise/[0-9a-f]{32}/jobs/${ID}/decisions/${ID}/inputs/${ID}$`), methods: ['GET'], file: true },
  { path: new RegExp(`^/api/jobs/${ID}$`), methods: ['GET'] },
  { path: new RegExp(`^/api/jobs/${ID}/artifacts/${ID}$`), methods: ['GET'], file: true },
  { path: new RegExp(`^/api/jobs/${ID}/decisions/${ID}/inputs/${ID}$`), methods: ['GET'], file: true },
  { path: /^\/api\/answer$/, methods: ['POST'], limit: 32 * 1024 },
  { path: /^\/api\/cleanup(\/preview)?$/, methods: ['POST'], limit: 256 },
  { path: /^\/api\/preferences$/, methods: ['GET', 'PUT'], limit: 4 * 1024 },
];

// Fixed messages: what happened and what to do. Never a path, an input or an engine's own words.
const REINSTALL = 'Run the toolkit’s “factory panel” command again, add the new zip in Settings → Extensions and choose Reinstall.';
const ERRORS = {
  invalid_request: [400, 'The request is not valid.'],
  forbidden: [403, 'This request is not allowed.'],
  not_found: [404, 'Not found. Refresh.'],
  method: [405, 'This method is not allowed.'],
  too_large: [413, 'The request or file is too large.'],
  media_type: [415, 'Send JSON.'],
  // Nothing was sent to the engine for the next four, so a write is safe to report as not saved.
  no_directory: [409, 'This project folder can’t be opened. Open another project.'],
  not_a_repository: [409, 'This project isn’t a Git repository. Open a Git checkout, or run git init here, then retry.'],
  no_git: [424, 'Git was not found. Install Git, restart OpenChamber, then retry.'],
  engine_missing: [424, `The Factory engine is missing from this install. ${REINSTALL}`],
  engine_refused: [424, `The Factory engine failed its integrity check. ${REINSTALL}`],
  engine_platform: [424, `This Factory panel was built for another operating system or processor. On the computer that runs OpenChamber: ${REINSTALL}`],
  engine_unsupported: [424, 'Factory has no engine for this computer. It runs on Windows, macOS and Linux, 64-bit.'],
  start_failed: [424, 'Factory could not start. Retry. If it keeps failing, restart OpenChamber.'],
  unavailable: [503, 'Lost the connection to Factory. Retry.'],
};

const fault = (code) => Object.assign(new Error(code), { factory: code });

function sendError(res, code) {
  if (res.headersSent) { res.destroy(); return; }
  const [status, message] = ERRORS[code];
  const body = JSON.stringify({ error: { code, message } });
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function findGit(env) {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
    // A relative entry would pick up a program from whatever folder is open.
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch (_) { /* next */ }
  }
  return null;
}

// The common Git directory identifies shared state; the checkout identifies the selected files.
async function lookup(directory, env) {
  if (!path.isAbsolute(directory) || directory.includes('\0')) throw fault('invalid_request');
  let canonical;
  try {
    canonical = fs.realpathSync(directory);
    if (!fs.statSync(canonical).isDirectory()) throw fault('no_directory');
  } catch (_) { throw fault('no_directory'); }
  const git = findGit(env);
  if (!git) throw fault('no_git');
  const clean = { ...env };
  for (const name of Object.keys(clean)) if (name.startsWith('GIT_')) delete clean[name];
  const out = await new Promise((resolve, reject) => {
    execFile(git, ['-C', canonical, 'rev-parse', '--show-toplevel', '--git-common-dir'],
      { cwd: __dirname, env: clean, timeout: START_MS, windowsHide: true },
      (error, stdout) => (error ? reject(fault('not_a_repository')) : resolve(stdout)));
  });
  const [top, gitDir] = out.split(/\r?\n/);
  if (!top || !gitDir) throw fault('not_a_repository');
  const common = fs.realpathSync(path.resolve(canonical, gitDir));
  const checkout = fs.realpathSync(top);
  return { common, checkout };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (ex) { return ex.code !== 'ESRCH'; }
}

function remove(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) { /* the next start removes it */ }
}

// The ZIP keeps the toolkit together so OpenChamber's file limit is not exceeded.
function toolkitCopy() {
  const archive = path.join(__dirname, 'toolkit.json.gz');
  if (!fs.existsSync(archive)) return null;
  const temporary = fs.realpathSync(os.tmpdir());
  const target = path.join(temporary, `${COPY_PREFIX}${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const extension = path.resolve(__dirname, '..');
  let inventory;
  let paths;
  const sourceParents = (file) => {
    const rel = path.relative(extension, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('unsafe source path');
    let dir = extension;
    for (const part of ['', ...rel.split(path.sep).slice(0, -1)]) {
      if (part) dir = path.join(dir, part);
      if (!fs.lstatSync(dir).isDirectory()) throw new Error('unsafe source directory');
    }
  };
  const regular = (file) => {
    sourceParents(file);
    if (!fs.lstatSync(file).isFile()) throw new Error('not a regular file');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error('not a regular file');
      return fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
  };
  function load() {
      const data = regular(archive);
      const expected = regular(path.join(__dirname, 'toolkit.sha256')).toString('utf8');
      if (data.length > 20 * 1024 * 1024 || !/^[a-f0-9]{64}\n$/.test(expected) || crypto.createHash('sha256').update(data).digest('hex') !== expected.trim()) throw new Error('toolkit integrity');
      const decoded = JSON.parse(zlib.gunzipSync(data, { maxOutputLength: 40 * 1024 * 1024 }).toString('utf8'));
      if (!Array.isArray(decoded.files) || decoded.files.length > 5000) throw new Error('toolkit inventory');
      const seen = new Set();
      const entries = [];
      const add = (name, mode, bytes) => {
        if (typeof name !== 'string' || !/^(?:bin\/|src\/|scripts\/|package\.json$)/.test(name) ||
            name.includes('\\') || name.includes(':') || name.split('/').some((p) => !p || p === '.' || p === '..') || seen.has(name)) throw new Error('unsafe toolkit path');
        if (mode !== 0o600 && mode !== 0o700) throw new Error('unsafe toolkit mode');
        seen.add(name);
        entries.push({ name, mode, size: bytes.length, bytes });
      };
      for (const entry of decoded.files) {
        if (!Array.isArray(entry) || entry.length !== 3 || typeof entry[2] !== 'string' ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(entry[2])) throw new Error('invalid toolkit entry');
        if (typeof entry[0] !== 'string' || !/^(?:bin\/|src\/|package\.json$)/.test(entry[0])) throw new Error('unsafe toolkit path');
        add(entry[0], entry[1], Buffer.from(entry[2], 'base64'));
      }
      // Facts verify the engine relative to their own toolkit tree.
      for (const name of ['scripts/v7-dist.js', 'bin/nitm-engine.sha256', 'bin/nitm-engine/manifest.json']) {
        add(name, 0o600, regular(path.join(__dirname, '..', name)));
      }
      const bin = path.join(__dirname, '..', 'bin/nitm-engine');
      sourceParents(path.join(bin, 'manifest.json'));
      for (const name of fs.readdirSync(bin)) {
        if (name === 'manifest.json') continue;
        if (!/^nitm-(?:linux|darwin|windows)-(?:amd64|arm64)(?:\.exe)?$/.test(name)) throw new Error('invalid engine');
        add(`bin/nitm-engine/${name}`, 0o700, regular(path.join(bin, name)));
      }
      return entries;
  }
  function repair(root) {
    if (!paths || paths.root !== root) {
      const directories = new Set();
      const files = inventory.map((entry) => {
        const parts = entry.name.split('/');
        let parent = root;
        for (const part of parts.slice(0, -1)) {
          parent = path.join(parent, part);
          directories.add(parent);
        }
        return { ...entry, parent, file: path.join(parent, parts.at(-1)) };
      });
      paths = { root, directories: [...directories], files };
    }
    if (!fs.lstatSync(root).isDirectory()) throw new Error('unsafe toolkit directory');
    for (const dir of paths.directories) {
      let stat;
      try { stat = fs.lstatSync(dir); } catch (ex) {
        if (ex.code !== 'ENOENT') throw ex;
        fs.mkdirSync(dir, { mode: 0o700 });
        stat = fs.lstatSync(dir);
      }
      if (!stat.isDirectory()) throw new Error('unsafe toolkit directory');
    }
    for (const entry of paths.files) {
      let stat;
      try { stat = fs.lstatSync(entry.file); } catch (ex) { if (ex.code !== 'ENOENT') throw ex; }
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('unsafe toolkit file');
      if (stat && stat.size === entry.size && (process.platform === 'win32' || (stat.mode & 0o777) === entry.mode)) continue;
      const temp = path.join(entry.parent, `.nitm-${crypto.randomBytes(8).toString('hex')}`);
      try {
        fs.writeFileSync(temp, entry.bytes, { flag: 'wx', mode: entry.mode });
        if (process.platform !== 'win32') fs.chmodSync(temp, entry.mode);
        fs.renameSync(temp, entry.file);
      } finally { fs.rmSync(temp, { force: true }); }
    }
  }
  function ensure() {
    sourceParents(path.join(extension, 'bin/nitm-engine/manifest.json'));
    sourceParents(path.join(extension, 'scripts/v7-dist.js'));
    inventory ||= load();
    if (fs.existsSync(target)) {
      repair(target);
    } else {
      const temp = fs.mkdtempSync(path.join(temporary, `${COPY_PREFIX}${process.pid}-`));
      try { repair(temp); fs.renameSync(temp, target); } finally { remove(temp); }
    }
    return path.join(target, 'bin/setup-facts-link.js');
  }
  return { ensure, cleanup: () => remove(target) };
}

// Copies whose owner is gone. Windows cannot delete a running program, so this is where they go there.
function sweep() {
  let names;
  try { names = fs.readdirSync(os.tmpdir()); } catch (_) { return; }
  for (const name of names) {
    const owner = name.startsWith(COPY_PREFIX) && Number(name.slice(COPY_PREFIX.length).split('-')[0]);
    if (owner && !alive(owner)) remove(path.join(os.tmpdir(), name));
  }
}

// A verified private copy of the packaged engine (bin/engine.js does the checking).
function engineCopy(engineModule, binDir) {
  let engineMod;
  try { engineMod = require(engineModule); } catch (_) { throw fault('engine_missing'); }
  let engine;
  let copy;
  try {
    engine = engineMod.resolveEngine({ ...(binDir ? { binDir } : {}), single: engineModule === OWN_ENGINE_MODULE });
    if (engine.status !== 'verified') throw fault({ unsupported: 'engine_unsupported', foreign: 'engine_platform' }[engine.status] || 'engine_missing');
    copy = engineMod.materialize(engine);
  } catch (ex) {
    if (ex.factory) throw ex;
    throw fault(ex instanceof engineMod.EngineIntegrityError ? 'engine_refused' : 'start_failed');
  }
  const from = path.dirname(copy.file);
  const to = path.join(path.dirname(from), `${COPY_PREFIX}${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try { fs.renameSync(from, to); } catch (_) { return copy; }
  return { file: path.join(to, path.basename(copy.file)), cleanup: () => remove(to) };
}

// Starts `<copy> factory ui --launcher` and resolves once its one ready line arrived.
function startEngine({ checkout, engineModule, binDir, env, facts, definitions, factsLink }) {
  return new Promise((resolve, reject) => {
    let setupFactsLink;
    try { ({ setupFactsLink } = require(factsLink())); }
    catch (_) { reject(fault('engine_refused')); return; }
    const copy = engineCopy(engineModule, binDir);
    let child;
    try {
      // No shell: the engine watches its direct parent, which must be this process.
      child = spawn(copy.file, ['factory', 'ui', '--launcher'], { cwd: checkout, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch (_) {
      copy.cleanup();
      reject(fault('start_failed'));
      return;
    }
    let settled = false;
    let killTimer;
    const handle = {
      child,
      exited: new Promise((done) => child.once('close', async () => {
        clearTimeout(killTimer);
        copy.cleanup();
        await link.close(); // an exercise ends with the engine
        done();
      })),
      stop() {
        if (child.exitCode !== null || child.signalCode !== null) return handle.exited;
        child.stdin.end('stop\n');
        killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_MS);
        return handle.exited;
      },
      kill() { child.kill('SIGKILL'); copy.cleanup(); link.drop(); },
    };
    const settle = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === null) { resolve(handle); return; }
      child.kill('SIGKILL');
      reject(fault(code));
    };
    const timer = setTimeout(() => settle('start_failed'), START_MS);
    child.on('error', () => { copy.cleanup(); settle('start_failed'); });
    child.stdin.on('error', () => {}); // it may exit before it reads
    child.once('exit', () => settle('start_failed'));
    const link = setupFactsLink(child, { root: checkout, facts, definitions, practice: { engine: () => engineCopy(engineModule, binDir) }, onError: () => {
      if (settled) handle.kill();
      else settle('start_failed');
    }, onLine: (line) => {
      if (settled) { handle.kill(); return; }
      const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(line?.origin ?? '')?.[1];
      if (line?.v === 1 && line.type === 'ready' && port && /^[A-Za-z0-9_-]{43}$/.test(line.token ?? '')) {
        handle.port = Number(port);
        handle.token = line.token;
        link.hello();
        // The program is loaded, so its file can go: nothing is left even if both processes are killed.
        if (process.platform !== 'win32') copy.cleanup();
        settle(null);
      } else {
        settle(line?.type === 'error' && line.code === 'not_a_repository' ? 'not_a_repository' : 'start_failed');
      }
    } });
  });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on('end', () => (size > limit ? reject(fault('too_large')) : resolve(Buffer.concat(chunks))));
    req.on('error', () => reject(fault('invalid_request')));
  });
}

// One request to the engine. Never repeated: a write that got no answer may have been recorded.
function forward(engine, { method, pathname, headers, body }) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port: engine.port, method, path: pathname, agent: false, timeout: REQUEST_MS,
      headers: { ...headers, 'X-Factory-Token': engine.token, ...(body.length ? { 'Content-Length': body.length } : {}) },
    }, (reply) => {
      const chunks = [];
      let size = 0;
      reply.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_REPLY) { request.destroy(fault('too_large')); return; }
        chunks.push(chunk);
      });
      reply.on('end', () => (reply.complete
        ? resolve({ status: reply.statusCode, type: reply.headers['content-type'], body: Buffer.concat(chunks) })
        : reject(fault('unavailable'))));
      reply.on('error', () => reject(fault('unavailable')));
    });
    request.on('timeout', () => request.destroy(fault('unavailable')));
    request.on('error', (error) => reject(error.factory ? error : fault('unavailable')));
    request.end(body);
  });
}

function createService({ token, engineModule = DEFAULT_ENGINE_MODULE, binDir, env = process.env, idleMs = IDLE_MS, facts, definitions } = {}) {
  if (!token) throw new Error('A service token is required.');
  const toolkit = toolkitCopy();
  if (toolkit) try { toolkit.ensure(); } catch (_) { /* requests report an integrity error */ }
  const expected = crypto.createHash('sha256').update(`Bearer ${token}`).digest();
  const childEnv = { ...env };
  for (const name of Object.keys(childEnv)) if (name.startsWith('OPENCHAMBER_')) delete childEnv[name];
  const repos = new Map(); // [common Git directory, checkout] → { starting, engine, idle, busy }
  const running = new Set();
  let closed = false;

  function drop(key, entry) {
    if (repos.get(key) === entry) repos.delete(key);
    clearTimeout(entry.idle);
    entry.engine?.stop();
  }

  async function repository(directory) {
    const value = await lookup(directory, childEnv);
    return { ...value, key: JSON.stringify([value.common, value.checkout]) };
  }

  // Single flight: two windows asking at once share one child.
  function engineFor({ key, checkout }) {
    let entry = repos.get(key);
    if (entry) return entry;
    entry = { engine: null, idle: null, busy: 0 };
    repos.set(key, entry);
    entry.starting = startEngine({ checkout, engineModule, binDir, env: childEnv, facts, definitions,
      factsLink: () => toolkit ? toolkit.ensure() : FACTS_LINK }).then((engine) => {
      entry.engine = engine;
      running.add(engine);
      engine.exited.then(() => { running.delete(engine); drop(key, entry); });
      if (closed) { engine.stop(); throw fault('unavailable'); }
      return engine;
    }, (error) => {
      drop(key, entry);
      throw error;
    });
    return entry;
  }

  async function proxy(req, res, pathname, query) {
    const route = ROUTES.find((r) => r.path.test(pathname));
    if (!route) throw fault('not_found');
    if (!route.methods.includes(req.method)) throw fault('method');
    const params = new URLSearchParams(query);
    const names = [...params.keys()];
    const news = route.after && req.method === 'GET';
    const allowed = route.file ? ['directory', 'incarnation'] : news ? ['directory', 'after'] : ['directory'];
    if (names.length !== allowed.length || !allowed.every((name) => names.includes(name))) throw fault('invalid_request');
    const incarnation = params.get('incarnation');
    if (route.file && !/^[A-Za-z0-9._-]{1,200}$/.test(incarnation)) throw fault('invalid_request');
    if (news && !/^[0-9]{1,9}$/.test(params.get('after'))) throw fault('invalid_request');

    const write = req.method !== 'GET';
    if (write && !/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw fault('media_type');
    const body = await readBody(req, write ? route.limit : 0);

    if (toolkit && /^\/api\/evals(?:\/|$)/.test(pathname)) {
      try { toolkit.ensure(); } catch (_) { throw fault('engine_refused'); }
    }
    const repo = await repository(params.get('directory'));
    if (closed) throw fault('unavailable');
    const entry = engineFor(repo);
    clearTimeout(entry.idle);
    entry.busy += 1;
    let reply;
    try {
      const engine = await entry.starting;
      const headers = {};
      if (write) headers['Content-Type'] = 'application/json';
      if (route.file) headers['X-Factory-Incarnation'] = incarnation;
      reply = await forward(engine, { method: req.method, pathname: news ? `${pathname}?after=${params.get('after')}` : pathname, headers, body });
      // A refused token means this is not the child we started. 401 must not reach the panel.
      if (reply.status === 401) throw fault('unavailable');
    } catch (error) {
      if (error.factory === 'unavailable') drop(repo.key, entry);
      throw error;
    } finally {
      entry.busy -= 1;
      if (entry.busy === 0 && repos.get(repo.key) === entry) {
        entry.idle = setTimeout(() => drop(repo.key, entry), idleMs);
        entry.idle.unref();
      }
    }
    res.writeHead(reply.status, { 'Content-Type': reply.type || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(reply.body);
  }

  const server = http.createServer((req, res) => {
    const given = crypto.createHash('sha256').update(req.headers.authorization ?? '').digest();
    if (!crypto.timingSafeEqual(given, expected)) { sendError(res, 'forbidden'); return; }
    const at = req.url.indexOf('?');
    const pathname = at < 0 ? req.url : req.url.slice(0, at);
    if (pathname === '/health') {
      if (req.method !== 'GET') { sendError(res, 'method'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    // The panel's frame can't load files itself. A fixed file: no engine, project or input involved.
    if (pathname === '/api/diagram-library') {
      if (req.method !== 'GET') { sendError(res, 'method'); return; }
      fs.readFile(DIAGRAMS.find((file) => fs.existsSync(file)) ?? DIAGRAMS[0], (error, data) => {
        if (error) { sendError(res, 'not_found'); return; }
        res.writeHead(200, { 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store' });
        res.end(data);
      });
      return;
    }
    proxy(req, res, pathname, at < 0 ? '' : req.url.slice(at + 1))
      .catch((error) => sendError(res, ERRORS[error.factory] ? error.factory : 'unavailable'));
  });
  server.requestTimeout = REQUEST_MS;

  return {
    server,
    // The engines alive now; for tests.
    engines: () => [...running].map((engine) => engine.child.pid),
    async close() {
      closed = true;
      server.close();
      server.closeAllConnections?.();
      await Promise.all([...repos.values()].map((entry) => entry.starting.catch(() => {})));
      await Promise.all([...running].map((engine) => engine.stop()));
      toolkit?.cleanup();
    },
    killAll() { for (const engine of running) engine.kill(); toolkit?.cleanup(); },
  };
}

function main() {
  const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
  const token = process.env.OPENCHAMBER_SERVICE_TOKEN;
  if (!port || !token) {
    console.error('This service is started by OpenChamber.');
    process.exitCode = 1;
    return;
  }
  sweep();
  const service = createService({ token });
  let leaving = false;
  const leave = () => {
    if (leaving) return;
    leaving = true;
    service.close().finally(() => process.exit(0));
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, leave);
  process.on('exit', () => service.killAll());
  // A host that crashed sends no signal and leaves the service running: notice it and stop.
  const parent = process.ppid;
  setInterval(() => { if (process.ppid !== parent || !alive(parent)) leave(); }, PARENT_MS);
  service.server.on('error', () => process.exit(1));
  service.server.listen(port, '127.0.0.1');
}

module.exports = { createService, sweep, toolkitCopy };
if (require.main === module) main();
