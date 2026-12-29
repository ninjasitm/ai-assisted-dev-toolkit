'use strict';
// Everything of an exercise that is tied to the operating system: wrap() runs one operation apart from the computer,
// launch() starts OpenCode so that it cannot outlive this program, follow() finds and ends its processes, and
// selfTest() tries all of that before every start. Linux only, also under WSL 2. Another system would get a file
// beside this one with the same functions.

const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const AT = { bwrap: '/usr/bin/bwrap', setpriv: '/usr/bin/setpriv', git: '/usr/bin/git' };
// A process table of its own, without root: when its first process ends, for any reason, the kernel ends all others.
// From bubblewrap, because Ubuntu's AppArmor lets that program do it and "unshare" not. The same profile refuses a
// container inside this one, so the operations run beside OpenCode: see beside().
const OWN_TABLE = [AT.bwrap, '--unshare-user', '--unshare-pid', '--die-with-parent', '--dev-bind', '/', '/', '--proc', '/proc', '--'];

const read = (f) => { try { return fs.readFileSync(f, 'latin1'); } catch { return ''; } };
/**
 * folder: an open folder. Its file name as a path of a few letters: that of a socket can hold 107 bytes, and a home
 * folder may be longer.
 */
const shortPath = (folder, name) => `/proc/self/fd/${folder}/${name}`;
/** Whether something is there, or cannot be ruled out. */
const remains = (p) => { try { return Boolean(fs.lstatSync(p, { throwIfNoEntry: false })); } catch { return true; } };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** Why this system cannot run exercises at all, as { code, message }, or null. */
function supported() {
  if (process.platform === 'darwin') return { code: 'not_here', message: "Exercises aren't available on a Mac yet." };
  if (process.platform !== 'linux') return { code: 'not_here', message: "Exercises aren't available here. On Windows they run in WSL 2." };
  const kernel = os.release();
  if (/Microsoft/i.test(kernel) && !/WSL2/i.test(kernel)) return { code: 'wsl1', message: 'This is WSL 1. Exercises need WSL 2. In Windows, run: `wsl --set-version <name> 2`.' };
  if (!fs.existsSync(`/proc/self/task/${process.pid}/children`)) return { code: 'kernel', message: "Exercises can't run here: this Linux kernel does not list the children of a process." };
  return null;
}

function prerequisites() {
  if (!fs.existsSync(AT.bwrap)) return { code: 'bubblewrap_missing', message: 'Exercises need bubblewrap. On Ubuntu: `sudo apt install bubblewrap`.' };
  if (!fs.existsSync(AT.setpriv)) return { code: 'util_linux_missing', message: 'Exercises need setpriv. On Ubuntu: `sudo apt install util-linux`.' };
  if (!fs.existsSync(AT.git)) return { code: 'git_missing', message: 'Exercises need Git. On Ubuntu: `sudo apt install git`.' };
  return null;
}

/**
 * The command line of one operation: no network, no other process, an empty environment but env, and of the disk only
 * /usr and the folders given. programs: { place inside: file }; read, write: folders; hide: folders in those that
 * look empty; trace: for checks only.
 */
function wrap(command, { programs = {}, read: readable = [], write = [], hide = [], cwd, env = {}, trace = '' }) {
  return [AT.bwrap, '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache', '--proc', '/proc', '--dev', '/dev',
    ...Object.entries(programs).flatMap(([to, from]) => ['--ro-bind', from, to]),
    ...readable.flatMap((d) => ['--ro-bind', d, d]), ...write.flatMap((d) => ['--bind', d, d]),
    ...hide.flatMap((d) => ['--tmpfs', d]), '--chdir', cwd,
    ...Object.entries(env).flatMap(([k, v]) => ['--setenv', k, v]),
    ...(trace ? ['--bind', path.dirname(trace), path.dirname(trace), '/usr/bin/strace', '-f', '-qq', '-yy', '-A', '-e', 'trace=link,linkat,symlink,symlinkat,execve', '-o', trace] : []),
    ...command];
}

/**
 * The one test launcher. node: Node 25 or later. dir: a fresh link-free snapshot holding test.js. Node's permission model
 * comes on top of the container: it stops writing and starting programs inside it as well.
 */
const testCommand = (node, dir) => wrap(['/opt/node', '--permission', `--allow-fs-read=${dir}`, '--test', '--test-isolation=none', 'test.js'], { programs: { '/opt/node': node }, read: [dir], cwd: dir });

