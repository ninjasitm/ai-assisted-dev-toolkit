'use strict';

// `nitm-ai-assisted-dev-toolkit factory ui`: runs the verified engine's local web UI from a private copy,
// shows its link in the terminal and owns its life. The engine writes one JSON line per link on
// stdout and reads "renew" and "stop" on stdin. The link is printed here and nowhere else: never
// in arguments, the environment, a file or an error. No browser is opened.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const engineMod = require('./engine.js');
const { setupFactsLink } = require('./setup-facts-link.js');

// Private copies are named after their owner, so a later run can remove one left by a killed one.
const COPY_PREFIX = 'nitm-factory-ui-';
const START_MS = 10000;
const KILL_MS = 1500;
const PARENT_MS = 250;
const LINK = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/#[A-Za-z0-9_-]{43}$/;

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (ex) { return ex.code !== 'ESRCH'; }
}

function remove(dir) {
  // Windows keeps a program file locked for a moment after it exits.
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) { /* a later run removes it */ }
}

function sweep() {
  let names;
  try { names = fs.readdirSync(os.tmpdir()); } catch (_) { return; }
  for (const name of names) {
    const owner = name.startsWith(COPY_PREFIX) && Number(name.slice(COPY_PREFIX.length).split('-')[0]);
    if (owner && !alive(owner)) remove(path.join(os.tmpdir(), name));
  }
}

function privateCopy(engine) {
  const copy = engineMod.materialize(engine);
  const from = path.dirname(copy.file);
  const to = path.join(path.dirname(from), `${COPY_PREFIX}${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try { fs.renameSync(from, to); } catch (_) { return copy; }
  return { file: path.join(to, path.basename(copy.file)), cleanup: () => remove(to) };
}

// Match the engine's nearest .git marker without running anything from the checkout.
function checkoutRoot(cwd) {
  const start = fs.realpathSync(cwd);
  if (!fs.statSync(start).isDirectory()) throw new Error('Not a directory');
  let dir = start;
  for (;;) {
    try {
      const marker = fs.lstatSync(path.join(dir, '.git'));
      if (!marker.isDirectory() && !marker.isFile()) throw new Error('Unsafe Git marker');
      return dir;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return start; // The engine reports a missing repository.
    dir = parent;
  }
}

// options is for tests: another package's bin directory and other terminal streams.
async function cmdFactoryUI(cwd, { binDir, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, facts, definitions } = {}) {
  const say = (text) => stderr.write(`${text}\n`);
  if (!stdin.isTTY || !stdout.isTTY) {
    say('factory ui needs an interactive terminal. Run it yourself: npx nitm-ai-assisted-dev-toolkit factory ui');
    return 1;
  }
  let engine;
  try {
    engine = engineMod.resolveEngine(binDir ? { binDir } : {});
  } catch (ex) {
    say(ex.message);
    return 1;
  }
  if (engine.status !== 'verified') {
    say(`factory ui needs the packaged engine, which is ${engine.status}: ${engine.reason}.`);
    return 1;
  }
  let root;
  try { root = checkoutRoot(cwd); } catch (_) {
    say('factory ui needs a readable project directory.');
    return 1;
  }

  return new Promise((resolve) => {
    const parent = process.ppid;
    let child = null;
    let copy = null;
    let linked = false;
    let stopping = false;
    let failed = false;
    let settled = false;
    let link;
    let startTimer;
    let killTimer;
    let parentTimer;
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])];

    const stop = () => {
      if (stopping || !child) return;
      stopping = true;
      child.stdin.end('stop\n');
      killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_MS);
    };
    const fail = (text) => {
      if (!failed && !stopping) say(text);
      failed = true;
      stop();
    };
    const onData = (chunk) => {
      // Each Enter asks for a new link; the engine revokes the old one and every open tab.
      if (!linked || stopping) return;
      for (const c of String(chunk)) if (c === '\n') child.stdin.write('renew\n');
    };
    const onExit = () => {
      if (child) child.kill('SIGKILL');
      if (copy) copy.cleanup();
      link?.drop();
    };
    const finish = async (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(startTimer);
      clearTimeout(killTimer);
      clearInterval(parentTimer);
      stdin.removeListener('data', onData);
      stdin.removeListener('end', stop);
      stdin.removeListener('error', stop);
      stdout.removeListener('error', stop);
      stdin.pause();
      if (copy) copy.cleanup();
      await link?.close(); // an exercise ends with the app; until then a second Ctrl+C changes nothing
      for (const signal of signals) process.removeListener(signal, stop);
      process.removeListener('exit', onExit);
      resolve(code);
    };

    const onLine = (message) => {
      if (message && message.v === 1 && message.type === 'link' && typeof message.url === 'string' && LINK.test(message.url)) {
        const first = !linked;
        if (first) {
          linked = true;
          clearTimeout(startTimer);
          link.hello();
        }
        stdout.write(first
          ? `Factory UI is running. Open this link in your browser:\n\n  ${message.url}\n\nPress Enter for a new link, or Ctrl+C to stop.\n`
          : `\nNew link. The old link and open tabs no longer work:\n\n  ${message.url}\n`);
      } else if (message && message.v === 1 && message.type === 'error' && !linked) {
        // eslint-disable-next-line no-control-regex
        fail(String(message.message).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 200));
      } else {
        fail('Factory UI stopped: the engine sent something unexpected.');
      }
    };

    // Listening before anything exists, so an early Ctrl+C is not lost to the default action.
    for (const signal of signals) process.on(signal, stop);
    process.on('exit', onExit);
    try {
      sweep();
      copy = privateCopy(engine);
      child = spawn(copy.file, ['factory', 'ui'], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      // On Unix spawn returns once the program is loaded, and a running program outlives its
      // file: remove it now, so a kill during startup leaves nothing. Windows cannot, so the
      // next run's sweep does.
      if (child.pid && process.platform !== 'win32') copy.cleanup();
    } catch (ex) {
      say(ex instanceof engineMod.EngineIntegrityError ? ex.message : `Factory UI could not start (${ex.code || 'error'}).`);
      finish(1);
      return;
    }
    child.on('error', (ex) => {
      say(`Factory UI could not start (${ex.code || 'error'}).`);
      finish(1);
    });
    child.stdin.on('error', () => {}); // the engine may exit before it reads
    link = setupFactsLink(child, { root, facts, definitions, onLine, practice: { engine: () => privateCopy(engine) },
      onError: () => fail('Factory UI stopped: the engine sent something unexpected.') });
    child.on('close', (code, signal) => {
      if (settled) return undefined;
      if (failed) return finish(1);
      // Ctrl+C reaches the engine too, sometimes before this process hears of it.
      if (stopping || signal === 'SIGINT' || (linked && code === 0)) return finish(0);
      say(linked ? 'Factory UI stopped unexpectedly.' : 'Factory UI could not start.');
      return finish(1);
    });
    startTimer = setTimeout(() => fail('Factory UI did not start within 10 seconds.'), START_MS);
    parentTimer = setInterval(() => { if (process.ppid !== parent || !alive(parent)) stop(); }, PARENT_MS);
    stdin.on('data', onData);
    stdin.on('end', stop);
    stdin.on('error', stop);
    stdout.on('error', stop);
    stdin.resume();
  });
}

module.exports = { cmdFactoryUI, checkoutRoot };
