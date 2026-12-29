'use strict';

require('./helpers/tmp-clean.js');
// bin/factory-ui.js against a small compiled stand-in engine in a real verified bundle, and once
// against the real engine. Needs Go to build them; a terminal is simulated by marking the pipes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { PassThrough } = require('node:stream');
const dist = require('../scripts/v7-dist.js');
const { hostTarget } = require('../bin/engine.js');
const { cmdFactoryUI } = require('../bin/factory-ui.js');

const REPO = path.join(__dirname, '..');
const UI = path.join(REPO, 'bin', 'factory-ui.js');
const WINDOWS = process.platform === 'win32';
const noGo = spawnSync('go', ['version']).status !== 0 && 'Go is not on PATH';
const skip = noGo || (!hostTarget() && 'no engine target for this host');

const STUB = `package main

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func main() {
	mode := os.Getenv("STUB_MODE")
	_ = os.WriteFile(os.Getenv("STUB_PID"), []byte(strconv.Itoa(os.Getpid())), 0o600)
	n := 0
	link := func() {
		n++
		fmt.Printf("{\\"v\\":1,\\"type\\":\\"link\\",\\"url\\":\\"http://127.0.0.1:4321/#%043d\\"}\\n", n)
	}
	switch {
	case strings.Join(os.Args[1:], " ") != "factory ui":
		os.Exit(9)
	case mode == "error":
		fmt.Println(\`{"v":1,"type":"error","code":"not_a_repository","message":"Open a Git checkout."}\`)
		os.Exit(1)
	case mode == "junk":
		fmt.Println("panic: " + strings.Repeat("x", 4000))
	case mode == "die":
		link()
		time.Sleep(200 * time.Millisecond)
		os.Exit(3)
	case mode == "hang":
		signal.Ignore(os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
		link()
		time.Sleep(time.Minute)
	case mode == "slow":
		// Listening but not yet ready.
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			os.Exit(8)
		}
		_ = os.WriteFile(os.Getenv("STUB_PID")+".port", []byte(strconv.Itoa(l.Addr().(*net.TCPAddr).Port)), 0o600)
		_, _ = io.Copy(io.Discard, os.Stdin)
		return
	case mode == "silent":
		time.Sleep(time.Minute)
	}
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	go func() { <-stop; os.Exit(0) }()
	link()
	for in := bufio.NewScanner(os.Stdin); in.Scan(); {
		switch in.Text() {
		case "renew":
			link()
		case "stop":
			return
		}
	}
}
`;

// Every path has a space, as an operator's may.
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm ui test '));
test.after(() => fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 3 }));
const folder = (name) => fs.mkdtempSync(path.join(BASE, `${name} `));
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function build(source, output, pkg) {
  const r = spawnSync('go', ['build', '-o', output, pkg], {
    cwd: source, encoding: 'utf8', env: { ...process.env, GOTOOLCHAIN: 'local', GOPROXY: 'off', GOWORK: 'off', CGO_ENABLED: '0' },
  });
  assert.equal(r.status, 0, r.stderr);
}

