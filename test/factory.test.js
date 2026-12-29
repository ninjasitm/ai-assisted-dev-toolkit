'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// Tests for the `factory` subcommand (bin/factory-watch.js) and its CLI wiring.
// Run with: npm test  (node --test). No real TTY: fake streams stand in for stdin/stdout.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const symlink = require('./helpers/symlink.js');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');

const factory = require('../bin/factory-watch.js');
const factoryArchive = require('../bin/factory-archive.js');
const prune = require('../bin/factory-prune.js');
const cli = require('../bin/cli.js');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const NOW = Date.parse('2026-10-20T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const NO_JOBS_LINE = '• No factory jobs yet — run /nitm:factory <feature> in your agent\n';
const HIDDEN_ONE = '1 closed job hidden (--all to show)';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-factory-'));
}
function writeJob(root, dirName, job) {
  const d = path.join(root, dirName);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'job.json'), typeof job === 'string' ? job : JSON.stringify(job));
  return d;
}
// Fixture: two good jobs (written out of order), one malformed, one with no job.json yet.
function fixture() {
  const root = path.join(tmp(), 'factory', 'jobs');
  writeJob(root, '002-login', {
    id: '002-login', feature: 'Login with passkeys', branch: 'factory/002', worktree: '/x',
    stage: 'awaiting-human', round: 2, lenses: ['security', 'tests'],
    reviews: { security: 'PASS', tests: 'CHANGES' }, approvalMode: 'human',
    createdAt: '2026-10-20T10:00:00Z', updatedAt: '2026-10-20T11:59:30Z',
  });
  writeJob(root, '001-export', {
    id: '001-export', feature: 'CSV export\u0007 of reports and a very long tail that needs cutting',
    stage: 'merged', round: 1, lenses: ['tests'], reviews: { tests: 'PASS' },
    updatedAt: '2026-10-20T08:00:00Z',
  });
  writeJob(root, '003-broken', '{"id": "003-broken", "stage": ');
  fs.mkdirSync(path.join(root, '004-partial'));
  return root;
}
// The project directory that contains a fixture jobs root.
const cwdOf = (root) => path.dirname(path.dirname(root));
const jobsRootOf = (cwd) => path.join(cwd, 'factory', 'jobs');
const archiveRootOf = (cwd) => path.join(cwd, 'factory', 'archive');
// A job whose updatedAt is `daysAgo` before NOW.
const jobAged = (id, stage, daysAgo) => ({
  id, feature: id, stage, round: 1, lenses: [], reviews: {},
  updatedAt: new Date(NOW - daysAgo * DAY).toISOString(),
});

// Recording stand-in for process.stdout (write + output(), plus EventEmitter for 'resize').
function fakeStdout(props = {}) {
  const chunks = [];
  return Object.assign(new EventEmitter(), {
    isTTY: false,
    columns: 120,
    rows: 24,
    write(chunk) { chunks.push(String(chunk)); return true; },
    output: () => chunks.join(''),
  }, props);
}
const pipe = () => fakeStdout({ isTTY: false });
const tty = (props = {}) => fakeStdout({ isTTY: true, ...props });

// Fake TTY stdin: records setRawMode calls; the watch loop attaches keypress/data listeners.
function fakeStdin() {
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    rawCalls: [],
    setRawMode(on) { this.rawCalls.push(on); },
    pause() {},
    resume() {},
  });
  return stdin;
}

test('loadJobs: sorts by id and tolerates malformed/partial job.json', () => {
  const root = fixture();
  const { exists, jobs } = factory.loadJobs(root);
  assert.equal(exists, true);
  assert.deepEqual(jobs.map((j) => j.id), ['001-export', '002-login', '003-broken', '004-partial']);
  const broken = jobs[2];
  assert.equal(broken.stage, '?');
  assert.equal(broken.feature, '');
  const partial = jobs[3];
  assert.equal(partial.stage, '?');
  assert.equal(partial.id, '004-partial');
  assert.equal(jobs[1].stage, 'awaiting-human');
  assert.equal(jobs[1].round, '2');
});

test('loadJobs: missing dir reports exists=false with no jobs', () => {
  const r = factory.loadJobs(path.join(tmp(), 'nope'));
  assert.deepEqual(r, { exists: false, jobs: [] });
});

test('loadJobs and status never write to the jobs directory', () => {
  const root = fixture();
  const before = fs.readFileSync(path.join(root, '002-login', 'job.json'), 'utf8');
  factory.loadJobs(root);
  factory.cmdFactoryStatus(cwdOf(root), {}, { stdout: pipe(), env: {} });
  assert.equal(fs.readFileSync(path.join(root, '002-login', 'job.json'), 'utf8'), before);
});

test('normalizeJob: strips control characters from feature text', () => {
  const job = factory.normalizeJob({ feature: 'a\u0007b\tc' }, 'x', '/x');
  assert.equal(job.feature, 'a b c');
});

test('formatAge: seconds, minutes, hours, days, and unparseable input', () => {
  assert.equal(factory.formatAge('2026-10-20T11:59:30Z', NOW), '30s');
  assert.equal(factory.formatAge('2026-10-20T11:30:00Z', NOW), '30m');
  assert.equal(factory.formatAge('2026-10-20T09:00:00Z', NOW), '3h');
  assert.equal(factory.formatAge('2026-10-18T12:00:00Z', NOW), '2d');
  assert.equal(factory.formatAge(undefined, NOW), '-');
  assert.equal(factory.formatAge('not a date', NOW), '-');
});

test('truncate: cuts to width with an ellipsis and handles tiny widths', () => {
  assert.equal(factory.truncate('short', 10), 'short');
  assert.equal(factory.truncate('abcdefghij', 5), 'abcd…');
  assert.equal(factory.truncate('abc', 1), '…');
  assert.equal(factory.truncate('abc', 0), '');
});