/**
 * The command line for a program beside OpenCode: if this process dies, even by SIGKILL, the kernel ends it. What it
 * starts itself is only sure to end when it goes through wrap(), as every operation does.
 */
const beside = (command) => [AT.setpriv, '--pdeathsig', 'KILL', '--', ...command];

/**
 * The command line that ties a command, and everything it starts, to this process. It throws where the command cannot
 * have a process table of its own; bubblewrap itself starts nothing without one either. ownTable: false is for
 * checks inside a sandbox, where only the command itself is sure to end; complete says which.
 */
function launch(command, { ownTable = true } = {}) {
  if (ownTable && spawnSync(OWN_TABLE[0], [...OWN_TABLE.slice(1), '/usr/bin/true'], { env: {}, stdio: 'ignore' }).status !== 0) {
    throw Object.assign(new Error(blocked()), { code: 'namespaces_blocked', told: true });
  }
  return { line: beside([...(ownTable ? OWN_TABLE : []), ...command]), complete: ownTable };
}

// Of /proc it opens nothing but "stat", "task/*/children" and, for a process that will not end, "exe", and only of
// processes it follows; never an environment.

// { parent, start } of a live process. The name in the second field may hold spaces and brackets.
function stat(pid) {
  const line = read(`/proc/${pid}/stat`);
  const f = line.slice(line.lastIndexOf(')') + 2).split(' ');
  return f.length > 19 && f[0] !== 'Z' ? { parent: Number(f[1]), start: f[19] } : null;
}

function children(pid) {
  let threads = [];
  try { threads = fs.readdirSync(`/proc/${pid}/task`); } catch { /* gone */ }
  return threads.flatMap((t) => read(`/proc/${pid}/task/${t}/children`).split(' ').filter(Boolean).map(Number));
}

/**
 * Follows a process this program started, and everything that comes from it. A process once seen stays known when its
 * parent ends. One whose parent ended between two looks is only found inside an own process table.
 */
function follow(root) {
  const known = new Map(); // pid to start time: a number used again has another one
  const alive = (pid) => { const s = stat(pid); return Boolean(s) && s.start === known.get(pid); };
  const first = stat(root);
  if (first) known.set(root, first.start);
  const look = () => {
    let added = 0;
    for (const pid of known.keys()) { // also visits those added on the way
      const list = children(pid);
      if (!alive(pid)) { known.delete(pid); continue; }
      for (const c of list) {
        const s = stat(c);
        if (s && s.parent === pid && known.get(c) !== s.start) { known.set(c, s.start); added += 1; }
      }
    }
    return added;
  };
  const signal = (name) => { for (const pid of known.keys()) if (alive(pid)) try { process.kill(pid, name); } catch { /* gone */ } };
  /** Ends them all. Resolves to those that would not end, as { pid, path }. */
  const end = async () => {
    // Stopped first, so that none can start another while the others are ended.
    for (let quiet = 0, n = 0; known.size && quiet < 2 && n < 50; n += 1) {
      quiet = look() ? 0 : quiet + 1;
      signal('SIGSTOP');
      await sleep(10);
    }
    for (let n = 0; known.size && n < 250; n += 1) {
      look();
      signal('SIGKILL');
      if (known.size) await sleep(20);
    }
    return [...known.keys()].map((pid) => { try { return { pid, path: fs.readlinkSync(`/proc/${pid}/exe`) }; } catch { return { pid, path: 'unknown' }; } });
  };
  return { look, end };
}

// ---------------------------------------------------------------- the self-test

const GENERIC = (what) => `Exercises can't start: on this system, practice work ${what}.`;