// A package bin/ directory whose verified engine for this host is `program`.
function bundle(program) {
  const binDir = folder('package bin');
  const dir = path.join(binDir, 'nitm-engine');
  fs.mkdirSync(dir);
  const artifacts = dist.targets.map((target) => {
    const bytes = target === hostTarget() ? fs.readFileSync(program) : Buffer.from(target);
    fs.writeFileSync(path.join(dir, dist.filename(target)), bytes, { mode: 0o755 });
    return { target, file: dist.filename(target), sha256: sha(bytes) };
  });
  const manifest = Buffer.from(JSON.stringify({ schema: 1, goVersion: 'go1.22.0', sourceRevision: 'a'.repeat(40), artifacts }));
  fs.writeFileSync(path.join(dir, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(binDir, 'nitm-engine.sha256'), `${sha(manifest)}\n`);
  return binDir;
}

let stubBin;
function stubBundle() {
  if (stubBin) return stubBin;
  const source = folder('stub source');
  fs.writeFileSync(path.join(source, 'go.mod'), 'module example.test/stub\n\ngo 1.22\n');
  fs.writeFileSync(path.join(source, 'main.go'), STUB);
  const program = path.join(source, WINDOWS ? 'stub.exe' : 'stub');
  build(source, program, '.');
  stubBin = bundle(program);
  return stubBin;
}

const RUNNER = path.join(BASE, 'run.js');
fs.writeFileSync(RUNNER, `
for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, 'isTTY', { value: true });
if (process.env.KILL_AT_SPAWN) {
  // Dies as soon as the code that called spawn has run, before any output is read.
  const cp = require('child_process');
  const spawn = cp.spawn;
  cp.spawn = (...args) => {
    const child = spawn(...args);
    require('fs').writeFileSync(process.env.STUB_PID, String(child.pid));
    require('fs').writeFileSync(process.env.STUB_PID + '.copy', require('path').basename(require('path').dirname(args[0])));
    process.nextTick(() => process.kill(process.pid, 'SIGKILL'));
    return child;
  };
}
if (process.env.REFUSE_COPY_RENAME) {
  const fs = require('fs');
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).includes('nitm-factory-ui-')) throw Object.assign(new Error('copy rename denied'), { code: 'EPERM' });
    return rename(from, to);
  };
}
require(${JSON.stringify(UI)}).cmdFactoryUI(process.argv[2], { binDir: process.argv[3],
  ...(process.env.FACTS_TEST ? { facts: require(${JSON.stringify(path.join(REPO, 'test/helpers/setup-facts-stub.js'))}), definitions: 'a'.repeat(64) } : {}),
}).then((code) => { process.exitCode = code; });
`);
// Stands for the shell or npx that started the command.
const PARENT = path.join(BASE, 'parent.js');
fs.writeFileSync(PARENT, `
// Otherwise libuv's Windows job object kills the launcher with its parent,
// leaving it no chance to detect the dead parent or run its own cleanup.
require('child_process').spawn(process.execPath, process.argv.slice(2), { stdio: 'inherit', detached: process.platform === 'win32', windowsHide: true });
setInterval(() => {}, 1000);
`);

async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!await check()) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const alive = (pid) => { try { process.kill(pid, 0); } catch (ex) { return ex.code !== 'ESRCH'; }
  // A killed orphan can stay a zombie where nothing reaps it.
  try { return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch (_) { return true; } };

function start(t, { mode = '', binDir = stubBundle(), cwd = folder('checkout'), viaParent = false, killAtSpawn = false, refuseCopyRename = false, tmp = folder('tmp'), factsTest = false } = {}) {
  const pidFile = path.join(folder('pid'), 'pid');
  const env = { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, STUB_MODE: mode, STUB_PID: pidFile, KILL_AT_SPAWN: killAtSpawn ? '1' : '', FACTS_TEST: factsTest ? '1' : '' };
  if (refuseCopyRename) env.REFUSE_COPY_RENAME = '1';
  const argv = [RUNNER, cwd, binDir];
  const child = spawn(process.execPath, viaParent ? [PARENT, ...argv] : argv, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const run = { child, tmp, pidFile, out: '', err: '', code: undefined, closed: false };
  child.stdout.on('data', (d) => { run.out += d; });
  child.stderr.on('data', (d) => { run.err += d; });
  child.stdin.on('error', () => {});
  child.on('exit', (code) => { run.code = code; });
  // Closes once nothing holds the output, so it covers a grandchild too.
  child.stdout.on('close', () => { run.closed = true; });
  run.links = () => run.out.match(/http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]{43}/g) || [];
  run.linked = (n = 1) => until(() => run.links().length >= n, `link ${n}: ${run.err}`, 15000);
  run.enginePid = () => Number(fs.readFileSync(pidFile, 'utf8'));
  run.ended = async (ms = 2500) => { await until(() => run.code !== undefined && run.closed, 'still running', ms); return run.code; };
  t.after(() => {
    child.stdin.end();
    child.kill('SIGKILL');
    if (fs.existsSync(pidFile) && alive(run.enginePid())) process.kill(run.enginePid(), 'SIGKILL');
  });
  return run;
}

const nothingLeft = (run) => assert.deepEqual(fs.readdirSync(run.tmp), [], 'a private copy was left behind');

test('factory ui refuses to run without a terminal, before touching the engine', async () => {
  for (const tty of [{ in: false, out: true }, { in: true, out: false }]) {
    const stdin = Object.assign(new PassThrough(), { isTTY: tty.in });
    const stdout = Object.assign(new PassThrough(), { isTTY: tty.out });
    const stderr = new PassThrough();
    assert.equal(await cmdFactoryUI(BASE, { binDir: path.join(BASE, 'none'), stdin, stdout, stderr }), 1);
    assert.match(String(stderr.read()), /needs an interactive terminal/);
    assert.equal(stdout.read(), null);
  }
});

test('factory ui refuses a missing or tampered engine', { skip }, async (t) => {
  const missing = start(t, { binDir: folder('empty package') });
  assert.equal(await missing.ended(), 1);
  assert.match(missing.err, /engine, which is unavailable/);

  const binDir = folder('tampered');
  fs.cpSync(stubBundle(), binDir, { recursive: true });
  fs.appendFileSync(path.join(binDir, 'nitm-engine', dist.filename(hostTarget())), 'x');
  const tampered = start(t, { binDir });
  assert.equal(await tampered.ended(), 1);
  assert.match(tampered.err, /Engine integrity check failed/);
  for (const run of [missing, tampered]) {
    assert.equal(run.out, '');
    nothingLeft(run);
  }
});

test('one link, a new one on Enter, and a clean stop at end of input', { skip }, async (t) => {
  const run = start(t);
  await run.linked();
  assert.equal(run.links().length, 1);
  assert.match(run.out, /Press Enter for a new link, or Ctrl\+C to stop/);
  run.child.stdin.write('\n');
  await run.linked(2);
  run.child.stdin.write('\r\n');
  await run.linked(3);
  assert.equal(new Set(run.links()).size, 3);
  run.child.stdin.end();
  assert.equal(await run.ended(), 0);
  assert.equal(run.err, '');
  assert.equal(alive(run.enginePid()), false);
  nothingLeft(run);
});

test('interrupt, termination and hangup stop both processes', { skip: skip || (WINDOWS && 'Windows cannot send these signals to one process') }, async (t) => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const run = start(t);
    await run.linked();
    run.child.kill(signal);
    assert.equal(await run.ended(), 0, signal);
    assert.equal(alive(run.enginePid()), false, signal);
    nothingLeft(run);
  }
});

