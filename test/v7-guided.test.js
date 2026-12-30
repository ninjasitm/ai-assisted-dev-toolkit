'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// The guided installer: questions in a terminal, --apply, and what every run ends with.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const toolStub = require('./helpers/tool-stub.js');
const guided = require('../bin/guided.js');
const cli = require('../bin/cli.js');
const { fixture, inTerminal, inPty, PTY, CLI, VERSION, SPEC } = require('./helpers/guided-fixture.js');

test('the question helper: one line per question, default no, closed input is no', (t) => {
  const saved = { ...guided.io };
  t.after(() => Object.assign(guided.io, saved));
  const chunks = ['y\nn\n', 'ye', 's\n'];
  let out = '';
  Object.assign(guided.io, { read: () => chunks.shift() || '', write: (text) => { out += text; } });
  assert.equal(guided.yes('One?'), true);
  assert.equal(guided.yes('Two?'), false);
  assert.equal(guided.yes('Three?'), true);
  assert.equal(guided.yes('Four?'), false);
  assert.match(out, /One\? \[y\/N\] /);
});

test('guided only in a terminal with no --dry-run, --expect or --apply', (t) => {
  const saved = { ...guided.io };
  t.after(() => Object.assign(guided.io, saved));
  guided.io.isatty = () => true;
  assert.equal(guided.guided({}), true);
  for (const flags of [{ dryRun: true }, { expect: 'x' }, { apply: true }]) assert.equal(guided.guided(flags), false);
  guided.io.isatty = (fd) => fd === 0;
  assert.equal(guided.guided({}), false);
});

