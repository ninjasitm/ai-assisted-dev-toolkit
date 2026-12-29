'use strict';

require('./helpers/tmp-clean.js');
// Manual-copy bootstrap: the standalone nitm engine needs no Node, and manual copies never run npm CLI
// commands. Each npm-only command must be labelled "npm path". Static text checks only; nothing is run
// or downloaded.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TREES = ['repo', 'monorepo'];
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const snippet = (tree, name = 'bootstrap') => read(path.join('src', tree, '.claude', 'prompt-snippets', `${name}.md`));
// Every file that can hold an engine command, joined in the order a manual or npm run reads them.
const ENGINE_FILES = ['engine', 'manual', 'fallback', 'roadmap', 'tracker', 'runner'].map((n) => `bootstrap-${n}`);
const engineDoc = (tree) => ENGINE_FILES.map((n) => snippet(tree, n)).join('\n');
const manualDoc = (tree) => snippet(tree, 'bootstrap-manual');

function v7Section(text) {
  const start = text.indexOf('## v7 engine and roadmap\n');
  const end = text.indexOf('\n## Completion Contract\n');
  assert.ok(start >= 0 && end > start, 'v7 section boundaries');
  return text.slice(start, end);
}

function manualSection(text) {
  const start = text.indexOf('## Manual-copy path');
  assert.ok(start >= 0, 'manual-copy section heading');
  const next = text.indexOf('\n## ', start + 1);
  return text.slice(start, next === -1 ? undefined : next);
}

const codeSpans = (text) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

test('both trees decide the path from CLI evidence, not a directory, before any engine command', () => {
  for (const tree of TREES) {
    const section = v7Section(snippet(tree));
    assert.match(section, /Decide the install path from evidence, not directory presence; ask if unclear\./, tree);
    assert.match(section, /\*\*npm path:\*\* the operator ran the npm CLI [^\n]*its report or by `\.nitm\/manifest\.json` with a CLI-written `\.toolkit-version`\./, tree);
    assert.match(section, /\*\*Manual copy:\*\* templates copied by hand, even if a `\.nitm\/` folder exists\. It never runs the npm CLI, a `node_modules` copy, or a project-local `nitm`\./, tree);
    assert.doesNotMatch(section, /\(`\.nitm\/` exists\)/, `${tree}: a directory alone never selects the npm path`);
    assert.ok(section.indexOf('**Manual copy:**') < section.indexOf('**Roadmap pair and engine:**'), `${tree}: paths come first`);
    const core = snippet(tree);
    assert.match(core, /^\| Manual copy \| `bootstrap-manual\.md`, `bootstrap-engine\.md`, `bootstrap-roadmap\.md` \|/m, tree);
    assert.match(core, /^\| Install path unclear \| nothing \| ask; no engine or CLI command until answered \|$/m, tree);
  }
});

test('manual-copy path needs no Node and uses only the verified standalone binary', () => {
  for (const tree of TREES) {
    const manual = manualSection(manualDoc(tree));
    assert.match(manual, /Node is not needed: the standalone `nitm` engine runs without Node or Go\./, tree);
    assert.match(manual, /Use only the binary the operator placed and verified, referenced as `\$NITM` \(an absolute path outside the project\)\./, tree);
    assert.match(manual, /^## Manual-copy path: no Node, no automatic downloads$/m, tree);
    assert.doesNotMatch(manual, /requires node|needs node|node 18|node_modules/i, tree);
    // Only the standalone binary's commands may appear as code in the manual subsection.
    for (const span of codeSpans(manual)) {
      assert.doesNotMatch(span, /\bnpx\b|\bnode\b|cli\.js|engine run|engine verify|node_modules/, `${tree}: \`${span}\``);
    }
  }
});

test('no automatic downloads or fetches in the manual-copy path or the v7 section', () => {
  for (const tree of TREES) {
    const section = `${v7Section(snippet(tree))}\n${engineDoc(tree)}`;
    const manual = manualSection(manualDoc(tree));
    assert.match(manual, /Never download, fetch, build, extract or substitute a binary, bundle, manifest or digest/, tree);
    assert.match(manual, /The operator supplies `\$NITM` and the independently reviewed digest/, tree);
    for (const text of [section, manual]) {
      assert.doesNotMatch(text, /\b(curl|wget|Invoke-WebRequest|gh release|git clone|npm (install|i|pack|view|ci))\b/i, tree);
    }
    // Every line that mentions download or fetch must also state a prohibition.
    for (const line of section.split('\n').filter((l) => !l.startsWith('#') && /\b(download|fetch)\w*/i.test(l))) {
      assert.match(line, /\b(never|not|nothing)\b/i, `${tree}: ${line.trim().slice(0, 120)}`);
    }
  }
});

test('manual-copy roadmap and tracker commands use $NITM with the standalone flags', () => {
  for (const tree of TREES) {
    const section = engineDoc(tree);
    for (const cmd of [
      '"$NITM" roadmap validate --root .',
      '"$NITM" roadmap bootstrap --root . --write',
      '"$NITM" tracker preview --root .',
    ]) {
      assert.ok(section.includes(`\`${cmd}\``), `${tree}: ${cmd}`);
    }
  }
});

test('npm-only commands are labelled npm path on the same line', () => {
  for (const tree of TREES) {
    const lines = ['bootstrap', 'bootstrap-extras', ...ENGINE_FILES].flatMap((name) => snippet(tree, name).split('\n'));
    for (const [i, line] of lines.entries()) {
      if (/npx nitm-ai-assisted-dev-toolkit|cli\.js/.test(line)) {
        assert.match(line, /npm/i, `${tree} line ${i + 1}: ${line.trim().slice(0, 120)}`);
      }
    }
  }
});

test('npm-only checks that a manual copy cannot run are marked and handled', () => {
  for (const tree of TREES) {
    const section = v7Section(snippet(tree));
    assert.match(manualSection(manualDoc(tree)), /the CLI listing does not run/, tree);
    assert.match(section, /\*\*Version marker \(both paths\)\.\*\* npm path: the CLI writes `\.toolkit-version`; never write it by hand\./, tree);
    assert.match(section, /Manual-copy path: no CLI runs, so do not create `\.toolkit-version`; report the marker as pending\./, tree);
    assert.match(snippet(tree), /npm path: `npx nitm-ai-assisted-dev-toolkit doctor` is advisory\. .* Manual copies do not run it\./, tree);
  }
});

test('shared safeguards survive the path split and both trees carry the same v7 section', () => {
  for (const tree of TREES) {
    const text = snippet(tree);
    assert.ok(engineDoc(tree).includes('Never edit `docs/roadmap.md` by hand.'), tree);
    for (const phrase of [
      'Never download, build or substitute a binary, and never run a project-local `nitm`.',
      'Never edit `docs/roadmap.md` by hand.',
    ]) {
      assert.ok(text.toLowerCase().includes(phrase.toLowerCase()), `${tree}: ${phrase}`);
    }
  }
  assert.equal(v7Section(snippet('repo')), v7Section(snippet('monorepo')));
  for (const name of ENGINE_FILES) assert.equal(snippet('repo', name), snippet('monorepo', name), name);
});

test('the manual-copy claim matches the toolkit README', () => {
  const readme = read('README.md');
  assert.match(readme, /standalone `nitm` engine runs without Node or Go/);
  assert.match(readme, /bin\/nitm-engine\/manifest\.json/);
  for (const tree of TREES) {
    assert.match(manualSection(manualDoc(tree)), /toolkit README's manual-copy procedure/, tree);
  }
});