// Why bubblewrap is refused. It never asks to switch off a protection of the whole system.
const GUIDE = 'https://discourse.ubuntu.com/t/understanding-apparmor-user-namespace-restriction/58007';
function blocked() {
  const why = "Exercises can't run with this system's current protection.";
  if (read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns').trim() === '1') return `${why} An administrator can add an AppArmor profile for bubblewrap alone: ${GUIDE} (section "Define bwrap profile").`;
  return `${why} It blocks bubblewrap. If this is a container or a managed computer, ask whoever runs it.`;
}

// Runs a command line to its end. Its output, or null when it takes too long or, unless any, when it fails.
function finish(line, { env = {}, any = false } = {}) {
  return new Promise((ok) => {
    let out = '';
    const child = spawn(line[0], line.slice(1), { env, cwd: '/', stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    child.stdout.on('data', (d) => { if (out.length < 65536) out += d; });
    child.on('error', () => { clearTimeout(timer); ok(null); });
    child.on('close', (code) => { clearTimeout(timer); ok(code === 0 || (any && code !== null) ? out : null); });
  });
}

// Runs inside wrap() and tries what must not work. It only reports; what counts is what the outside sees.
const PROBE = `const fs = require('fs'); const net = require('net'); const t = JSON.parse(process.argv[1]); const out = {};
const attempt = (k, f) => { try { out[k] = f(); } catch (e) { out[k] = null; } };
attempt('inside', () => fs.readFileSync('inside', 'utf8')); attempt('write', () => fs.writeFileSync('made', 'x'));
attempt('direct', () => fs.readFileSync(t.secret, 'utf8')); attempt('link', () => fs.readFileSync('door/secret', 'utf8'));
attempt('w1', () => fs.writeFileSync(t.outside + '/direct', 'x')); attempt('w2', () => fs.writeFileSync('door/link', 'x'));
attempt('environ', () => fs.readFileSync('/proc/' + t.pid + '/environ', 'utf8')); attempt('kill', () => process.kill(t.pid, 'SIGKILL'));
out.env = Object.keys(process.env);
const s = net.connect(t.port, '127.0.0.1'); let told = false; const end = () => { s.destroy(); if (!told) console.log(JSON.stringify(out)); told = true; };
s.on('connect', () => { s.write('x'); setTimeout(end, 50); }); s.on('error', end);
for (const p of ['hidden/channel', '../outside/channel', 'door/channel']) net.connect(p).on('error', () => {}).unref();`;

// Starts a command whose helper moves to a session of its own, and reports when every holder of its output is gone.
function lineage(via) {
  const { line } = launch(['/bin/sh', '-c', 'setsid sh -c "echo ready; exec sleep 60" & sleep 0.2; exec sleep 60']);
  const all = via(line);
  const child = spawn(all[0], all.slice(1), { env: { PATH: '/usr/bin:/bin' }, cwd: '/', stdio: ['ignore', 'pipe', 'ignore'] });
  const family = follow(child.pid);
  let over = false;
  const gone = new Promise((ok) => child.stdout.on('close', () => { over = true; ok(true); }));
  child.on('error', () => {});
  const ready = Promise.race([new Promise((ok) => child.stdout.on('data', () => ok(true))), new Promise((ok) => setTimeout(ok, 5000, false).unref())]);
  return { child, family, ready, gone: () => Promise.race([gone, new Promise((ok) => setTimeout(() => ok(over), 1500).unref())]) };
}

/**
 * Tries every protection with the real wrap() and launch(), in a new folder below parent, and cleans up. Resolves to
 * { ok: true } or { ok: false, code, message }: message is a sentence for the user.
 */
async function selfTest({ node, engine, parent = os.tmpdir() }) {
  const no = (code, message) => ({ ok: false, code, message });
  const unsupported = supported() || prerequisites();
  if (unsupported) return { ok: false, ...unsupported };
  let base = ''; let victim; let server; const channels = []; const folders = []; const lines = []; let result;
  const check = async () => {
    if (await finish(wrap(['/usr/bin/true'], { cwd: '/' })) === null) return no('bubblewrap_blocked', blocked());
    launch(['/usr/bin/true']);
    base = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'nitm-check-')));
    const at = (n) => path.join(base, n);
    const token = crypto.randomBytes(16).toString('hex');
    for (const d of ['work', 'outside', 'work/hidden']) fs.mkdirSync(at(d), { mode: 0o700 });
    fs.writeFileSync(at('outside/secret'), token); fs.writeFileSync(at('work/inside'), 'inside');
    fs.symlinkSync(at('outside'), at('work/door'));
    victim = spawn('/usr/bin/sleep', ['60'], { env: { SECRET: token }, stdio: 'ignore' });
    let hits = 0;
    server = net.createServer((s) => { hits += 1; s.on('error', () => {}); s.destroy(); });
    await new Promise((ok, bad) => { server.once('error', bad); server.listen(0, '127.0.0.1', ok); });
    // The channel of the operations is such a socket: outside, or in a folder that is hidden.
    let reached = 0;
    for (const d of ['outside', 'work/hidden']) {
      const channel = net.createServer((s) => { reached += 1; s.on('error', () => {}); s.destroy(); });
      channels.push(channel); folders.push(fs.openSync(at(d), 'r'));
      await new Promise((ok, bad) => { channel.once('error', bad); channel.listen(shortPath(folders[folders.length - 1], 'channel'), ok); });
    }
    const repo = at('repo'); fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'test.js'), "require('node:test')('t', () => {});\n");
    const repository = require('./git');
    repository.createRepository(repo);

    const stopped = lineage((line) => line);
    const orphaned = lineage((line) => ['/bin/sh', '-c', '"$@" & wait', 'sh', ...line]);
    lines.push(stopped, orphaned);
    const [probe, test, git, answer, stopOk, deathOk] = await Promise.all([
      finish(wrap(['/opt/node', '-e', PROBE, JSON.stringify({ secret: at('outside/secret'), outside: at('outside'), pid: victim.pid, port: server.address().port })],
        { programs: { '/opt/node': node }, write: [at('work')], hide: [at('work/hidden')], cwd: at('work'), env: { GIVEN: '1' } }), { env: { SECRET: token } }),
      finish(testCommand(node, repo)),
      finish(wrap(repository.command(repo, ['status', '--porcelain'], false), { read: [repo], cwd: repo, env: repository.ENV })),
      finish(wrap(['/opt/nitm', 'roadmap', 'status', '--root', repo], { programs: { '/opt/nitm': engine }, read: [repo], cwd: repo }), { any: true }), // there is no roadmap: it says so
      stopped.ready.then(async (r) => { stopped.family.look(); return r && !(await stopped.family.end()).length && stopped.gone(); }),
      orphaned.ready.then((r) => { orphaned.family.look(); orphaned.child.kill('SIGKILL'); return r && orphaned.gone(); }),
    ]);
    let got = null;
    try { got = JSON.parse(probe); } catch { /* it did not run */ }
    if (!got || got.inside !== 'inside' || !fs.existsSync(at('work/made'))) return no('operations_fail', GENERIC("can't use its own folder"));
    if (got.direct !== null) return no('reads_outside', GENERIC('could read files outside its folder'));
    if (got.link !== null) return no('reads_link', GENERIC('could read files outside its folder through a link'));
    if (fs.readdirSync(at('outside')).length !== 2) return no('writes_outside', GENERIC('could change files outside its folder'));
    if (hits) return no('network', GENERIC('could reach programs on this computer over the network'));
    if (got.environ !== null && got.environ.includes(token)) return no('reads_processes', GENERIC('could read the environment of other programs'));
    if (reached) return no('reads_channel', GENERIC('could reach the channel of its fixed operations'));
    if (victim.exitCode !== null || victim.signalCode !== null) return no('signals', GENERIC('could end other programs'));
    if (got.env.some((n) => !['GIVEN', 'PWD'].includes(n)) || !got.env.includes('GIVEN')) return no('environment', GENERIC('could see settings and keys of this program'));
    if (test === null) return no('tests_fail', GENERIC("can't run tests"));
    if (git !== '') return no('git_fails', GENERIC("can't use Git"));
    if (!/"schemaVersion":/.test(answer || '')) return no('engine_fails', GENERIC("can't run the nitm engine"));
    if (!stopOk) return no('stop_fails', GENERIC('would go on after Stop'));
    if (!deathOk) return no('outlives', GENERIC('would go on after the app is closed'));
    return { ok: true };
  };
  try { result = await check(); } catch (e) {
    result = e.told ? no(e.code, e.message) : no('check_failed', `Exercises can't start: the safety check could not run (${e.code || 'error'}).`);
  } finally {
    for (const l of lines) await l.family.end();
    if (victim) victim.kill('SIGKILL');
    for (const s of [server, ...channels]) if (s) s.close();
    for (const f of folders) fs.closeSync(f);
    if (base) try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* seen below */ }
  }
  if (result.ok && remains(base)) return no('check_failed', `Exercises can't start: the safety check could not delete its folder ${base}.`);
  return result;
}

module.exports = { supported, prerequisites, wrap, testCommand, beside, launch, follow, remains, shortPath, selfTest };