test('a killed command leaves no engine process and, off Windows, no copy', { skip }, async (t) => {
  const run = start(t);
  await run.linked();
  const pid = run.enginePid();
  run.child.kill('SIGKILL');
  await until(() => !alive(pid) && run.closed, 'the engine outlived its parent', 2000);
  if (!WINDOWS) nothingLeft(run);
});

test('a command killed during startup closes its port and leaves no running engine; the next launch sweeps any copy', { skip }, async (t) => {
  // Right after spawn: the engine may not even have run yet.
  const early = start(t, { mode: 'slow', killAtSpawn: true });
  await until(() => early.code !== undefined || early.child.signalCode, 'the command was not killed');
  await until(() => !alive(early.enginePid()), 'the engine outlived its parent', 2000);
  if (!WINDOWS) nothingLeft(early);

  // Listening, with no link yet.
  const run = start(t, { mode: 'slow' });
  const portFile = `${run.pidFile}.port`;
  await until(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8'), 'the engine did not listen');
  const port = Number(fs.readFileSync(portFile, 'utf8'));
  run.child.kill('SIGKILL');
  await until(() => !alive(run.enginePid()) && run.closed, 'the engine outlived its parent', 2000);
  await until(() => closed(port), 'the engine port stayed open', 2000);
  assert.equal(run.out, '');
  // The child can listen before spawn returns and the launcher unlinks its copy; the next launch removes it.
  const next = start(t, { mode: 'error', tmp: run.tmp });
  assert.equal(await next.ended(), 1);
  nothingLeft(next);
});

test('the command stops when the process that started it is killed', { skip }, async (t) => {
  const run = start(t, { viaParent: true });
  await run.linked();
  const pid = run.enginePid();
  run.child.kill('SIGKILL');
  // stdin stays open here: only the parent check can end the command.
  await until(() => run.closed && !alive(pid), 'still running two seconds later', 2000);
  if (WINDOWS) await until(() => fs.readdirSync(run.tmp).length === 0, 'launcher did not remove its copy');
  nothingLeft(run);
});

test('private copies keep an owner even if a temporary directory cannot be renamed', { skip }, async (t) => {
  // On Unix the running copy is already unlinked by the time a link appears;
  // see its original name at spawn, where it still exists on all platforms.
  const run = start(t, { mode: 'slow', killAtSpawn: true, refuseCopyRename: true });
  await until(() => run.code !== undefined || run.child.signalCode, 'the command was not killed');
  await until(() => !alive(run.enginePid()) && run.closed, 'the engine outlived its parent', 2000);
  assert.match(fs.readFileSync(`${run.pidFile}.copy`, 'utf8'), new RegExp(`^nitm-factory-ui-${run.child.pid}-`));
  const next = start(t, { mode: 'error', tmp: run.tmp });
  assert.equal(await next.ended(), 1);
  nothingLeft(next);
});

test('a copy left by a killed run is removed by the next, and a live one is kept', { skip }, async (t) => {
  const tmp = folder('tmp');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const stale = path.join(tmp, `nitm-factory-ui-${dead}-old`);
  const live = path.join(tmp, `nitm-factory-ui-${process.pid}-other`);
  fs.mkdirSync(stale);
  fs.mkdirSync(live);
  const run = start(t, { mode: 'error', tmp });
  assert.equal(await run.ended(), 1);
  assert.deepEqual(fs.readdirSync(run.tmp), [path.basename(live)]);
});

test('an engine that will not stop is killed within two seconds', { skip }, async (t) => {
  const run = start(t, { mode: 'hang' });
  await run.linked();
  run.child.stdin.end();
  assert.equal(await run.ended(2000), 0);
  assert.equal(alive(run.enginePid()), false);
  nothingLeft(run);
});

test('engine failures are reported without echoing its output', { skip }, async (t) => {
  for (const [mode, message, ms] of [
    ['error', /^Open a Git checkout\.\n$/, 5000],
    ['junk', /^Factory UI stopped: the engine sent something unexpected\.\n$/, 5000],
    ['die', /^Factory UI stopped unexpectedly\.\n$/, 5000],
    ['silent', /^Factory UI did not start within 10 seconds\.\n$/, 15000],
  ]) {
    const run = start(t, { mode });
    assert.equal(await run.ended(ms), 1, mode);
    assert.match(run.err, message, mode);
    assert.doesNotMatch(run.out, /panic|xxxx/, mode);
    assert.equal(alive(run.enginePid()), false, mode);
    nothingLeft(run);
  }
});

const closed = (port) => new Promise((resolve) => {
  const c = net.connect(port, '127.0.0.1');
  c.on('connect', () => { c.destroy(); resolve(false); });
  c.on('error', () => resolve(true));
});

test('the real engine pairs one link, revokes on Enter and closes its port', { skip, timeout: 180000 }, async (t) => {
  const program = path.join(folder('real engine'), WINDOWS ? 'nitm.exe' : 'nitm');
  build(REPO, program, './cmd/nitm');
  const checkout = folder('real checkout');
  assert.equal(spawnSync('git', ['init', '-q', checkout]).status, 0);
  const run = start(t, { binDir: bundle(program), cwd: checkout, factsTest: true });
  await run.linked();
  const link = new URL(run.links()[0]);
  const code = link.hash.slice(1);
  const pair = () => fetch(`${link.origin}/api/pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: link.origin, Connection: 'close' }, body: JSON.stringify({ code }),
  });
  const paired = await pair();
  assert.equal(paired.status, 200);
  const { token } = await paired.json();
  const checked = await fetch(`${link.origin}/api/evals/check`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Factory-Token': token, Origin: link.origin, Connection: 'close' }, body: '{}',
  });
  assert.equal(checked.status, 200);
  const report = await checked.json();
  assert.equal(report.version, '7.0.0');
  assert.ok(report.setup);
  const preferences = () => fetch(`${link.origin}/api/preferences`, { headers: { 'X-Factory-Token': token, Connection: 'close' } });
  assert.equal((await preferences()).status, 200);
  assert.equal((await pair()).status, 401);
  run.child.stdin.write('\n');
  await run.linked(2);
  assert.equal((await preferences()).status, 401);
  run.child.stdin.end();
  assert.equal(await run.ended(), 0);
  assert.equal(await closed(Number(link.port)), true);
  assert.equal(run.err, '');
  nothingLeft(run);
  assert.ok(fs.existsSync(path.join(checkout, '.git')));
});

test('the real terminal launcher binds facts to the checkout from nested folders and symlinks', { skip, timeout: 180000 }, async (t) => {
  const program = path.join(folder('root engine'), WINDOWS ? 'nitm.exe' : 'nitm');
  build(REPO, program, './cmd/nitm');
  const binDir = bundle(program);
  const checkout = folder('root checkout');
  const git = (...args) => {
    const result = spawnSync('git', ['-C', checkout, '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args]);
    assert.equal(result.status, 0, String(result.stderr));
  };
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'initial');
  fs.writeFileSync(path.join(checkout, 'package.json'), '{"workspaces":["apps/*"]}');
  const nested = path.join(checkout, 'nested', 'child');
  const app = path.join(checkout, 'apps', 'shop');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  const tree = path.join(BASE, 'linked root checkout');
  git('worktree', 'add', '-q', '-b', 'linked-root', tree);
  const worktreeSub = path.join(tree, 'packages', 'api');
  fs.mkdirSync(worktreeSub, { recursive: true });
  const alias = path.join(BASE, 'symlink to app');
  try { fs.symlinkSync(app, alias, 'junction'); }
  catch (error) { if (!WINDOWS || !['EPERM', 'EACCES'].includes(error.code)) throw error; }
  const inputs = [nested, worktreeSub, app, ...(fs.existsSync(alias) ? [alias] : [])];
  for (const cwd of inputs) {
    const run = start(t, { binDir, cwd, factsTest: true });
    await run.linked();
    const link = new URL(run.links()[0]);
    const paired = await fetch(`${link.origin}/api/pair`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: link.origin }, body: JSON.stringify({ code: link.hash.slice(1) }) });
    assert.equal(paired.status, 200, cwd);
    const { token } = await paired.json();
    const response = await fetch(`${link.origin}/api/evals/check`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Factory-Token': token, Origin: link.origin }, body: '{}' });
    assert.equal(response.status, 200, cwd);
    const report = await response.json();
    assert.equal(report.version, '7.0.0', `facts accepted for ${cwd}`);
    assert.equal(report.checkout, path.basename(cwd === worktreeSub ? tree : checkout));
    run.child.stdin.end();
    assert.equal(await run.ended(), 0);
  }
});
