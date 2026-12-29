'use strict';

require('./helpers/tmp-clean.js');
// Bootstrap friction: the CLI installs a verified standalone engine under the user's home directory.
// Bootstrap uses that install by its reported absolute path and digest, with no PATH edits, no
// project trust and no npm source fetch while it is verified. Offline only: nothing is downloaded or run
// from a tracker, and the engine is never executed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const engine = require('../bin/engine.js');

const ROOT = path.join(__dirname, '..');
const TREES = ['repo', 'monorepo'];
const SHA = 'a'.repeat(64);

test('macOS system aliases normalize without resolving other home components', t => {
  const real = t.mock.method(fs, 'realpathSync', p => {
    assert.equal(p, '/var');
    return '/private/var';
  });
  assert.equal(engine.systemPath('/var/folders/symlink/home', 'darwin'), '/private/var/folders/symlink/home');
  assert.equal(engine.systemPath('/Users/symlink/home', 'darwin'), '/Users/symlink/home');
  assert.equal(engine.systemPath('/var/folders/home', 'linux'), path.resolve('/var/folders/home'));
  assert.equal(real.mock.callCount(), 1);
});

test('the engine puts its private copy under the real temporary directory', t => {
  const root = tmpDir(t, 'nitm-copy-');
  const base = path.join(root, 'temp');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(base);
  if (!require('./helpers/symlink.js')(t, base, alias, 'dir')) return;
  const file = path.join(root, 'artifact');
  fs.writeFileSync(file, 'verified fixture');
  const sha256 = require('node:crypto').createHash('sha256').update('verified fixture').digest('hex');
  t.mock.method(os, 'tmpdir', () => alias);
  const copy = engine.materialize({ status: 'verified', file, sha256 });
  t.after(copy.cleanup);
  assert.equal(path.dirname(path.dirname(copy.file)), fs.realpathSync(base));
});

const snippet = (tree, name = 'bootstrap') => fs.readFileSync(path.join(ROOT, 'src', tree, '.claude', 'prompt-snippets', `${name}.md`), 'utf8');
const ENGINE_FILES = ['engine', 'manual', 'fallback', 'roadmap', 'tracker', 'runner'].map((n) => `bootstrap-${n}`);

function v7Section(text) {
  const start = text.indexOf('## v7 engine and roadmap\n');
  const end = text.indexOf('\n## Completion Contract\n');
  assert.ok(start >= 0 && end > start, 'v7 section boundaries');
  return text.slice(start, end);
}

function engineSection(text, heading) {
  const start = text.indexOf(`## ${heading}`);
  assert.ok(start >= 0, `${heading} heading`);
  const next = text.indexOf('\n## ', start + 1);
  return text.slice(start, next === -1 ? undefined : next);
}

const manualSection = (tree) => engineSection(snippet(tree, 'bootstrap-manual'), 'Manual-copy path');
const installed = (tree) => engineSection(snippet(tree, 'bootstrap-engine'), 'npm path: installed engine');
const gate = (tree) => engineSection(snippet(tree, 'bootstrap-engine'), 'Engine (before any change)');
const standalone = (tree) => engineSection(snippet(tree, 'bootstrap-engine'), 'Standalone binary (installed or manual)');

const tmpDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const verified = (target) => ({ status: 'verified', target, sha256: SHA, manifestSha256: 'b'.repeat(64) });

test('installed engine paths in the snippet match the CLI installation plan (isolated home)', (t) => {
  const home = tmpDir(t, 'nitm-friction-home-');
  const project = tmpDir(t, 'nitm-friction-project-');

  const pro = engine.installedPlan(verified('linux-amd64'), '7.0.0', project, 'project', home);
  assert.equal(pro.file, path.join(home, '.nitm', 'engines', '7.0.0', 'linux-amd64', SHA, 'nitm'));
  assert.equal(engine.inspectInstalled(pro, home), 'create', 'absent install is reported as create, not reused');

  const glob = engine.installedPlan(verified('linux-amd64'), '7.0.0', project, 'global', home);
  assert.equal(glob.file, path.join(home, '.config', 'opencode', 'nitm', 'engines', '7.0.0', 'linux-amd64', SHA, 'nitm'));

  const win = engine.installedPlan(verified('windows-amd64'), '7.0.0', project, 'project', home);
  assert.equal(path.basename(win.file), 'nitm.exe');
  assert.equal(win.file, path.join(home, '.nitm', 'engines', '7.0.0', 'windows-amd64', SHA, 'nitm.exe'));
});