test('--apply and -y are install, patch and upgrade flags, never with --dry-run', (t) => {
  assert.equal(cli.parseFlags(['patch', '--apply']).apply, true);
  assert.equal(cli.parseFlags(['patch', '-y']).apply, true);
  const f = fixture(t);
  for (const command of ['install', 'patch', 'upgrade']) {
    const r = f.cli([command, '--apply', '--dry-run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /--apply cannot be combined with --dry-run\. Nothing was written\./);
  }
  const other = f.cli(['doctor', '--apply']);
  assert.equal(other.status, 1, other.out);
  assert.match(other.out, /--apply is only for install, patch and upgrade/);
  assert.deepEqual(fs.readdirSync(f.project), []);
});

test('--apply --setup-plugin is consent to that change; without either it is still refused', (t) => {
  for (const command of ['install', 'patch']) {
    const f = fixture(t);
    const refused = f.cli([command, '--setup-plugin', 'project']);
    assert.equal(refused.status, 1, refused.out);
    assert.match(refused.out, /run the same command with --dry-run/);
    assert.deepEqual(fs.readdirSync(f.project), []);
    const applied = inTerminal(f, [command, '-y', '--setup-plugin', 'project'], '');
    assert.equal(applied.status, 0, applied.out);
    assert.ok(!applied.out.includes('[y/N]'), applied.out);
    assert.ok(f.read('.opencode/opencode.jsonc').includes(SPEC));
  }
});

test('--apply with --expect still needs the matching token', (t) => {
  const f = fixture(t);
  const bad = f.cli(['patch', '--apply', '--expect', '0'.repeat(64)]);
  assert.equal(bad.status, 1, bad.out);
  assert.match(bad.out, /Review token does not match/);
  assert.deepEqual(fs.readdirSync(f.project), []);
});

test('upgrade passes --apply to releases that know it', () => {
  assert.ok(cli.upgradeArgs({ apply: true }, '7.0.0').includes('--apply'));
  assert.ok(!cli.upgradeArgs({ apply: true }, '7.0.0-rc.1').includes('--apply'));
  assert.ok(!cli.upgradeArgs({}, '7.0.0').includes('--apply'));
});

const APPLY = 'Apply these changes? [y/N]';
const PROMPT = 'Read and follow .nitm/BOOTSTRAP.md to finish setting up the NITM toolkit in this project.';
const count = (text, part) => text.split(part).length - 1;
// The optional steps a yes leads to, declined.
const NO_MORE = [['[Y/n]', 'n\n'], ['you accept? [y/N]', 'n\n']];

// The prompt is the last thing printed, on plain unindented lines.
function promptLines(out) {
  const lines = out.replace(/\n+$/, '').split('\n');
  const start = lines.lastIndexOf(PROMPT);
  assert.ok(start >= 0, out);
  const prompt = lines.slice(start);
  for (const line of prompt) assert.ok(line && !/^\s|[\x1b]/.test(line), out);
  return prompt.join('\n');
}

const real = (name, fn) => test(name, { skip: !PTY && 'needs a pseudo-terminal' }, fn);

function assertInstalledStop(out, version) {
  if (version) assert.ok(out.includes(`This project already has toolkit ${version}. Nothing was changed.`), out);
  else assert.match(out, /This project already has (?:the )?toolkit\. Nothing was changed\./);
  assert.match(out, /\b(?:keep|preserve)\w* [^\n]*(?:changes|edits)\b/i);
  assert.match(out.trim(), /\bpatch`?\.?$/);
  assert.doesNotMatch(out, /AGENTS\.md|CLAUDE\.md|--force|Review token|\[y\/N\]/);
}

for (const [evidence, version, record, content] of [
  ['version marker', '5.2.0', '.toolkit-version', '5.2.0\n'],
  ['project config', null, '.nitm/toolkit.json', '{"exclude":[],"only":[]}\n'],
  ['manifest', null, '.nitm/manifest.json', '{"files":{}}\n'],
  ['earlier templates'],
  ['no toolkit evidence'],
]) {
  for (const args of [[], ['--dry-run']]) {
    test(`install stops with ${evidence}${args.length ? ' in a dry run' : ''}`, (t) => {
      const f = fixture(t);
      if (record) {
        const file = path.join(f.project, record);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }
      if (evidence === 'earlier templates') {
        f.sixProject({ 'CLAUDE.md': '# Earlier toolkit instructions\n' });
        fs.unlinkSync(path.join(f.project, '.toolkit-version'));
      }
      fs.writeFileSync(path.join(f.project, 'AGENTS.md'), 'My project notes\n');
      const before = f.snapshot();
      const r = f.cli(['install', ...args]);
      assert.equal(r.status, 1, r.out);
      assert.deepEqual(f.snapshot(), before);
      if (evidence !== 'no toolkit evidence') assertInstalledStop(r.out, version);
      else {
        const lines = r.out.trim().split(/\r?\n/);
        assert.match(r.out, /^\s+- AGENTS\.md\b/m);
        assert.doesNotMatch(r.out, /This project already has/);
        assert.match(lines.slice(0, -1).join('\n'), /\bpatch`?\.?$/m);
        assert.match(lines.at(-1), /--force/);
        assert.match(lines.at(-1), /overwrit\w* (?:your|existing|local) (?:existing )?(?:files|versions|changes|edits)/i);
      }
    });
  }
}

real('terminal: preview, one question, no writes nothing anywhere', (t) => {
  for (const command of ['install', 'patch']) {
    for (const answer of ['n\n', '\n', '\x04', 'yess\n']) {
      const f = fixture(t);
      const before = f.snapshot();
      const r = inPty(f, [command], [[APPLY, answer]]);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /Would write|\[add\]|would add/i);
      assert.match(r.out, /Nothing was changed\./);
      assert.ok(!r.out.includes('Review token') && !r.out.includes(PROMPT) && !r.out.includes('Left for you'), r.out);
      assert.equal(count(r.out, APPLY), 1);
      assert.deepEqual(f.snapshot(f.project), []);
      assert.deepEqual(f.snapshot(f.home), before.filter((line) => line.startsWith('home/') && line !== 'home/').map((line) => line.slice(5)));
    }
  }
});

real('terminal: Ctrl+C at the question writes nothing', (t) => {
  for (const command of ['install', 'patch']) {
    const f = fixture(t);
    const r = inPty(f, [command], [[APPLY, '\x03']]);
    assert.equal(r.status, 130, r.out);
    assert.deepEqual(f.snapshot(f.project), []);
    assert.deepEqual(f.snapshot(f.home), []);
  }
});

