'use strict';
// Runs one practice OpenCode session and ends it at once when managed settings appear or an operation asks for it.
// What is tied to the operating system is in contain.js.

const { execFile, spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const contain = require('./contain');
const profile = require('./profile');

const STOP_FILE = 'stop'; // in the state folder, written by tools.js to request a stop
const VERSION = '2.6.7'; // the only OpenCode these protections were checked with
const MAX_ANSWER = 16 << 20; // bytes of one answer of OpenCode's server
const EVERY = 100; // milliseconds between looks
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

const DIAGNOSTICS = new Map(Object.entries({
  startup_failed: 'OpenCode could not start the exercise. Run the exercise safety check and try again.',
  startup_timeout: 'OpenCode did not start its local server in time.',
  startup_exit: 'OpenCode stopped before its local server was ready.',
  stopped: 'The exercise was stopped by a system signal.',
  open_code_exit: 'OpenCode stopped by itself.',
  open_code_version: `Exercises need OpenCode ${VERSION}. Check the installed version and try again.`,
  open_code_timeout: 'OpenCode did not answer its local app in time.',
  open_code_refused: 'OpenCode refused the local app request.',
  managed_settings: 'Managed OpenCode settings are present or could not be checked.',
  checkpoint_failed: 'The exercise safety check failed. Check for links or unexpected files in the practice folder.',
  operations_failed: 'The fixed exercise operations could not start.',
  repository_changed: 'The exercise repository is not ready or its configuration changed.',
}));

// Only fixed messages and numeric status/exit codes cross the process boundary.
class Failure extends Error {
  constructor(code, number) {
    super(`${DIAGNOSTICS.get(code) || DIAGNOSTICS.get('startup_failed')}${Number.isInteger(number) && number >= 0 && number <= 599 ? ` (code ${number})` : ''}`);
    this.code = DIAGNOSTICS.has(code) ? code : 'startup_failed';
  }
}
const protection = (code) => ['managed_settings', 'checkpoint_failed', 'operations_failed'].includes(code) ? code : 'checkpoint_failed';

// The screen OpenCode leaves behind when it is ended.
function restoreTerminal() {
  if (process.stdout.isTTY) process.stdout.write('\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1049l\x1b[?25h\x1b[0m\r\n');
  if (process.stdin.isTTY) spawnSync('/usr/bin/stty', ['sane'], { stdio: 'inherit' });
}

/**
 * command: OpenCode and its arguments. practice, state: absolute folders, state outside practice.
 * onChild(child, end): end(why) ends the session. env: the whole environment, from profile.environment. operations: see
 * serveOperations. Resolves to { code, reason, left, complete }: reason is why the
 * session was ended, or '' when OpenCode ended by itself; left names processes that would not end, as { pid, path }.
 * It throws, and starts nothing, where OpenCode cannot have a process table of its own. ownTable: false is for checks
 * inside a sandbox; complete is then false: a process that quickly left its parent can be missed.
 */
function start({ command, env, practice, state, stdio = 'inherit', operations, ownTable = true, onChild = () => {} }) {
  const unsupported = contain.supported();
  if (unsupported) throw new Error(unsupported.message);
  profile.checkpoint(practice);
  const stopFile = path.join(state, STOP_FILE);
  if (fs.lstatSync(stopFile, { throwIfNoEntry: false })) throw new Error('refused: this session was already ended');
  // If this process dies, even by SIGKILL, OpenCode ends too: it must not go on unwatched.
  const { line, complete } = contain.launch(command, { ownTable });
  return new Promise((resolve, reject) => {
    const fixed = operations ? serveOperations(operations, () => end('operations_failed')) : { end: async () => [] };
    const child = spawn(line[0], line.slice(1), { cwd: practice, env, stdio });
    const family = child.pid ? contain.follow(child.pid) : null;
    let reason = '';
    let ending = null;
    const endAll = async () => (await Promise.all([family ? family.end() : [], fixed.end()])).flat();
    const end = (why) => {
      if (ending) return;
      reason = why;
      ending = endAll();
      ending.then((left) => { if (left.length) { done(); resolve({ code: null, reason, left, complete }); } }); // it may never exit
    };
    const look = () => {
      try {
        if (!ending) family.look();
        profile.assertNoManagedConfig();
        if (fs.lstatSync(stopFile, { throwIfNoEntry: false })) end('checkpoint_failed');
      } catch (e) { end(e instanceof profile.StopSession ? protection(e.code) : 'checkpoint_failed'); }
    };
    // On its screen OpenCode reads Ctrl-C as a key; as a signal it means: stop.
    const onSignal = () => end('stopped');
    const timer = setInterval(look, EVERY);
    for (const s of SIGNALS) process.on(s, onSignal);
    const done = () => { clearInterval(timer); for (const s of SIGNALS) process.off(s, onSignal); };
    child.on('error', (e) => { done(); fixed.end().then(() => reject(e)); });
    child.on('exit', async (code) => {
      try {
        look();
        clearInterval(timer);
        if (ending) await ending;
        const left = await endAll(); // nothing outlives the session
        if (reason && stdio === 'inherit') restoreTerminal();
        resolve({ code, reason, left, complete });
      } catch (e) { reject(e); } finally { done(); }
    });
    onChild(child, end);
  });
}

/**
 * The fixed operations, beside OpenCode: at is the place of a socket that bridge.js, started by OpenCode, connects to; command starts
 * tools.js, once for each connection and with an empty environment. failed() is called when that is impossible.
 */
function serveOperations({ at, command }, failed) {
  const running = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    const [program, ...args] = contain.beside(command);
    const child = spawn(program, args, { env: {}, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'] });
    for (const s of [socket, child.stdin, child.stdout]) s.on('error', () => {}); // either side may be ended first
    child.on('error', failed);
    if (child.pid) running.add(contain.follow(child.pid));
    socket.on('close', () => child.stdin.end());
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
  server.on('error', failed);
  const folder = fs.openSync(path.dirname(at), 'r');
  server.listen(contain.shortPath(folder, path.basename(at)));
  let open = true;
  // Closing also deletes the socket, by the short path: the folder is closed after it.
  const close = () => { if (open) { open = false; server.close(); fs.closeSync(folder); } };
  return { end: async () => { close(); return (await Promise.all([...running].map((f) => f.end()))).flat(); } };
}

// Runs the program with nothing secret in its environment, and also only with a process table of its own.
function checkVersion(opencode, env, ownTable) {
  const { line } = contain.launch([opencode, '--version'], { ownTable });
  return new Promise((resolve, reject) => {
    execFile(line[0], line.slice(1), { env, cwd: env.HOME, timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 4096 }, (e, out) => {
      const found = /^(?:opencode )?v?(\d{1,4}\.\d{1,4}\.\d{1,4})$/.exec(String(out || '').trim());
      if (!e && found && found[1] === VERSION) return resolve();
      return reject(new Failure('open_code_version'));
    });
  });
}

/**
 * One OpenCode server on 127.0.0.1 with a free port and a random password. secrets: { name: value } added to the
 * environment of OpenCode alone. operations, ownTable: as for start(). Resolves once it listens, to { request, hide, end, over }:
 * request(method, path, body) resolves to { status, body }; hide(text) blanks the password and the secrets;
 * end(why) ends everything; over is what start() resolves to.
 */
async function serve({ opencode, env, practice, state, secrets = {}, operations, ownTable = true }) {
  await checkVersion(opencode, env, ownTable);
  const password = crypto.randomBytes(32).toString('hex');
  const hidden = [password, ...Object.values(secrets)].flatMap((v) => [v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v), Buffer.from(v).toString('base64')])
    .concat(Buffer.from(`opencode:${password}`).toString('base64')).sort((a, b) => b.length - a.length);
  const hide = (text) => hidden.reduce((t, v) => t.split(v).join('[hidden]'), String(text));
  let end; let port = 0; let gone = false;
  let heard; const listening = new Promise((ok) => { heard = ok; });
  const over = start({ command: [opencode, 'serve', '--hostname', '127.0.0.1', '--port', '0'], env: { ...env, ...secrets, OPENCODE_PASSWORD: password }, practice, state, operations, ownTable, stdio: ['ignore', 'pipe', 'pipe'],
    onChild: (child, stop) => {
      end = stop;
      let first = '';
      child.stdout.on('data', (d) => {
        if (port || first.length > 65536) return;
        first += d;
        const m = /listening on http:\/\/127\.0\.0\.1:(\d+)\s/.exec(first);
        if (m) { port = Number(m[1]); heard(); }
      });
      child.stderr.resume(); // never kept: it may quote what a provider answered
    } });
  over.then(() => { gone = true; heard(); }, () => { gone = true; heard(); });
  const timer = setTimeout(heard, 30000);
  await listening;
  clearTimeout(timer);
  if (!port || gone) {
    if (!gone && end) end('startup_timeout');
    const r = await over.catch((e) => {
      if (e instanceof profile.StopSession || e.code === 'namespaces_blocked') throw e;
      throw new Failure('startup_failed');
    });
    const code = !r.reason ? 'startup_exit' : ['startup_timeout', 'stopped'].includes(r.reason) ? r.reason : protection(r.reason);
    throw Object.assign(new Failure(code, code === 'startup_exit' ? r.code : undefined), { left: r.left, complete: r.complete });
  }
  const agent = new http.Agent({ keepAlive: true, maxSockets: 4 }); // its own, so that no proxy setting applies
  over.finally(() => agent.destroy()).catch(() => {});
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const request = (method, where, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: where, agent, timeout: 10000, headers: { authorization, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
      const parts = []; let size = 0;
      res.on('data', (d) => { size += d.length; if (size > MAX_ANSWER) req.destroy(new Error('OpenCode answered too much')); else parts.push(d); });
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        try { resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }); } catch { reject(new Error('OpenCode gave an answer that is not JSON')); }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Failure('open_code_timeout')));
    req.on('error', reject);
    req.end(data);
  });
  return { request, hide, end, over };
}

module.exports = { start, serve, VERSION, STOP_FILE, SIGNALS, Failure, protection };