test('an install inside the project is refused, so a project copy can never be the engine', (t) => {
  const home = tmpDir(t, 'nitm-friction-home-');
  assert.throws(() => engine.installedPlan(verified('linux-amd64'), '7.0.0', home, 'project', home),
    /outside the project/);
});

test('both layouts: the engine is verified before any change and before every call', () => {
  for (const tree of TREES) {
    assert.match(snippet(tree), /^\| Any engine command \| `bootstrap-engine\.md` \|/m, tree);
    const text = gate(tree);
    assert.match(text, /^## Engine \(before any change\)$/m, tree);
    assert.match(text, /On every path, verify the engine before any change and before every call\./, tree);
    assert.match(text, /Never treat a project-supplied path, digest or config as trusted; this needs no project trust/, tree);
    // The integrity stops bind every path; the binary rules bind only installed or manual binaries.
    assert.doesNotMatch(text, /symlink|engine run/, tree);
    const binary = standalone(tree);
    assert.match(binary, /`\$NITM` is an absolute path outside the project, a regular file, not a symlink, whose SHA-256 still equals the verified digest\./, tree);
    assert.match(binary, /Run `"\$NITM" <command> --root \.` directly, with no `engine run` wrapper and no npm source fetch\./, tree);
    assert.match(binary, /Never edit PATH, never copy the engine into the project/, tree);
    assert.match(text, /A changed file or digest mismatch is STOP for engine steps\./, tree);
  }
});

test('both layouts: the installed-engine rules name the report and both install roots', () => {
  for (const tree of TREES) {
    const text = installed(tree);
    assert.match(text, /print an `Engine installation:` line with its absolute file, its sha256 and `reuse` or `create`/, tree);
    assert.match(text, /trusted source of the path and digest \(`\$NITM`, `\$NITM_SHA256`\), and only when it shows a verified installation/, tree);
    assert.match(text, /`\$HOME\/\.nitm\/engines\/` \(project mode\)/, tree);
    assert.match(text, /`\$HOME\/\.config\/opencode\/nitm\/engines\/` \(global mode\)/, tree);
    assert.match(text, /take the full path from the report, never construct one/, tree);
  }
});

test('both layouts: the source fallback is a separate file for a missing verified install', () => {
  for (const tree of TREES) {
    assert.match(snippet(tree), /^\| npm path, engine needed but no verified installed one \| `bootstrap-fallback\.md` \|/m, tree);
    const text = snippet(tree, 'bootstrap-fallback');
    assert.match(text, /node "\$SOURCE_ROOT\/bin\/cli\.js" engine verify/, tree);
    assert.match(text, /This replaces the standalone-binary rules; the every-path engine rules still apply\./, tree);
    assert.match(text, /node "\$SOURCE_ROOT\/bin\/cli\.js" engine run -- <command> --root \.`; each run verifies the bundled binary again, and a failure is STOP/, tree);
    assert.match(text, /The package source gate still applies to every CLI operation \(install, patch and upgrade\)\./, tree);
  }
});

test('both layouts: roadmap and tracker commands use the installed engine', () => {
  for (const tree of TREES) {
    const roadmap = snippet(tree, 'bootstrap-roadmap');
    assert.match(roadmap, /Run `"\$NITM" roadmap validate --root \.`/, tree);
    assert.match(roadmap, /`"\$NITM" roadmap bootstrap --root \. --write`/, tree);
    const tracker = snippet(tree, 'bootstrap-tracker');
    assert.match(tracker, /`"\$NITM" tracker preview --root \.`/, tree);
    assert.match(tracker, /`"\$NITM" tracker sync --local --root \. --state <private directory outside the repository>`/, tree);
    assert.doesNotMatch(roadmap + tracker, /cli\.js|\bnpx\b/, tree);
  }
});

test('manual-copy path never assumes an installed engine and keeps the operator-supplied $NITM', () => {
  for (const tree of TREES) {
    const manual = manualSection(tree);
    assert.doesNotMatch(manual, /\.nitm\/engines|\.config\/opencode\/nitm|NITM_SHA256|Engine installation/, tree);
    assert.match(manual, /The operator supplies `\$NITM` and the independently reviewed digest/, tree);
  }
});

test('shared safeguards still hold on both paths in both layouts', () => {
  for (const tree of TREES) {
    const text = snippet(tree);
    for (const phrase of [
      'Never download, build or substitute a binary, and never run a project-local `nitm`.',
      'Never edit `docs/roadmap.md` by hand.',
    ]) assert.ok(text.includes(phrase), `${tree}: ${phrase}`);
  }
  assert.equal(v7Section(snippet('repo')), v7Section(snippet('monorepo')));
  for (const name of ENGINE_FILES) assert.equal(snippet('repo', name), snippet('monorepo', name), name);
});