real('terminal: yes applies the previewed plan and ends with the prompt', (t) => {
  for (const command of ['install', 'patch']) {
    const f = fixture(t);
    const r = inPty(f, [command], [[APPLY, 'y\n'], ...NO_MORE]);
    assert.equal(r.status, 0, r.out);
    assert.equal(count(r.out, APPLY), 1);
    assert.ok(fs.existsSync(path.join(f.project, '.toolkit-version')), r.out);
    assert.match(r.out, /Left for you:/);
    assert.ok(promptLines(r.out).includes(`This is a fresh install of toolkit ${VERSION}.`), r.out);
    assert.ok(r.out.indexOf('Left for you:') > r.out.indexOf(APPLY));
  }
});

real('terminal: a file changed while waiting refuses and writes nothing', (t) => {
  for (const command of ['install', 'patch']) {
    const f = fixture(t);
    const r = inPty(f, [command], [[APPLY, 'y\n', [path.join(f.project, 'AGENTS.md'), 'mine\n']]]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /Files changed while waiting for your answer\. Nothing was written; run it again\./);
    assert.deepEqual(fs.readdirSync(f.project), ['AGENTS.md']);
    assert.ok(!r.out.includes(PROMPT), r.out);
  }
});

real('terminal: a rerun says there is nothing to change, asks no apply question, and still ends with the prompt', (t) => {
  for (const [first, again] of [['install', 'install'], ['install', 'patch'], ['patch', 'patch']]) {
    const f = fixture(t);
    assert.equal(inPty(f, [first], [[APPLY, 'y\n'], ...NO_MORE]).status, 0);
    const before = f.snapshot(f.project);
    const r = inPty(f, [again], NO_MORE);
    assert.equal(r.status, 0, r.out);
    assert.ok(!r.out.includes(APPLY), r.out);
    assert.match(r.out, new RegExp(`Nothing to change: already at ${VERSION.replace(/\./g, '\\.')}\\.`));
    assert.ok(promptLines(r.out).includes(`This project is at toolkit ${VERSION}.`), r.out);
    assert.deepEqual(f.snapshot(f.project), before);
  }
});

real('terminal: install over files you changed still refuses and points to patch', (t) => {
  const f = fixture(t);
  assert.equal(f.cli(['install']).status, 0);
  fs.appendFileSync(path.join(f.project, 'AGENTS.md'), '\nmine\n');
  const before = f.snapshot(f.project);
  const r = inPty(f, ['install'], []);
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(f.snapshot(f.project), before);
  assertInstalledStop(r.out, VERSION);
  assert.ok(!r.out.includes(PROMPT), r.out);
});

test('without a terminal: applies without questions and ends with the prompt and the optional commands', (t) => {
  for (const command of ['install', 'patch']) {
    const f = fixture(t);
    const r = f.cli([command]);
    assert.equal(r.status, 0, r.out);
    assert.ok(!r.out.includes('[y/N]'), r.out);
    assert.match(r.out, /Left for you:/);
    assert.match(r.out, /patch --setup-plugin project/);
    assert.match(r.out, /hooks on/);
    assert.ok(promptLines(r.out).includes(`This is a fresh install of toolkit ${VERSION}.`), r.out);
    assert.deepEqual(f.calls(), []);
  }
});

