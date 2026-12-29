'use strict';
require('./helpers/tmp-clean.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const runner = path.resolve(__dirname, '../scripts/go-test.js');
test('Go process runner detects pass, failure, panic, missing, and skip', t => {
  if (spawnSync('go', ['version']).error) return t.skip('Go is not installed');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-runner-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module fixture\n\ngo 1.25\n');
    fs.writeFileSync(path.join(dir, 'fixture_test.go'), `package fixture
import ("fmt"; "os"; "strings"; "testing")
func TestMain(m *testing.M) { for _, a := range os.Args { if strings.HasPrefix(a, "-test.list=") && os.Getenv("DUPLICATE_LIST") == "1" { fmt.Println("TestPass\\nTestPass"); os.Exit(0) }; if strings.HasPrefix(a, "-test.run=") && os.Getenv("MISSING") == "1" || strings.HasPrefix(a, "-test.list=") && os.Getenv("EMPTY_LIST") == "1" { os.Exit(0) } }; os.Exit(m.Run()) }
func TestPass(t *testing.T) {}
func TestFail(t *testing.T) { if os.Getenv("FAIL") == "1" { t.Fatal("failure detail") } }
func TestPanic(t *testing.T) { if os.Getenv("PANIC") == "1" { panic("panic detail") } }
func TestExit(t *testing.T) { if os.Getenv("EXIT_ZERO") == "1" { os.Exit(0) } }
func Example() { fmt.Println("hello")
// Output: hello
}
func FuzzValue(f *testing.F) { f.Add("seed"); f.Fuzz(func(t *testing.T, s string) {}) }
`);
    const run = (extra = {}, args = []) => spawnSync(process.execPath, [runner, '--package', '.', '--engine-only', '--workers', '2', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...extra } });
    let r = run(); assert.equal(r.status, 0, r.stderr + r.stdout);
    r = run({ FAIL: '1' }); assert.equal(r.status, 1); assert.match(r.stdout + r.stderr, /failure detail/);
    r = run({ PANIC: '1' }); assert.equal(r.status, 1); assert.match(r.stdout + r.stderr, /panic detail/);
    r = run({ MISSING: '1' }); assert.equal(r.status, 1); assert.match(r.stdout + r.stderr, /missing/i);
    r = run({ EMPTY_LIST: '1' }); assert.equal(r.status, 1); assert.match(r.stdout + r.stderr, /empty|no tests/i);
    r = run({ DUPLICATE_LIST: '1' }); assert.equal(r.status, 1); assert.match(r.stdout + r.stderr, /duplicate/i);
    r = run({}, ['--skip', '^TestA$|^TestB$/x']); assert.equal(r.status, 1); assert.match(r.stdout + r.stderr, /skip.*\//i);
    r = run({ EXIT_ZERO: '1' }); assert.equal(r.status, 1); assert.match(r.stdout + r.stderr, /panic/i);
    r = run({ FAIL: '1' }, ['--skip', '^TestFail$']); assert.equal(r.status, 0, r.stderr + r.stdout);
    r = run({ FAIL: '1' }, ['--skip', '.*']); assert.equal(r.status, 0, r.stderr + r.stdout);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('race discovery includes packages containing only race tests', { skip: process.platform !== 'linux', timeout: 120000 }, t => {
  if (spawnSync('go', ['version']).error) return t.skip('Go is not installed');
  if (spawnSync('go', ['env', 'CGO_ENABLED'], { encoding: 'utf8' }).stdout.trim() !== '1') return t.skip('Race detector requires CGO');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-runner-race-'));
  try {
    fs.mkdirSync(path.join(dir, 'engine'));
    fs.mkdirSync(path.join(dir, 'raceonly'));
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module fixture\n\ngo 1.25\n');
    fs.writeFileSync(path.join(dir, 'engine', 'engine_test.go'), 'package engine\nimport "testing"\nfunc TestEngine(t *testing.T) {}\n');
    fs.writeFileSync(path.join(dir, 'raceonly', 'race_test.go'), '//go:build race\n\npackage raceonly\nimport "testing"\nfunc TestRaceOnly(t *testing.T) { t.Fatal("race-only package ran") }\n');
    const r = spawnSync(process.execPath, [runner, '--package', './engine', '--workers', '1', '--race'], { cwd: dir, encoding: 'utf8', env: process.env, timeout: 110000 });
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stderr + r.stdout, /race-only package ran/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Go runner reports both phases even when one fails', t => {
  if (spawnSync('go', ['version']).error) return t.skip('Go is not installed');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-runner-both-'));
  try {
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module fixture\n\ngo 1.25\n');
    const engine = path.join(dir, 'engine'), other = path.join(dir, 'other');
    for (const folder of [engine, other]) fs.mkdirSync(folder);
    const run = () => spawnSync(process.execPath, [runner, '--package', './engine', '--workers', '1'],
      { cwd: dir, encoding: 'utf8' });
    const write = (folder, body) => fs.writeFileSync(path.join(folder, 'fixture_test.go'), body);
    write(engine, 'package engine\nimport "testing"\nfunc TestEngine(t *testing.T) { t.Fatal("engine ran") }\n');
    write(other, 'package other\nimport "testing"\nfunc TestOther(t *testing.T) { t.Fatal("other ran") }\n');
    let r = run();
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /other ran/);
    assert.match(r.stdout + r.stderr, /engine ran/);

    write(engine, 'package engine\nvar _ = engineBuildFailure\n');
    r = run();
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /other ran/);
    assert.match(r.stdout + r.stderr, /undefined: engineBuildFailure/);

    write(engine, 'package engine\nimport "testing"\nfunc TestEngine(t *testing.T) {}\n');
    write(other, 'package other\nvar _ = otherBuildFailure\n');
    r = run();
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /undefined: otherBuildFailure/);
    assert.match(r.stdout + r.stderr, /Engine: 1 tests/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('interrupt and cancellation kill test descendants on Linux', { skip: process.platform !== 'linux', timeout: 260000 }, async t => {
  if (spawnSync('go', ['version']).error) return t.skip('Go is not installed');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-runner-signal-'));
  try {
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module fixture\n\ngo 1.25\n');
    fs.writeFileSync(path.join(dir, 'fixture_test.go'), `package fixture
import ("fmt"; "os"; "os/exec"; "testing")
func TestChild(t *testing.T) {
  c := exec.Command("sleep", "60"); if err := c.Start(); err != nil { t.Fatal(err) }
  if err := os.WriteFile(os.Getenv("PIDFILE"), []byte(fmt.Sprint(c.Process.Pid)), 0600); err != nil { t.Fatal(err) }
  c.Wait()
}
`);
    for (const signal of ['SIGINT', 'SIGTERM']) {
      const pidfile = path.join(dir, signal);
      const child = spawn(process.execPath, [runner, '--package', '.', '--engine-only', '--workers', '1'], {
        cwd: dir, env: { ...process.env, PIDFILE: pidfile }, stdio: 'ignore'
      });
      const exited = new Promise(resolve => child.on('exit', resolve));
      let pid;
      try {
        const deadline = Date.now() + 120000;
        while (!fs.existsSync(pidfile) && child.exitCode === null && child.signalCode === null && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
        assert.ok(fs.existsSync(pidfile), 'child did not start');
        pid = Number(fs.readFileSync(pidfile, 'utf8'));
        child.kill(signal);
        assert.notEqual(await exited, 0);
        let state;
        try { state = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')[2]; } catch (_) {}
        assert.ok(!state || state === 'Z', `descendant ${pid} still running (${state})`);
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL');
        if (pid) try { process.kill(pid, 'SIGKILL'); } catch (_) {}
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