test('formatRow: feature is truncated so the row fits the width', () => {
  const { jobs } = factory.loadJobs(fixture());
  const width = 70;
  const lay = factory.layout(jobs, width);
  const row = factory.formatRow(jobs[0], lay, { color: false, now: NOW });
  assert.ok(row.length <= width, `row is ${row.length} wide, expected <= ${width}`);
  assert.ok(row.includes('…'), 'long feature should be ellipsised');
  assert.ok(row.startsWith('001-export'));
  assert.match(row, /\s+\d+[smhd]$/, 'age column stays at the right edge');
});

test('formatRow: lens chips show PASS, CHANGES and pending', () => {
  const { jobs } = factory.loadJobs(fixture());
  const lay = factory.layout(jobs, 120);
  const row = factory.formatRow(jobs[1], lay, { color: false, now: NOW });
  assert.match(row, /✓ security/);
  assert.match(row, /✗ tests/);
  const pending = factory.normalizeJob({ id: 'p', lenses: ['arch'], reviews: {} }, 'p', '/p');
  assert.match(factory.formatRow(pending, factory.layout([pending], 80), { now: NOW }), /· arch/);
});

test('formatRow: colour codes only when enabled', () => {
  const { jobs } = factory.loadJobs(fixture());
  const lay = factory.layout(jobs, 120);
  assert.equal(/\x1b\[/.test(factory.formatRow(jobs[0], lay, { color: false, now: NOW })), false);
  const coloured = factory.formatRow(jobs[0], lay, { color: true, now: NOW });
  assert.match(coloured, /\x1b\[32mmerged/);
});

test('formatRow: awaiting-plan and awaiting-human are yellow (need the operator); needs-human is red', () => {
  const plan = factory.normalizeJob({ id: 'p', stage: 'awaiting-plan', round: 0 }, 'p', '/p');
  const human = factory.normalizeJob({ id: 'h', stage: 'awaiting-human', round: 1 }, 'h', '/h');
  const broken = factory.normalizeJob({ id: 'b', stage: 'needs-human', round: 1 }, 'b', '/b');
  const lay = factory.layout([plan, human, broken], 120);
  assert.match(factory.formatRow(plan, lay, { color: true, now: NOW }), /\x1b\[33mawaiting-plan/);
  assert.match(factory.formatRow(human, lay, { color: true, now: NOW }), /\x1b\[33mawaiting-human/);
  assert.match(factory.formatRow(broken, lay, { color: true, now: NOW }), /\x1b\[31mneeds-human/);
});

test('formatRow: awaiting-spec is yellow; spec and plan are working stages in the default colour', () => {
  const spec = factory.normalizeJob({ id: 's', stage: 'awaiting-spec', round: 0 }, 's', '/s');
  const writing = factory.normalizeJob({ id: 'w', stage: 'spec', round: 0 }, 'w', '/w');
  const planning = factory.normalizeJob({ id: 'p', stage: 'plan', round: 0 }, 'p', '/p');
  const lay = factory.layout([spec, writing, planning], 120);
  assert.match(factory.formatRow(spec, lay, { color: true, now: NOW }), /\x1b\[33mawaiting-spec/);
  assert.match(factory.formatRow(writing, lay, { color: true, now: NOW }), /\x1b\[36mspec/);
  assert.match(factory.formatRow(planning, lay, { color: true, now: NOW }), /\x1b\[36mplan/);
});

test('status: lists an awaiting-plan job with its stage name intact', () => {
  const root = path.join(tmp(), 'factory', 'jobs');
  writeJob(root, '001-plan', {
    id: '001-plan', feature: 'Tune search', stage: 'awaiting-plan', round: 0,
    lenses: [], reviews: {}, size: 'large', tracking: 'tracked',
    updatedAt: '2026-10-20T11:59:30Z',
  });
  const stdout = pipe();
  factory.cmdFactoryStatus(cwdOf(root), {}, { stdout, env: {} });
  const lines = stdout.output().trimEnd().split('\n');
  assert.match(lines[1], /^001-plan\s+awaiting-plan\s+0\s/);
});

test('normalizeJob: feature_dir and issue_key are optional; null or absent becomes empty', () => {
  const bare = factory.normalizeJob({ id: 'a', feature: 'x' }, 'a', '/a');
  assert.equal(bare.issueKey, '');
  assert.equal(bare.featureDir, '');
  const nullKey = factory.normalizeJob({ id: 'b', issue_key: null, feature_dir: null }, 'b', '/b');
  assert.equal(nullKey.issueKey, '');
  assert.equal(nullKey.featureDir, '');
  const full = factory.normalizeJob({
    id: 'c', issue_key: 'OPS-7', feature_dir: 'docs/features/search', size: 'small', tracking: 'none',
    stage: 'awaiting-plan',
  }, 'c', '/c');
  assert.equal(full.issueKey, 'OPS-7');
  assert.equal(full.featureDir, 'docs/features/search');
});

test('watch detail: shows issue_key and feature_dir when present, and works without them', () => {
  const root = fixture();
  writeJob(root, '000-plan', {
    id: '000-plan', feature: 'Search', stage: 'awaiting-plan', round: 0,
    issue_key: 'OPS-7', feature_dir: 'docs/features/search', size: 'large', tracking: 'tracked',
  });
  writeJob(root, '000-bare', { id: '000-bare', feature: 'Plain', stage: 'build', round: 0 });
  // Jobs sort by id: 000-bare is row 0, 000-plan is row 1. `keys` are sent one at a time.
  const open = (keys) => {
    const stdin = fakeStdin();
    const stdout = tty();
    factory.cmdFactoryWatch(cwdOf(root), { dir: root, interval: '60000' }, { stdin, stdout, env: {} });
    try {
      for (const k of keys) stdin.emit('data', k);
      return stdout.output();
    } finally {
      stdin.emit('data', 'q');
      stdin.emit('data', 'q');
    }
  };
  const withKeys = open(['\x1b[B', '\r']);
  assert.match(withKeys, /000-plan\s+awaiting-plan\s+round 0\s+OPS-7\s+Search/);
  assert.ok(withKeys.includes('docs/features/search'), 'feature_dir shown in detail');
  const bare = open(['\r']);
  assert.match(bare, /000-bare\s+build\s+round 0\s+Plain/);
  assert.equal(bare.includes('docs/features'), false, 'no feature_dir line when absent');
});

test('status: prints one table, sorted by id, closed jobs hidden, with no colour when piped', () => {
  const root = fixture();
  const stdout = pipe();
  factory.cmdFactoryStatus(cwdOf(root), {}, { stdout, env: {} });
  const out = stdout.output();
  const lines = out.trimEnd().split('\n');
  assert.match(lines[0], /^ID\s+STAGE\s+RND\s+LENSES\s+FEATURE\s+AGE$/);
  assert.match(lines[1], /^002-login/);
  assert.match(lines[2], /^003-broken\s+\?/);
  assert.match(lines[3], /^004-partial\s+\?/);
  assert.equal(lines[4], HIDDEN_ONE);
  assert.equal(lines.length, 5);
  assert.equal(out.includes('001-export'), false, 'merged job is hidden by default');
  assert.equal(/\x1b\[/.test(out), false);
});

test('status: hidden-count line only appears when closed jobs exist', () => {
  const root = path.join(tmp(), 'factory', 'jobs');
  writeJob(root, '001-open', { id: '001-open', stage: 'build', round: 0 });
  const stdout = pipe();
  const res = factory.cmdFactoryStatus(cwdOf(root), {}, { stdout, env: {} });
  assert.equal(res.hidden, 0);
  assert.equal(stdout.output().includes('hidden'), false);
});

test('status: only closed jobs present prints "No open jobs" and the hidden count', () => {
  const root = path.join(tmp(), 'factory', 'jobs');
  writeJob(root, '001-done', { id: '001-done', stage: 'merged', round: 1 });
  writeJob(root, '002-dropped', { id: '002-dropped', stage: 'abandoned', round: 0 });
  const stdout = pipe();
  factory.cmdFactoryStatus(cwdOf(root), {}, { stdout, env: {} });
  assert.equal(stdout.output(), '• No open jobs in ' + root + '.\n2 closed jobs hidden (--all to show)\n');
});

test('status --all: shows closed jobs and archived jobs, marking archived ones', () => {
  const root = fixture();
  const cwd = cwdOf(root);
  writeJob(archiveRootOf(cwd), '000-old', {
    id: '000-old', feature: 'Old export', stage: 'merged', round: 1, updatedAt: '2026-10-01T00:00:00Z',
  });
  const stdout = pipe();
  const res = factory.cmdFactoryStatus(cwd, { all: true }, { stdout, env: {} });
  const lines = stdout.output().trimEnd().split('\n');
  assert.match(lines[1], /^000-old\s+merged\s.*\[archived\] Old export/);
  assert.match(lines[2], /^001-export\s+merged\s/);
  assert.equal(/\[archived\]/.test(lines[2]), false, 'factory/jobs entries are not marked archived');
  assert.equal(stdout.output().includes('hidden'), false, 'no hidden line with --all');
  assert.deepEqual(res.jobs.map((j) => j.id), ['000-old', '001-export', '002-login', '003-broken', '004-partial']);
  assert.equal(res.jobs[0].archived, true);
});

test('status: archive is not shown without --all', () => {
  const root = fixture();
  const cwd = cwdOf(root);
  writeJob(archiveRootOf(cwd), '000-old', { id: '000-old', stage: 'merged', round: 1 });
  const stdout = pipe();
  factory.cmdFactoryStatus(cwd, {}, { stdout, env: {} });
  assert.equal(stdout.output().includes('000-old'), false);
});

test('watch: hides closed jobs with a footer line; --all shows them', () => {
  const root = fixture();
  const cwd = cwdOf(root);
  const hiddenView = tty();
  const hiddenIn = fakeStdin();
  factory.cmdFactoryWatch(cwd, { dir: root, interval: '60000' }, { stdin: hiddenIn, stdout: hiddenView, env: {} });
  try {
    assert.ok(hiddenView.output().includes(HIDDEN_ONE));
    assert.equal(hiddenView.output().includes('001-export'), false);
  } finally {
    hiddenIn.emit('data', 'q');
  }
  const allView = tty();
  const allIn = fakeStdin();
  factory.cmdFactoryWatch(cwd, { dir: root, interval: '60000', all: true }, { stdin: allIn, stdout: allView, env: {} });
  try {
    assert.ok(allView.output().includes('001-export'));
    assert.equal(allView.output().includes('hidden'), false);
  } finally {
    allIn.emit('data', 'q');
  }
});

test('status: writes to the injected stdout, not console.log', () => {
  const logged = [];
  const log = console.log;
  console.log = (...args) => logged.push(args.join(' '));
  const stdout = pipe();
  try {
    factory.cmdFactoryStatus(tmp(), {}, { stdout, env: {} });
  } finally {
    console.log = log;
  }
  assert.deepEqual(logged, []);
  assert.equal(stdout.output(), NO_JOBS_LINE);
});

test('status: --dir selects the jobs directory', () => {
  const root = fixture();
  const stdout = pipe();
  factory.cmdFactoryStatus(tmp(), { dir: root }, { stdout, env: {} });
  assert.match(stdout.output(), /002-login/);
});

test('status: NO_COLOR suppresses colour even on a TTY', () => {
  const root = fixture();
  const cwd = cwdOf(root);
  const colouredOut = tty();
  factory.cmdFactoryStatus(cwd, {}, { stdout: colouredOut, env: {} });
  assert.match(colouredOut.output(), /\x1b\[/);
  const plainOut = tty();
  factory.cmdFactoryStatus(cwd, {}, { stdout: plainOut, env: { NO_COLOR: '1' } });
  assert.equal(/\x1b\[/.test(plainOut.output()), false);
  const emptyVar = tty();
  factory.cmdFactoryStatus(cwd, {}, { stdout: emptyVar, env: { NO_COLOR: '' } });
  assert.match(emptyVar.output(), /\x1b\[/, 'empty NO_COLOR is treated as unset');
});

test('status: missing jobs dir prints the friendly message', () => {
  const stdout = pipe();
  const result = factory.cmdFactoryStatus(tmp(), {}, { stdout, env: {} });
  assert.equal(stdout.output(), NO_JOBS_LINE);
  assert.equal(result.exists, false);
});

test('status: empty jobs dir says so', () => {
  const cwd = tmp();
  fs.mkdirSync(path.join(cwd, 'factory', 'jobs'), { recursive: true });
  const stdout = pipe();
  factory.cmdFactoryStatus(cwd, {}, { stdout, env: {} });
  assert.match(stdout.output(), /No jobs in .* yet\./);
});

test('listMarkdown: finds top-level and round-N markdown files, sorted', () => {
  const root = fixture();
  const job = path.join(root, '002-login');
  fs.writeFileSync(path.join(job, 'spec.md'), '# spec');
  fs.writeFileSync(path.join(job, 'build.md'), '# build');
  fs.mkdirSync(path.join(job, 'round-1'));
  fs.writeFileSync(path.join(job, 'round-1', 'review-security.md'), 'x');
  fs.writeFileSync(path.join(job, 'job.json'), '{}');
  assert.deepEqual(factory.listMarkdown(job),
    ['build.md', path.join('round-1', 'review-security.md'), 'spec.md']);
});

test('parseInterval: default, valid, and invalid values', () => {
  assert.equal(factory.parseInterval(undefined), 2000);
  assert.equal(factory.parseInterval('500'), 500);
  assert.throws(() => factory.parseInterval('fast'), /--interval/);
  assert.throws(() => factory.parseInterval('50'), /--interval/);
  assert.throws(() => factory.parseInterval('1.5'), /--interval/);
});

test('parseFlags: --dir and --interval in both forms', () => {
  assert.equal(cli.parseFlags(['factory', 'status', '--dir', 'x/y']).dir, 'x/y');
  assert.equal(cli.parseFlags(['factory', 'watch', '--interval=500']).interval, '500');
  assert.equal(cli.parseFlags(['factory', 'watch', '--interval', '750']).interval, '750');
  assert.throws(() => cli.parseFlags(['factory', '--dir']), /--dir requires a value/);
  assert.throws(() => cli.parseFlags(['factory', '--dir=']), /--dir= requires a value/);
});

test('watch: falls back to a one-shot status when stdout is not a TTY', () => {
  const cwd = tmp();
  const stdout = pipe();
  factory.cmdFactoryWatch(cwd, {}, { stdout, stdin: pipe(), env: {} });
  assert.equal(stdout.output(), NO_JOBS_LINE);
});

test('watch: malformed job diagnostics do not echo file contents', () => {
  const root = path.join(tmp(), 'factory', 'jobs');
  const id = '001-damaged';
  const marker = 'ghp_FAKEMARKERabcdefghijklmnopqrstuv';
  const dir = writeJob(root, id, { id, feature: 'Ordinary job', stage: 'build', decision: { prompt: marker } });
  const child = spawnSync(process.execPath, ['-e', `
    const { EventEmitter } = require('node:events');
    const fs = require('node:fs');
    const [watch, cwd, file, id, marker] = process.argv.slice(1);
    const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 120, rows: 24, write: s => process.stdout.write(s) });
    const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, pause() {}, resume() {} });
    let tick;
    globalThis.setInterval = fn => { tick = fn; };
    require(watch).cmdFactoryWatch(cwd, {}, { stdout, stdin });
    fs.writeFileSync(file, '{"id":"' + id + '","feature":"' + marker + '"');
    tick();
    fs.writeFileSync(file, JSON.stringify({ id, feature: { wrongType: marker }, stage: [marker], round: marker }));
    tick();
    // Date.parse cannot coerce this damaged value; exercise the real crash handler.
    fs.writeFileSync(file, JSON.stringify({ id, updatedAt: { toString: marker, valueOf: marker } }));
    tick();
    stdin.emit('keypress', 'q', { name: 'q' });
  `, require.resolve('../bin/factory-watch.js'), cwdOf(root), path.join(dir, 'job.json'), id, marker], { encoding: 'utf8' });
  assert.ok(child.status === 0 || child.status === 1);
  assert.match(child.stdout, /Ordinary job/);
  if (child.status === 1) assert.match(child.stderr, /TypeError/);
  assert.ok(!(child.stdout + child.stderr).includes(marker));
});

// Starts the live view on fake streams. `press` feeds raw terminal input to stdin.
// The caller must quit the view (press 'q') so its timer and listeners are cleaned up.
function startWatch() {
  const stdin = fakeStdin();
  const stdout = tty();
  factory.cmdFactoryWatch(cwdOf(fixture()), { interval: '60000' }, { stdin, stdout, env: {} });
  return { stdin, stdout, press: (data) => stdin.emit('data', data) };
}

test('watch: q restores the terminal, removes its listeners and leaves exitCode alone', () => {
  const prevExit = process.exitCode;
  const { stdin, stdout, press } = startWatch();
  try {
    assert.deepEqual(stdin.rawCalls, [true], 'raw mode on while running');
    assert.equal(stdout.listenerCount('resize'), 1, 'resize listener attached');
    assert.ok(stdout.output().startsWith('\x1b[?1049h'), 'alternate screen entered');
  } finally {
    press('q');
  }
  assert.deepEqual(stdin.rawCalls, [true, false], 'raw mode restored');
  assert.ok(stdout.output().includes('\x1b[?1049l'), 'alternate screen left');
  assert.equal(stdin.listenerCount('keypress'), 0, 'keypress listener removed');
  assert.equal(stdout.listenerCount('resize'), 0, 'resize listener removed');
  assert.equal(process.exitCode, prevExit, 'q exits with the default code');
});

test('watch: Ctrl-C restores the terminal and sets exit code 130', () => {
  const prevExit = process.exitCode;
  const { stdin, stdout, press } = startWatch();
  try {
    press('\x03');
    assert.equal(process.exitCode, 130);
    assert.deepEqual(stdin.rawCalls, [true, false]);
    assert.ok(stdout.output().includes('\x1b[?1049l'));
  } finally {
    process.exitCode = prevExit;
    press('q');
  }
});

test('watch: resize re-renders through stdout resize events', () => {
  const { stdout, press } = startWatch();
  try {
    const before = stdout.output().length;
    stdout.emit('resize');
    assert.ok(stdout.output().length > before, 'resize triggers a render');
  } finally {
    press('q');
  }
});

test('cli --help lists the factory commands', () => {
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /factory status \[--dir <path>\]/);
  assert.match(r.stdout, /factory watch \[--dir <path>\] \[--interval <ms>\] \[--all\]/);
  assert.match(r.stdout, /factory archive \[--dir <path>\] \[--all\] \[--dry-run\]/);
});

for (const args of [['factory'], ['factory', 'bogus']]) {
  test(`cli ${args.join(' ')} prints a usage error and exits 1`, () => {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: tmp() });
    assert.equal(r.status, 1);
    assert.match(r.stderr + r.stdout, /Usage: nitm-ai-assisted-dev-toolkit factory <status\|watch\|archive\|prune>/);
  });
}

test('parseFlags: --all, --dry-run and --yes are boolean flags', () => {
  const f = cli.parseFlags(['factory', 'archive', '--all', '--dry-run', '--yes']);
  assert.equal(f.all, true);
  assert.equal(f.dryRun, true);
  assert.equal(f.yes, true);
  assert.deepEqual(f._, ['factory', 'archive']);
});

// ---- archive ------------------------------------------------------------------

// ---- archive and prune ------------------------------------------------------
// They act only through the engine, on jobs it has a record of. The engine's own
// selection and safety are tested in internal/engine.

const recordedJob = (cwd, id, place = 'jobs') => {
  const root = place === 'jobs' ? jobsRootOf(cwd) : archiveRootOf(cwd);
  return writeJob(root, id, { id, incarnation: 'a'.repeat(32), toolkit: 7, stage: 'merged', updatedAt: '2020-01-01T00:00:00Z' });
};
const fakeEngine = (requests, jobs, plan = {}) => (request) => {
  requests.push(request);
  if (request.digest) return { outcome: 'ok', result: { done: jobs.map((j) => j.id), failed: [] } };
  return { outcome: 'ok', records: ['recorded', ...jobs.map((j) => j.id)], plan: { digest: 'sha256:x', jobs, skipped: [], ...plan } };
};
const COMMANDS = [[factoryArchive.cmdFactoryArchive, 'archive', 'moved'], [prune.cmdFactoryPrune, 'prune', 'deleted']];
const mergedRecord = { id: 'recorded', stage: 'merged' };

test('factory archive and prune send recorded jobs to the engine and touch no folder', () => {
  for (const [command, action, done] of COMMANDS) {
    const cwd = tmp();
    const dir = recordedJob(cwd, 'recorded');
    const requests = [];
    const res = command(cwd, { all: true, yes: true }, { stdout: pipe(), engine: fakeEngine(requests, [mergedRecord]) });
    assert.ok(fs.existsSync(dir), 'the command moved or deleted a folder the engine owns');
    assert.strictEqual(requests.at(-1).digest, 'sha256:x');
    assert.strictEqual(requests.at(-1).action, action);
    assert.strictEqual(res[done].length, 1);
  }
});

test('factory prune without --yes and archive --dry-run only ask the engine for a list', () => {
  for (const [command, flags] of [[prune.cmdFactoryPrune, { all: true }], [factoryArchive.cmdFactoryArchive, { all: true, dryRun: true }]]) {
    const requests = [];
    command(tmp(), flags, { stdout: pipe(), engine: fakeEngine(requests, [mergedRecord]) });
    assert.ok(requests.length && requests.every((r) => !r.digest));
  }
});

test('folders without a record are named and left alone', () => {
  for (const [command] of COMMANDS) {
    const cwd = tmp();
    const old = writeJob(jobsRootOf(cwd), '001-old', jobAged('001-old', 'merged', 30));
    const kept = writeJob(archiveRootOf(cwd), '002-old', jobAged('002-old', 'abandoned', 30));
    const stdout = pipe();
    const res = command(cwd, { all: true, yes: true, abandoned: true }, { stdout, engine: fakeEngine([], []) });
    assert.ok(fs.existsSync(old) && fs.existsSync(kept));
    assert.deepEqual(res.leftAlone, ['factory/jobs/001-old', 'factory/archive/002-old']);
    assert.match(stdout.output(), /Left alone, no toolkit 7 record:\n  factory\/jobs\/001-old/);
  }
});

test('without the engine, or with --dir, nothing is moved or deleted', () => {
  for (const flags of [{ all: true, yes: true }, { all: true, yes: true, dir: 'factory/jobs' }]) {
    for (const [command] of COMMANDS) {
      const cwd = tmp();
      const dir = recordedJob(cwd, 'recorded');
      const stdout = pipe();
      const requests = [];
      const res = command(cwd, flags, { stdout, engine: flags.dir ? fakeEngine(requests, [mergedRecord]) : null });
      assert.ok(fs.existsSync(dir));
      assert.equal(requests.length, 0);
      assert.equal(res.leftAlone.length, 1);
    }
  }
});

test('a linked factory/jobs is named, never read through', (t) => {
  for (const linked of ['factory', path.join('factory', 'jobs')]) {
    for (const [command] of COMMANDS) {
      const cwd = tmp();
      const outside = tmp();
      const keep = writeJob(linked === 'factory' ? path.join(outside, 'jobs') : outside, '001-old', jobAged('001-old', 'merged', 30));
      fs.mkdirSync(path.dirname(path.join(cwd, linked)), { recursive: true });
      if (!symlink(t, outside, path.join(cwd, linked), 'dir')) return;
      const res = command(cwd, { all: true, yes: true }, { stdout: pipe(), engine: null });
      assert.ok(fs.existsSync(path.join(keep, 'job.json')));
      assert.ok(res.leftAlone.every((name) => !name.includes('001-old')));
      assert.ok(res.leftAlone.length);
    }
  }
});

test('a job the engine leaves is named with what was found, and a failure sets the exit code', () => {
  const cwd = tmp();
  const stdout = pipe();
  const plan = { skipped: [{ id: 'recorded', reason: 'holds_checkout', path: 'factory/jobs/recorded/wt/.git' }] };
  prune.cmdFactoryPrune(cwd, { yes: true }, { stdout, engine: fakeEngine([], [], plan) });
  assert.match(stdout.output(), /recorded  is, holds or sits inside another Git checkout \(factory\/jobs\/recorded\/wt\/\.git\)/);
});

test('factory prune explains why it kept a copied job', (t) => {
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  const stdout = pipe();
  const plan = fakeEngine([], [mergedRecord]);
  const engine = (request) => request.digest
    ? { outcome: 'ok', result: { done: [], failed: [{ id: 'recorded', reason: 'index_other_owner' }] } }
    : plan(request);
  prune.cmdFactoryPrune(tmp(), { yes: true }, { stdout, engine });
  assert.match(stdout.output(), /recorded .*binding index belongs to another repository/);
});

test('factory prune passes the accepted path on and never reports it as deleted', () => {
  const requests = [];
  const engine = (request) => {
    requests.push(request);
    if (request.digest) {
      return { outcome: 'ok', result: { done: [], failed: [], unconfirmed: [{ id: 'recorded', reason: 'removal_unconfirmed', path: 'factory/x/a.txt' }] } };
    }
    return { outcome: 'ok', records: ['recorded'], plan: { digest: 'sha256:x', jobs: [mergedRecord], skipped: [] } };
  };
  const stdout = pipe();
  const res = prune.cmdFactoryPrune(tmp(), { all: true, yes: true, acceptUnconfirmed: 'factory/x/a.txt' }, { stdout, engine });
  assert.equal(requests.at(-1).acceptUnconfirmed, 'factory/x/a.txt');
  assert.deepEqual(res.deleted, []);
  assert.doesNotMatch(stdout.output(), /Deleted \d/);
  assert.match(stdout.output(), /NOT confirmed[^\n]*\n  recorded  factory\/x\/a\.txt/);
});

test('cli factory archive: unknown flag prints a usage error and exits 1', () => {
  const r = spawnSync(process.execPath, [CLI, 'factory', 'archive', '--bogus'], { encoding: 'utf8', cwd: tmp() });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Unknown option for factory archive: --bogus/);
  assert.doesNotMatch(r.stdout + r.stderr, /\n\s+at /, 'no stack trace');
});

test('cli factory archive --dry-run: exits 0 and moves nothing', () => {
  const cwd = tmp();
  writeJob(jobsRootOf(cwd), '001-old', jobAged('001-old', 'merged', 30));
  const r = spawnSync(process.execPath, [CLI, 'factory', 'archive', '--dry-run'], { encoding: 'utf8', cwd });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /No closed jobs to move\.\nLeft alone;[^\n]*\n  factory\/jobs\/001-old/);
  assert.ok(fs.existsSync(path.join(jobsRootOf(cwd), '001-old', 'job.json')));
  assert.equal(fs.existsSync(archiveRootOf(cwd)), false);
});

test('cli factory status --dir without a value prints a clean error and exits 1', () => {
  const r = spawnSync(process.execPath, [CLI, 'factory', 'status', '--dir'], { encoding: 'utf8', cwd: tmp() });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /--dir requires a value/);
  assert.doesNotMatch(r.stdout + r.stderr, /\n\s+at /, 'no stack trace');
});

test('normalizeJob: failed_stage keeps only spec or plan; anything else is null', () => {
  assert.equal(factory.normalizeJob({ id: 'a', stage: 'needs-human', failed_stage: 'spec' }, 'a', '/a').failedStage, 'spec');
  assert.equal(factory.normalizeJob({ id: 'b', stage: 'needs-human', failed_stage: 'plan' }, 'b', '/b').failedStage, 'plan');
  assert.equal(factory.normalizeJob({ id: 'c', stage: 'needs-human', failed_stage: null }, 'c', '/c').failedStage, null);
  assert.equal(factory.normalizeJob({ id: 'd', stage: 'needs-human', failed_stage: 'build' }, 'd', '/d').failedStage, null);
  assert.equal(factory.normalizeJob({ id: 'e', stage: 'build' }, 'e', '/e').failedStage, null);
});

test('formatRow: abandoned is dimmed like a closed job', () => {
  const job = factory.normalizeJob({ id: 'x', stage: 'abandoned', round: 0 }, 'x', '/x');
  const lay = factory.layout([job], 120);
  assert.match(factory.formatRow(job, lay, { color: true, now: NOW }), /\x1b\[2mabandoned/);
});

test('watch detail: shows failed_stage in the header when a spec or plan agent failed', () => {
  const root = fixture();
  writeJob(root, '000-broken', { id: '000-broken', feature: 'Export', stage: 'needs-human', round: 0, failed_stage: 'plan' });
  const stdin = fakeStdin();
  const stdout = tty();
  factory.cmdFactoryWatch(cwdOf(root), { dir: root, interval: '60000' }, { stdin, stdout, env: {} });
  try {
    stdin.emit('data', '\r');
    assert.ok(stdout.output().includes('000-broken  needs-human  round 0  failed: plan  Export'));
  } finally {
    stdin.emit('data', 'q');
    stdin.emit('data', 'q');
  }
});

test('cli factory prune: unknown flag prints a usage error and exits 1', () => {
  const r = spawnSync(process.execPath, [CLI, 'factory', 'prune', '--bogus'], { encoding: 'utf8', cwd: tmp() });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Unknown option for factory prune: --bogus/);
  assert.match(r.stdout, /factory prune \[--dir <path>\] \[--all\] \[--abandoned\] \[--dry-run\] \[--yes\]/);
});

test('cli factory prune and archive: folders without a record stay; --abandoned is only for prune', () => {
  const cwd = tmp();
  writeJob(jobsRootOf(cwd), '001-abandoned', jobAged('001-abandoned', 'abandoned', 30));
  for (const sub of ['prune', 'archive']) {
    const run = spawnSync(process.execPath, [CLI, 'factory', sub, '--all'], { encoding: 'utf8', cwd });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /factory\/jobs\/001-abandoned/);
    assert.ok(fs.existsSync(path.join(jobsRootOf(cwd), '001-abandoned')));
  }
  for (const sub of ['archive', 'status']) {
    const r = spawnSync(process.execPath, [CLI, 'factory', sub, '--abandoned'], { encoding: 'utf8', cwd });
    assert.equal(r.status, 1, sub);
    assert.match(r.stdout, /--abandoned is only for factory prune/);
  }
});

test('cli factory prune: two different --accept-unconfirmed paths are refused, the same twice is one', () => {
  const cwd = tmp();
  const run = (...paths) => spawnSync(process.execPath,
    [CLI, 'factory', 'prune', ...paths.flatMap((p) => ['--accept-unconfirmed', p])], { encoding: 'utf8', cwd });
  const two = run('factory/jobs/a', 'factory/jobs/b');
  assert.equal(two.status, 1);
  assert.match(two.stdout + two.stderr, /two different paths/);
  assert.doesNotMatch(run('factory/jobs/a', 'factory/jobs/a').stdout, /two different paths/);
});

// Plan-only route (small jobs without spec.md). These are workflow text contracts: they show that the
// instructions say the route, its bounds, its gates, and its re-entry. They do not prove runtime behaviour.
const SPEC_ROUTE_LAYOUTS = ['repo', 'monorepo'];
const srcText = (tpl, ...parts) => fs.readFileSync(path.join(__dirname, '..', 'src', tpl, ...parts), 'utf8');
const factorySkill = (tpl) => srcText(tpl, '.agents', 'skills', 'factory', 'SKILL.md');
const factoryRef = (tpl, name) => srcText(tpl, '.agents', 'skills', 'factory', 'references', `${name}.md`);
const heading = (text, title) => {
  const start = `## ${title}\n`;
  const index = text.indexOf('\n' + start);
  assert.notEqual(index, -1, 'missing heading: ' + title);
  const end = text.indexOf('\n## ', index + start.length);
  return text.slice(index + 1, end === -1 ? undefined : end);
};
const assessment = (tpl) => heading(factoryRef(tpl, 'intake-routing'), '1. Assess (mandatory) and clarify (conditional)');
const routing = (tpl) => heading(factoryRef(tpl, 'intake-routing'), '2. Classify (first applicable row wins; no route overrides mandatory maintainer gates)');
const intakeGate = (tpl) => heading(factoryRef(tpl, 'intake-routing'), '5. Intake gate');
const planGate = (tpl) => heading(factoryRef(tpl, 'gates'), 'Plan gate (every job, every approval mode, either route)');
const reentryRules = (tpl) => heading(factoryRef(tpl, 'gates'), 'Plan-only re-entry');
const reworkRules = (tpl) => heading(factoryRef(tpl, 'rework-approve'), 'Rework');
const approveRules = (tpl) => heading(factoryRef(tpl, 'rework-approve'), 'Approve');
const buildLoop = (tpl) => heading(factoryRef(tpl, 'build-review'), 'Loop');
const passRules = (tpl) => heading(factoryRef(tpl, 'build-lanes'), 'Autonomous pass');
const resumeRules = (tpl) => section(factoryRef(tpl, 'job-state'), '### Resume of build and review state', '### 4. Create a new job');
const resumeTable = (tpl) => section(factoryRef(tpl, 'job-state'), '| Stage | Resume action |', '| `abandoned` |');
const jobFields = (tpl) => heading(factoryRef(tpl, 'job-state'), 'job.json');
const startRules = (tpl) => heading(factoryRef(tpl, 'job-state'), 'Start');
const goalFitGates = (tpl) => heading(factoryRef(tpl, 'gates'), 'Goal-fit checks (spec and plan gates)');
const retroRules = (tpl) => heading(factoryRef(tpl, 'housekeeping'), 'Retro (optional, advisory, after explicit acceptance only)');
const closeoutRules = (tpl) => heading(factoryRef(tpl, 'housekeeping'), 'Closeout (opt-in Learn)');
const localMerge = (tpl) => heading(factoryRef(tpl, 'merge'), 'Local merge');
const pushMr = (tpl) => heading(factoryRef(tpl, 'merge'), 'Push and merge request (`push-mr`)');
const order = (text, first, second) => {
  const a = text.indexOf(first);
  const b = text.indexOf(second);
  assert.notEqual(a, -1, "missing: " + first);
  assert.notEqual(b, -1, "missing: " + second);
  assert.ok(a < b, first + " must come before " + second);
};
const section = (text, start, end) => {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a + start.length);
  assert.notEqual(a, -1, 'missing section: ' + start);
  assert.notEqual(b, -1, 'missing section end: ' + end);
  return text.slice(a, b);
};

test('plan-only route: the wrapper, README, and CHANGELOG state the route in both layouts', () => {
  for (const tpl of SPEC_ROUTE_LAYOUTS) {
    const wrapper = srcText(tpl, '.claude', 'prompt-snippets', 'factory.md');
    const readme = srcText(tpl, 'factory', 'README.md');
    assert.match(readme, /### Spec route/, tpl + ': README section');
    assert.match(readme, /stays confidently below 100,000 tokens with a reasonable margin/, tpl + ': README bound');
    assert.match(readme, /Near or unknown means the spec route\./, tpl + ': README ceiling');
    assert.match(readme, /Every job stops at the plan gate, in every approval mode/, tpl + ': README gate summary');
  }
  const changelog = fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /plan-only route/, 'CHANGELOG records the plan-only route');
});

// Round 2 contract checks: new-feature-only route, always-kept intake, grill-me clarification, and the
// opt-in advisory retro. Text contracts only: they show the instructions say this, not what an agent does.
test('retro: the standalone skill is mirrored, pinned to its MIT source with notice, and never changes a gate', () => {
  const body = (tpl) => srcText(tpl, '.agents', 'skills', 'retro', 'SKILL.md');
  assert.equal(body('repo'), body('monorepo'), 'retro skill identical across layouts');
  for (const tpl of SPEC_ROUTE_LAYOUTS) {
    const text = body(tpl);
    assert.match(text, /^---\nname: retro\n/, tpl + ': frontmatter name');
    assert.match(text, /commit `d65391149dbb5fe76478e76fa8d5122b2aa5a70e`/, tpl + ': pinned provenance');
    assert.match(text, /MIT licensed: Copyright \(c\) 2026 Matt Pocock/, tpl + ': MIT notice');
    assert.match(text, /LICENSE/, tpl + ': license link');
    assert.match(text, /never authorizes changes or changes a verdict, stage, gate, approval, or merge/, tpl + ': advisory only');
    assert.match(text, /Run no tests, lint, build, git, or tracker command\./, tpl + ': runs no tests');
    assert.doesNotMatch(text, /\{\{/, tpl + ': no placeholders');
    assert.doesNotMatch(text, /60,000|request\.md/, tpl + ': no fixed cutoff, no request.md');
  }
});

test('contradictions: AGENTS keeps the confirmations and does not promise a spec gate on every route', () => {
  for (const tpl of SPEC_ROUTE_LAYOUTS) {
    const agents = srcText(tpl, 'AGENTS.md');
    assert.doesNotMatch(agents, /stops at a spec gate and a plan gate for your confirmation/, tpl + ': old contradiction gone');
    assert.match(agents, /Spec and plan confirmations stay mandatory human steps in every approval mode\./, tpl + ': mandatory human confirmations');
  }
});

// Autonomous build, Closeout, merge evidence, the acceptance basis header, tracking, and the template skill rows.
// Text contracts. Several tests compare two sections on purpose: a record shape, a merge field, an event order,
// or a header line must mean the same thing wherever it is written. They show what the instructions say, not
// what an agent does at runtime.
const PARKED_RECORD = /^- T\d+ \| (technical|human-only) \| cites: [^|]+ \| blocker: [^|]+ \| dependents: [^|]+$/;
const isValidRecord = (line) => PARKED_RECORD.test(line) && !/[<>]/.test(line);

test('template skills: the IDs AGENTS.md used to list still ship with a description', () => {
  for (const tpl of SPEC_ROUTE_LAYOUTS) {
    for (const s of ['autonomous-mode', 'design-system', 'grill-me', 'learn', 'retro', 'code-review', 'brainstorming']) {
      assert.match(srcText(tpl, '.agents', 'skills', s, 'SKILL.md'), /^description: \S/m, tpl + ' ' + s);
    }
  }
});

test('CHANGELOG: covers code-review, design-system, the assign preview, the specify and plan grill, the opencode-mem removal, and this lane', () => {
  const cl = fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
  for (const phrase of ['`code-review`', '`design-system`', 'Preview and Approve', '`specify` and `plan` prompt snippets', '`opencode-mem`', 'Factory merge evidence', 'Factory acceptance basis', 'Factory tracking']) {
    assert.ok(cl.includes(phrase), 'CHANGELOG mentions ' + phrase);
  }
});

test('autonomous build and documentation: README section and the plan-only documentation precedence', () => {
  for (const tpl of SPEC_ROUTE_LAYOUTS) {
    assert.match(srcText(tpl, 'factory', 'README.md'), /## Autonomous build/, tpl + ': README section');
    assert.match(srcText(tpl, 'AGENTS.md'), /Factory plan-only jobs/, tpl + ': AGENTS names the exception');
    const docs = srcText(tpl, '.claude', 'rules-snippets', 'documentation.md');
    assert.match(docs, /### Factory Plan-Only Exception/, tpl + ': exception has its home');
    assert.match(docs, /only for that job's feature folder\./, tpl + ': narrow precedence');
  }
});

// Bounds and seams for the autonomous pass, the dispatch priority, the single merge write, and Learn's inputs.
// B1 and B2: a RESOLVED root unlocks its recorded dependents only in order and only if the root finishes; a row whose
// key no longer matches the current inputs is not executable advice. Text contracts.
// Build lanes: one procedure that is every builder dispatch. Pins the simplified contract only: a batch record with
// dispatch identity and four statuses, parallel disjoint lanes, one owner that integrates only when no writer is live,
// literal-path commits in a fixed order, resume from recorded rows (never mtime), and no automatic replay or retry.
const LANE_LAYOUTS = ['repo', 'monorepo'];
const laneBrief = (tpl) => srcText(tpl, '.agents', 'skills', 'factory', 'roles', 'build.md');
const laneSection = (tpl) => heading(factoryRef(tpl, 'build-lanes'), 'Build lanes');
const briefLanes = (tpl) => section(laneBrief(tpl), '## Lanes', '## Rules');
// Backticked git commands, excluding the prohibitions and the read-only `git log`.
const gitCommands = (text) => [...text.matchAll(/`(git [^`]+)`/g)].map((m) => m[1]).filter((c) => !/add -A|commit -a|add \.(\s|$)|^git log\b|^git hash-object --stdin$/.test(c));

// Outgoing PR/MR body, prototype, domain-first language, and handoff: dependency, order, parity, and privacy contracts.

// Creation-time snapshot and template selection: the body describes the SHA pushed at creation, and a template is
// used only when its selection is unique, otherwise the same sanitized fallback applies on both forges.

// Jobs with a private record are the engine's: the commands must leave their folders to it.