test('the prompt names what the run settled, in fixed words only', (t) => {
  const f = fixture(t);
  const r = inTerminal(f, ['patch', '-y', '--setup-plugin', 'project'], '');
  assert.equal(r.status, 0, r.out);
  assert.match(promptLines(r.out), /Already settled by the installer, so don't ask about it again: setup plugin registered, hooks on\./);
});

test('no prompt after a refused or failed run, a dry run, or a run with nothing to do', (t) => {
  const f = fixture(t);
  for (const args of [['patch', '--dry-run'], ['patch', '--expect', '0'.repeat(64)], ['patch', '--setup-plugin', 'project']]) {
    const r = f.cli(args);
    assert.ok(!r.out.includes(PROMPT), r.out);
  }
});

test('--apply in a terminal asks nothing and shows no preview', (t) => {
  const f = fixture(t);
  const r = inTerminal(f, ['patch', '--apply'], '');
  assert.equal(r.status, 0, r.out);
  assert.ok(!r.out.includes('[y/N]') && !r.out.includes('Would write'), r.out);
  assert.ok(promptLines(r.out));
});

test('a 6.x project: preview, one question, the upgrade, then the prompt naming both versions', (t) => {
  const f = fixture(t);
  f.sixProject({ 'AGENTS.md': '# Old toolkit instructions\n', '.claude/commands/old-thing.md': 'old command\n' });
  const before = f.snapshot(f.project);
  const no = inTerminal(f, ['patch'], 'n\n');
  assert.equal(no.status, 0, no.out);
  assert.match(no.out, /Nothing was changed\./);
  assert.ok(!no.out.includes('Review token'), no.out);
  assert.deepEqual(f.snapshot(f.project), before);
  const yes = inTerminal(f, ['patch'], 'y\n');
  assert.equal(yes.status, 0, yes.out);
  assert.equal(count(yes.out, APPLY), 1, yes.out);
  assert.ok(promptLines(yes.out).includes(`This project was upgraded from toolkit 6.0.0 to ${VERSION}.`), yes.out);
});

const ENGINE = path.join(__dirname, 'helpers', 'stub-engine.js');
const stubbed = (f, args, answers) => inTerminal(f, args, answers, { NODE_OPTIONS: `--require=${JSON.stringify(ENGINE)}` });
const GLOBAL = ['--mode', 'global', '--only', 'opencode'];

test('global mode: a no writes nothing anywhere, the engine included; a yes applies; a rerun asks nothing', (t) => {
  for (const command of ['install', 'patch']) {
    const f = fixture(t);
    const before = f.snapshot();
    const no = stubbed(f, [command, ...GLOBAL], 'n\n');
    assert.equal(no.status, 0, no.out);
    assert.match(no.out, /This change affects every OpenCode project[\s\S]*Apply these changes\? \[y\/N\][\s\S]*Nothing was changed\./);
    assert.ok(!no.out.includes('Review token:') && !no.out.includes(PROMPT), no.out);
    assert.deepEqual(f.snapshot().filter((line) => line !== 'tty.js' && !line.startsWith('tty.js ')), before);
    const yes = stubbed(f, [command, ...GLOBAL], 'y\n');
    assert.equal(yes.status, 0, yes.out);
    assert.equal(count(yes.out, APPLY), 1, yes.out);
    assert.ok(fs.existsSync(path.join(f.home, '.nitm', 'engines', 'stub')), yes.out);
    assert.ok(promptLines(yes.out), yes.out);
    const applied = f.snapshot();
    const again = stubbed(f, [command === 'install' ? 'patch' : command, ...GLOBAL, ...(command === 'install' ? ['--global-update'] : [])], '');
    assert.equal(again.status, 0, again.out);
    assert.ok(!again.out.includes(APPLY), again.out);
    assert.match(again.out, /Nothing to change: already at/);
    assert.ok(promptLines(again.out), again.out);
    assert.deepEqual(f.snapshot(), applied);
  }
});

test('global mode: --apply needs no token; without it and without a terminal the token is still required', (t) => {
  const f = fixture(t);
  const refused = f.cli(['install', ...GLOBAL]);
  assert.equal(refused.status, 1, refused.out);
  assert.match(refused.out, /Review token mismatch; preview again\. Nothing was written\./);
  const applied = f.cli(['install', ...GLOBAL, '--apply']);
  assert.equal(applied.status, 0, applied.out);
  assert.ok(promptLines(applied.out), applied.out);
});

real('global mode: a file changed while waiting refuses and writes nothing', (t) => {
  const f = fixture(t);
  const r = inPty(f, ['install', ...GLOBAL], [[APPLY, 'y\n', [path.join(f.project, 'AGENTS.md'), 'mine\n']]],
    { NODE_OPTIONS: `--require=${JSON.stringify(ENGINE)}` });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /Files changed while waiting for your answer\. Nothing was written; run it again\./);
  assert.deepEqual(fs.readdirSync(f.project), ['AGENTS.md']);
  assert.ok(!fs.existsSync(path.join(f.home, '.nitm', 'engines')), r.out);
});

// An npx that runs this package, as the pinned release would.
function npxStub(f) {
  toolStub(f.bin, 'npx', `const { spawnSync } = require('child_process');
const r = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(4)], { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);`);
}

real('upgrade: the pinned run asks once and its prompt is the last output', (t) => {
  const f = fixture(t);
  npxStub(f);
  const no = inPty(f, ['upgrade', VERSION], [[APPLY, 'n\n']]);
  assert.equal(no.status, 0, no.out);
  assert.match(no.out, /Nothing was changed\.\n$/);
  assert.deepEqual(fs.readdirSync(f.project), []);
  const yes = inPty(f, ['upgrade', VERSION], [[APPLY, 'y\n'], ...NO_MORE]);
  assert.equal(yes.status, 0, yes.out);
  assert.equal(count(yes.out, APPLY), 1, yes.out);
  assert.ok(promptLines(yes.out).split('\n').length <= 4, yes.out);
  assert.ok(!yes.out.includes('Upgrade scaffold applied'), yes.out);
});

test('upgrade: an older release keeps the closing line from the installed one; a dry run keeps its own', (t) => {
  const f = fixture(t);
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(String(line));
  t.after(() => { console.log = log; });
  const run = (version, flags = {}) => {
    lines.length = 0;
    cli.cmdUpgrade(f.project, { _: ['upgrade', version], ...flags }, { npmView: () => version, spawn: () => ({ status: 0 }) });
    return lines.join('\n');
  };
  assert.match(run('7.0.0-rc.1'), /Upgrade scaffold applied/);
  assert.doesNotMatch(run('7.0.0'), /Upgrade scaffold applied/);
  assert.match(run('7.0.0', { dryRun: true }), /Dry run complete; nothing was written\./);
});

// The whole review is rebuilt after the yes, not only the files already planned.
real('a retirement added while waiting refuses and writes nothing, in project and global mode', (t) => {
  for (const args of [['install'], ['patch'], ['install', ...GLOBAL], ['patch', ...GLOBAL]]) {
    const f = fixture(t);
    fs.mkdirSync(path.join(f.project, '.nitm'));
    const r = inPty(f, args, [[APPLY, 'y\n', [path.join(f.project, '.nitm', 'retired.json'), '{"retired":[{"path":"AGENTS.md","reason":"not wanted","date":"2026-01-01"}]}\n']]],
      { NODE_OPTIONS: `--require=${JSON.stringify(ENGINE)}` });
    assert.equal(r.status, 1, `${args}: ${r.out}`);
    assert.match(r.out, /Files changed while waiting for your answer\. Nothing was written; run it again\./, `${args}`);
    assert.deepEqual(fs.readdirSync(f.project), ['.nitm'], `${args}`);
    assert.deepEqual(fs.readdirSync(path.join(f.project, '.nitm')), ['retired.json'], `${args}`);
    assert.ok(!fs.existsSync(path.join(f.home, '.nitm', 'engines')), `${args}`);
  }
});

test('metadata that would be written is in the preview and behind the yes', (t) => {
  const f = fixture(t);
  assert.equal(stubbed(f, ['install'], 'y\nn\nn\n').status, 0);
  fs.rmSync(path.join(f.project, '.nitm', 'manifest.json'));
  const r = stubbed(f, ['install'], 'n\n');
  assert.equal(r.status, 0, r.out);
  assert.ok(r.out.includes(APPLY), r.out);
  assert.ok(!fs.existsSync(path.join(f.project, '.nitm', 'manifest.json')), r.out);
});
