'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const toolStub = require('./helpers/tool-stub.js');
const { hostCommand } = require('../bin/host-command.js');
const symlink = require('./helpers/symlink.js');

const root = path.resolve(__dirname, '..');
const live = { skip: process.env.NITM_EARLIER_LIVE !== '1' && 'set NITM_EARLIER_LIVE=1 to use real npm releases' };

function fixture(t, versions = ['6.0.0'], tags = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-v6-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkg = path.join(dir, 'v7'), archives = {};
  for (const version of versions) {
    const [packed] = JSON.parse(execFileSync(...hostCommand('npm', ['pack', `nitm-ai-dev-toolkit@${version}`, '--ignore-scripts',
      '--registry', 'https://registry.npmjs.org', '--pack-destination', dir, '--json'])));
    const archive = archives[version] = path.join(dir, packed.filename);
    fs.mkdirSync(path.join(dir, version));
    execFileSync('tar', ['-xzf', archive, '-C', path.join(dir, version)]);
  }
  for (const tag of tags) {
    const archive = archives[tag] = path.join(dir, `${tag}.tar`);
    execFileSync('git', ['-c', 'core.autocrlf=false', 'archive', '--prefix=package/', `--output=${archive}`, `refs/tags/${tag}`, 'src'], { cwd: root });
    fs.mkdirSync(path.join(dir, tag));
    execFileSync('tar', ['-xf', archive, '-C', path.join(dir, tag)]);
  }
  fs.mkdirSync(pkg);
  for (const name of ['bin', 'src', 'package.json']) fs.cpSync(path.join(root, name), path.join(pkg, name), { recursive: true });
  const candidate = path.join(dir, 'integrity.json');
  const cli = path.join(pkg, 'bin/cli.js');
  execFileSync(process.execPath, [path.join(pkg, 'bin/skill-integrity.js'), 'snapshot', candidate], { cwd: pkg });
  fs.copyFileSync(candidate, path.join(pkg, 'bin/skill-integrity.manifest.json'));
  toolStub(dir, 'opencode', "console.log('2.4.3');");
  function checkout(name, sharedHome, source = '6.0.0') {
    const project = path.join(dir, name), home = sharedHome || path.join(project, 'home');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(path.join(home, '.config'), { recursive: true });
    const file = (key) => path.join(project, key);
    const run = (bin, extra, ...args) => {
      const r = spawnSync(process.execPath, [bin, ...args], { cwd: project, encoding: 'utf8', env: {
        ...process.env, HOME: home, USERPROFILE: home, PATH: `${dir}${path.delimiter}${process.env.PATH}`,
        XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'),
        XDG_STATE_HOME: path.join(home, '.local/state'), XDG_CACHE_HOME: path.join(home, '.cache'),
        XDG_RUNTIME_DIR: path.join(home, 'run'), ...extra,
      } });
      return { status: r.status, out: r.stdout + r.stderr, token: r.stdout.match(/Review token: ([a-f0-9]{64})/)?.[1] };
    };
    const legacy = (...args) => run(path.join(dir, source, 'package/bin/cli.js'), {}, ...args), current = (...args) => run(cli, {}, ...args);
    const install = (mode = 'project') => {
      const args = mode === 'project' ? ['install'] : ['install', '--mode', mode];
      const preview = mode === 'global' ? legacy(...args, '--dry-run') : null;
      if (preview) assert.equal(preview.status, 0, preview.out);
      const result = legacy(...args, ...(preview?.token ? ['--expect', preview.token] : []));
      assert.equal(result.status, 0, result.out);
    };
    const manual = (type = 'repo') => fs.cpSync(path.join(dir, source, 'package/src', type), project,
      { recursive: true, verbatimSymlinks: true });
    return { home, file, install, manual, current, interrupted: (extra, ...args) => run(cli, extra, ...args) };
  }
  const prepare = () => {
    const { earlierSnapshot, encode } = require('../scripts/earlier-template-history.js');
    // Git-tag fixtures are already extracted locally. Only published archives
    // need the maintainer's archive reader and historical installer renderers.
    const snapshots = versions.map((v) => earlierSnapshot(archives[v]));
    for (const tag of tags) {
      const files = new Map();
      for (const type of ['repo', 'monorepo']) {
        const source = path.join(dir, tag, 'package', 'src');
        const cli = require('../bin/cli.js');
        for (const rel of cli.templateFiles(type, source)) {
          const file = path.join(source, type, rel);
          // The release archive reader hashes regular members only, never link targets.
          if (!fs.lstatSync(file).isFile()) continue;
          const key = cli.installName(rel).split(path.sep).join('/');
          if (!files.has(key)) files.set(key, new Set());
          files.get(key).add(createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
        }
      }
      assert.ok(files.size, tag);
      snapshots.push([tag, files]);
    }
    fs.writeFileSync(path.join(pkg, 'bin/earlier-template-history.json.gz'), encode(snapshots, versions));
  };
  return { dir, checkout, prepare };
}

test('catalogue rejects a missing published version even when Git tags exist', () => {
  const { encode } = require('../scripts/earlier-template-history.js');
  assert.throws(() => encode([['2.0.9', new Map([['AGENTS.md', new Set(['digest'])]])]], ['3.0.15']), /missing.*3\.0\.15/i);
});

test('2.0.9 monorepo upgrade keeps working skill links and reports those left behind', (t) => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-links-'));
  t.after(() => fs.rmSync(probe, { recursive: true, force: true }));
  fs.mkdirSync(path.join(probe, 'target'));
  if (!symlink(t, 'target', path.join(probe, 'link'), 'dir')) return;
  const f = fixture(t, [], ['2.0.9']);
  f.prepare();
  const skill = 'test-driven-development', rel = `.agents/skills/${skill}/SKILL.md`;
  const incoming = fs.readFileSync(path.join(root, 'src/monorepo', rel));
  const retired = 'requesting-code-review';
  const guidance = 'Remove only the link, never the folder it points to.';
  const external = '.cursor/skills/writing-plans';
  for (const custom of [false, true]) {
    const p = f.checkout(`monorepo-${custom}`, null, '2.0.9');
    p.manual('monorepo');
    const aliases = ['.claude', '.cursor', '.github'].flatMap((host) =>
      fs.readdirSync(p.file(`${host}/skills`), { withFileTypes: true })
        .filter((entry) => entry.isSymbolicLink()).map((entry) => `${host}/skills/${entry.name}`));
    assert.equal(aliases.length, 36);
    const linked = `.claude/skills/${skill}/SKILL.md`;
    assert.equal(fs.realpathSync(p.file(linked)), fs.realpathSync(p.file(rel)));
    let outside, outsideBytes, externalTarget;
    if (custom) {
      fs.appendFileSync(p.file(linked), '\nKeep my project-specific tests.\n');
      outside = path.join(f.dir, 'outside');
      fs.mkdirSync(outside);
      const link = p.file(external);
      outsideBytes = fs.readFileSync(path.join(link, 'SKILL.md'));
      fs.writeFileSync(path.join(outside, 'SKILL.md'), outsideBytes);
      fs.unlinkSync(link);
      fs.symlinkSync(outside, link, 'dir');
      externalTarget = fs.readlinkSync(link);
      for (const host of ['.cursor', '.github']) {
        const oldSkill = `${host}/skills/dispatching-parallel-agents`;
        const regular = `${host}/skills/subagent-driven-development/SKILL.md`;
        assert.ok(fs.lstatSync(p.file(`${oldSkill}/SKILL.md`)).isFile());
        fs.rmSync(p.file(oldSkill), { recursive: true });
        fs.symlinkSync(outside, p.file(oldSkill), 'dir');
        fs.appendFileSync(p.file(regular), '\nMy local instructions.\n');
      }
    }
    const before = fs.readFileSync(p.file(rel));
    const preview = p.current('patch', '--monorepo', '--dry-run');
    assert.equal(preview.status, 0, preview.out);
    assert.match(preview.out, /Earlier toolkit upgrade/);
    assert.ok(preview.token, preview.out);
    assert.deepEqual(fs.readFileSync(p.file(rel)), before);
    const result = p.current('patch', '--monorepo', '--expect', preview.token);
    assert.equal(result.status, 0, result.out);
    assert.equal(fs.readFileSync(p.file('.toolkit-version'), 'utf8').trim(), require('../package.json').version);
    for (const key of [rel, linked]) assert.deepEqual(fs.readFileSync(p.file(key)), custom ? before : incoming, key);
    for (const alias of aliases) {
      assert.ok(fs.lstatSync(p.file(alias)).isSymbolicLink(), alias);
      for (const out of [preview.out, result.out]) {
        assert.ok(out.includes(`Managed skill kept: ${alias} (`), `report omitted link path ${alias}`);
        assert.ok(!out.includes(`Managed skill kept: ${alias}/SKILL.md`), `report named a file behind ${alias}`);
      }
    }
    const report = fs.readFileSync(p.file('.nitm/UPGRADE-REVIEW.md'), 'utf8');
    const kept = JSON.parse(report.match(/```json\n([\s\S]+?)\n```/)[1]);
    for (const host of ['.claude', '.cursor', '.github']) {
      const working = `${host}/skills/${skill}`;
      const dangling = `${host}/skills/${retired}`;
      assert.deepEqual(fs.readFileSync(p.file(`${working}/SKILL.md`)), custom ? before : incoming);
      assert.equal(fs.existsSync(p.file(`${dangling}/SKILL.md`)), false, dangling);
      for (const out of [preview.out, result.out]) {
        assert.ok(out.includes(`${dangling} (dangling skill link)`), out);
        assert.ok(out.includes(guidance), out);
      }
      assert.ok(kept.files.some(({ path, reason }) => path === working && reason === 'skill link'));
      assert.ok(kept.files.some(({ path, reason }) => path === dangling && reason === 'dangling skill link'));
    }
    assert.ok(report.includes(guidance));
    if (custom) {
      assert.ok(fs.lstatSync(p.file(external)).isSymbolicLink());
      assert.equal(fs.readlinkSync(p.file(external)), externalTarget);
      assert.deepEqual(fs.readdirSync(outside), ['SKILL.md']);
      assert.deepEqual(fs.readFileSync(path.join(outside, 'SKILL.md')), outsideBytes);
      assert.ok(kept.skills.some(({ path }) => path === rel));
      for (const host of ['.cursor', '.github']) {
        const oldSkill = `${host}/skills/dispatching-parallel-agents`;
        const regular = `${host}/skills/subagent-driven-development/SKILL.md`;
        assert.equal(fs.readlinkSync(p.file(oldSkill)), externalTarget);
        assert.deepEqual(kept.files.filter(({ path }) => path === oldSkill || path.startsWith(`${oldSkill}/`))
          .map(({ path }) => path), [oldSkill]);
        assert.ok(!kept.skills.some(({ path }) => path.startsWith(`${oldSkill}/`)));
        assert.ok(kept.skills.some(({ path, files }) => path === regular && files.some((file) => file.path === regular)));
        assert.match(fs.readFileSync(p.file(regular), 'utf8'), /My local instructions\./);
      }
    }
  }
});

test('earlier upgrade skips optional skill paths that are files or unreadable', (t) => {
  const f = fixture(t, [], ['3.0.0']);
  f.prepare();
  const p = f.checkout('optional-skill-folders', null, '3.0.0');
  p.manual();
  const file = p.file('.cursor/skills'), unreadable = p.file('.github/skills');
  fs.rmSync(file, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'A user file, not a skill directory.');
  fs.mkdirSync(unreadable, { recursive: true });
  const preload = path.join(f.dir, 'unreadable.js');
  fs.writeFileSync(preload, `const fs = require('node:fs'), path = require('node:path');
    const readdir = fs.readdirSync;
    fs.readdirSync = (file, ...args) => {
      if (path.normalize(String(file)) === ${JSON.stringify(unreadable)})
        throw Object.assign(new Error('Directory unreadable'), { code: 'EACCES' });
      return readdir(file, ...args);
    };`);
  const run = (...args) => p.interrupted({ NODE_OPTIONS: `--require=${JSON.stringify(preload)}` }, 'patch', '--env', 'codex', ...args);
  const preview = run('--dry-run');
  assert.equal(preview.status, 0, preview.out);
  assert.ok(preview.token, preview.out);
  assert.match(preview.out, /\.github\/skills \(unreadable or unsafe skill directory\)/);
  const applied = run('--expect', preview.token);
  assert.equal(applied.status, 0, applied.out);
  assert.equal(fs.readFileSync(file, 'utf8'), 'A user file, not a skill directory.');
  const report = fs.readFileSync(p.file('.nitm/UPGRADE-REVIEW.md'), 'utf8');
  const kept = JSON.parse(report.match(/```json\n([\s\S]+?)\n```/)[1]);
  assert.ok(kept.files.some(({ path, reason }) => path === '.github/skills' && reason === 'unreadable or unsafe skill directory'));
});

test('every requested era upgrades exact bytes and keeps one customized file', live, (t) => {
  const versions = ['3.0.15', '4.0.0', '5.0.1', '5.5.0', '6.0.0'];
  const fixtureProject = fixture(t, versions, ['2.0.9']);
  fixtureProject.prepare();
  for (const version of [...versions, '2.0.9']) {
    for (const custom of version === '2.0.9' ? [false] : [false, true]) {
      const p = fixtureProject.checkout(`${version}-${custom}`, null, version);
      if (version === '2.0.9') p.manual(); else p.install();
      if (custom) fs.appendFileSync(p.file('AGENTS.md'), '\noperator addition\n');
      const preview = p.current('patch', '--dry-run');
      assert.equal(preview.status, 0, `${version}: ${preview.out}`);
      if (custom) assert.match(preview.out, /Kept \(\d+ files?\)/, `${version}: ${preview.out}`);
      const result = p.current('patch', '--expect', preview.token);
      assert.equal(result.status, 0, `${version}: ${result.out}`);
      assert.equal(fs.readFileSync(p.file('.toolkit-version'), 'utf8').trim(), require('../package.json').version);
      if (custom) assert.match(fs.readFileSync(p.file('AGENTS.md'), 'utf8'), /operator addition/);
    }
  }
  const unknown = fixtureProject.checkout('an-unrelated-project');
  fs.writeFileSync(unknown.file('AGENTS.md'), 'ordinary instructions');
  const preview = unknown.current('patch', '--dry-run');
  assert.doesNotMatch(preview.out, /Earlier toolkit upgrade/);
  assert.equal(fs.readFileSync(unknown.file('AGENTS.md'), 'utf8'), 'ordinary instructions');
  const unreadable = fixtureProject.checkout('unsafe-marker', null, '2.0.9');
  unreadable.manual();
  fs.symlinkSync('does-not-exist', unreadable.file('.toolkit-version'));
  const review = unreadable.current('patch', '--dry-run');
  assert.equal(review.status, 0, review.out);
  assert.match(review.out, /could not be read safely and will be kept/);
  assert.equal(unreadable.current('patch', '--expect', review.token).status, 0);
  assert.equal(fs.readlinkSync(unreadable.file('.toolkit-version')), 'does-not-exist');
});

test('6.0.0 project upgrade requires review and leaves an untouched project clean', live, (t) => {
  const f = fixture(t), p = f.checkout('project');
  p.install();
  const version = () => fs.readFileSync(p.file('.toolkit-version'), 'utf8').trim();
  const unconfirmed = p.current('patch');
  assert.equal(version(), '6.0.0', unconfirmed.out);
  assert.notEqual(unconfirmed.status, 0, unconfirmed.out);
  f.prepare();
  const preview = p.current('patch', '--dry-run');
  assert.equal(preview.status, 0, preview.out);
  assert.match(preview.out, /Removed \(\d+ items?\)/);
  assert.match(preview.out, /retired in 7\.0\.0:\n(?: {6}[^\n]+\n)* {6}\/ponytail-gain \(/);
  assert.match(preview.out, /BOOTSTRAP\.md.*refresh/i);
  assert.equal(version(), '6.0.0');
  const result = p.current('patch', '--expect', preview.token);
  assert.equal(result.status, 0, result.out);
  assert.equal(version(), require('../package.json').version);
  for (const name of ['debugger', 'ponytail-gain', 'ponytail-help'])
    assert.equal(fs.existsSync(p.file(`.agents/skills/${name}/SKILL.md`)), false);
  assert.doesNotMatch(p.current('patch', '--dry-run').out, /Earlier toolkit upgrade/);
});

test('6.0.0 project upgrade ignores unrelated OpenCode files and links', (t) => {
  const f = fixture(t, [], ['6.0.0']), p = f.checkout('foreign-opencode');
  f.prepare();
  p.manual();
  fs.writeFileSync(p.file('.toolkit-version'), '6.0.0\n');
  const global = path.join(p.home, '.config/opencode');
  const installed = path.join(p.home, '.agents/skills/find-skills');
  const foreign = path.join(global, 'skills/find-skills'), dangling = path.join(global, 'skills/dangling');
  const ownedName = path.join(global, 'skills/acli');
  const bin = path.join(global, 'node_modules/.bin/executable');
  const executable = path.join(global, 'node_modules/pkg/cli.js');
  for (const dir of [installed, foreign, bin, executable].map((at) => at === installed ? at : path.dirname(at)))
    fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(installed, 'SKILL.md'), 'Operator skill\n');
  fs.writeFileSync(executable, 'Operator executable\n');
  for (const [from, to, type] of [
    [foreign, '../../../.agents/skills/find-skills', 'dir'], [dangling, 'absent', 'dir'],
    [ownedName, '../../../.agents/skills/find-skills', 'dir'], [bin, '../pkg/cli.js', 'file'],
  ]) if (!symlink(t, to, from, type)) return;
  const links = [foreign, dangling, ownedName, bin];
  const targets = links.map((link) => fs.readlinkSync(link));
  const database = path.join(global, 'opencode.sqlite'), unreadable = path.join(global, 'private-backup');
  fs.writeFileSync(database, 'before');
  fs.writeFileSync(unreadable, 'private');
  const fifo = path.join(global, 'fifo'), unix = process.platform !== 'win32';
  if (unix) {
    fs.chmodSync(unreadable, 0);
    t.after(() => { if (fs.existsSync(unreadable)) fs.chmodSync(unreadable, 0o600); });
    execFileSync('mkfifo', [fifo]);
  }
  const plain = p.current('patch', '--dry-run');
  assert.equal(plain.status, 0, plain.out);
  const preview = p.current('patch', '--mode', 'project', '--dry-run');
  assert.equal(preview.status, 0, preview.out);
  assert.ok(preview.token, preview.out);
  fs.writeFileSync(database, 'changed externally');
  const applied = p.current('patch', '--mode', 'project', '--expect', preview.token);
  assert.equal(applied.status, 0, applied.out);
  assert.equal(fs.readFileSync(p.file('.toolkit-version'), 'utf8').trim(), require('../package.json').version);
  assert.deepEqual(links.map((link) => fs.readlinkSync(link)), targets);
  assert.equal(fs.readFileSync(database, 'utf8'), 'changed externally');
  assert.equal(fs.readFileSync(executable, 'utf8'), 'Operator executable\n');
  assert.equal(fs.readFileSync(path.join(installed, 'SKILL.md'), 'utf8'), 'Operator skill\n');
  if (unix) {
    assert.ok(fs.lstatSync(fifo).isFIFO());
    assert.equal(fs.lstatSync(unreadable).mode & 0o777, 0);
    fs.chmodSync(unreadable, 0o600);
  }
  assert.equal(fs.readFileSync(unreadable, 'utf8'), 'private');
});

test('deployment migration removes only the exact old rule and reports customized copies', live, (t) => {
  const f = fixture(t);
  f.prepare();
  const key = '.claude/rules-snippets/deployment.md';
  for (const customized of [false, true]) {
    const p = f.checkout(`deployment-${customized}`);
    p.install();
    if (customized) {
      fs.appendFileSync(p.file(key), '\noperator deployment facts\n');
      fs.writeFileSync(p.file('DEPLOY.md'), 'operator root deployment facts\n');
    }
    const preview = p.current('patch', '--env', 'cursor', '--dry-run');
    assert.equal(preview.status, 0, preview.out);
    const applied = p.current('patch', '--env', 'cursor', '--expect', preview.token);
    assert.equal(applied.status, 0, applied.out);
    assert.equal(fs.existsSync(p.file(key)), customized);
    assert.ok(fs.existsSync(p.file('DEPLOY.md')));
    if (customized) {
      assert.match(fs.readFileSync(p.file(key), 'utf8'), /operator deployment facts/);
      assert.equal(fs.readFileSync(p.file('DEPLOY.md'), 'utf8'), 'operator root deployment facts\n');
      const report = JSON.parse(fs.readFileSync(p.file('.nitm/UPGRADE-REVIEW.md'), 'utf8').match(/```json\n([\s\S]+?)\n```/)[1]);
      assert.deepEqual(report.files.find((file) => file.path === key), { path: key, group: 'rules', version: '6.0.0', stillShipped: false });
      assert.equal(report.files.find((file) => file.path === 'DEPLOY.md')?.group, 'entry files');
    }
  }
});

test('6.0.0 and 3.0.0 command renames remove released files but keep edited and personal commands', live, (t) => {
  const f = fixture(t, ['6.0.0'], ['3.0.0']);
  f.prepare();
  for (const version of ['6.0.0', '3.0.0']) {
    const p = f.checkout(`command-rename-${version}`, null, version);
    if (version === '6.0.0') p.install();
    else {
      p.manual();
      fs.writeFileSync(p.file('.toolkit-version'), `${version}\n`);
    }
    const obsolete = ['.claude/commands/plan.md', '.cursor/commands/plan.md',
      '.github/prompts/plan.prompt.md', '.opencode/commands/plan.md'].filter((key) => fs.existsSync(p.file(key)));
    assert.ok(obsolete.length >= 2, version);
    const custom = obsolete.shift();
    const personal = path.join(path.dirname(custom), 'my-personal-task.md');
    fs.appendFileSync(p.file(custom), '\noperator edit\n');
    fs.writeFileSync(p.file(personal), 'not a toolkit command\n');
    const preview = p.current('patch', '--dry-run');
    assert.equal(preview.status, 0, preview.out);
    assert.match(preview.out, /\/plan \(you changed it\) stays; the new \/nitm[:-]plan is added next to it/);
    const applied = p.current('patch', '--expect', preview.token);
    assert.equal(applied.status, 0, applied.out);
    for (const key of obsolete) assert.equal(fs.existsSync(p.file(key)), false, `${version}: ${key}`);
    assert.match(fs.readFileSync(p.file(custom), 'utf8'), /operator edit/);
    assert.equal(fs.readFileSync(p.file(personal), 'utf8'), 'not a toolkit command\n');
    const report = fs.readFileSync(p.file('.nitm/UPGRADE-REVIEW.md'), 'utf8');
    assert.match(report, /"newName": "\/nitm[:-]plan"/);
    const config = ['.opencode/opencode.jsonc', '.opencode/opencode.json'].find((key) => fs.existsSync(p.file(key)));
    assert.ok(Object.hasOwn(require('../bin/opencode-commands.js').values(fs.readFileSync(p.file(config), 'utf8')), 'nitm:plan'), version);
  }
});

test('5.2.0 metadata notes and customized setup pin survive an idempotent upgrade', live, (t) => {
  const f = fixture(t, ['5.2.0']);
  const p = f.checkout('metadata', null, '5.2.0');
  p.install();
  f.prepare();
  const agent = p.file('AGENTS.md');
  fs.writeFileSync(agent, fs.readFileSync(agent, 'utf8').replace(/\r?\n/g, '\r\n'));
  fs.appendFileSync(p.file('.toolkit-version'), '\noperator marker note\n');
  const manifestFile = p.file('.nitm/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  manifest.operator = { note: 'operator manifest note' };
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.writeFileSync(p.file('.nitm/toolkit.json'), '{"setupPlugin":"project","setupPluginHosts":["opencode"]}');
  const config = '{"plugins":["nitm-ai-assisted-dev-toolkit@7.0.0-beta.1"],"model":"my-model"}\n';
  fs.writeFileSync(p.file('.opencode/opencode.jsonc'), config);
  const preview = p.current('patch', '--dry-run');
  assert.equal(preview.status, 0, preview.out);
  const result = p.current('patch', '--expect', preview.token);
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifestFile)).operator, manifest.operator);
  assert.ok(fs.readFileSync(p.file('.opencode/opencode.jsonc'), 'utf8').endsWith(config.slice(1)),
    'command additions preserve the exact pin and other bytes');
  assert.match(preview.out, /plugin pin.*kept/i);
  assert.match(preview.out, /operator|marker notes/i);
  assert.doesNotMatch(fs.readFileSync(agent, 'utf8'), /(?<!\r)\n/);
  assert.equal(fs.readFileSync(agent, 'utf8').replace(/\r\n/g, '\n'), fs.readFileSync(path.join(root, 'src/repo/AGENTS.md'), 'utf8'));
  const backup = result.out.match(/Restorable backup: ([^\r\n\x1b]+)/)?.[1].trim();
  assert.ok(backup, result.out);
  const restored = p.file('restored-version');
  fs.copyFileSync(path.join(backup, 'project/.toolkit-version'), restored);
  assert.match(fs.readFileSync(restored, 'utf8'), /operator marker note/);
  const beforeRepeat = fs.readFileSync(manifestFile), mtime = fs.statSync(manifestFile).mtimeMs;
  const repeated = p.current('patch', '--dry-run');
  assert.equal(repeated.status, 0, repeated.out);
  assert.doesNotMatch(repeated.out, /\d+\. \.nitm\/manifest\.json/);
  assert.equal(p.current('patch', '--expect', repeated.token).status, 0);
  assert.deepEqual(fs.readFileSync(manifestFile), beforeRepeat);
  assert.equal(fs.statSync(manifestFile).mtimeMs, mtime);
});

test('earlier review does not refresh a recorded pin', live, (t) => {
  const f = fixture(t), p = f.checkout('recorded-pin');
  p.install();
  f.prepare();
  fs.writeFileSync(p.file('.nitm/toolkit.json'), '{"setupPlugin":"project","setupPluginHosts":["opencode"]}');
  const config = '{"plugins":["nitm-ai-assisted-dev-toolkit@7.0.0-beta.1"],"model":"mine"}\n';
  fs.writeFileSync(p.file('.opencode/opencode.jsonc'), config);
  const plan = p.current('patch', '--dry-run');
  assert.equal(p.current('patch', '--expect', plan.token).status, 0);
  assert.ok(fs.readFileSync(p.file('.opencode/opencode.jsonc'), 'utf8').endsWith(config.slice(1)));
});

test('earlier successful upgrade keeps restorable backups', live, (t) => {
  const f = fixture(t), p = f.checkout('retained');
  p.install();
  f.prepare();
  const old = fs.readFileSync(p.file('AGENTS.md'));
  const preview = p.current('patch', '--dry-run');
  const result = p.current('patch', '--expect', preview.token);
  assert.equal(result.status, 0, result.out);
  const folder = result.out.match(/Restorable backup: ([^\r\n\x1b]+)/)?.[1].trim();
  assert.ok(folder);
  fs.copyFileSync(path.join(folder, 'project/AGENTS.md'), p.file('AGENTS.md'));
  assert.deepEqual(fs.readFileSync(p.file('AGENTS.md')), old);
});

test('earlier global-only upgrade repeats with no project plan', live, (t) => {
  const f = fixture(t), seed = f.checkout('global-seed');
  seed.install('global');
  f.prepare();
  const p = f.checkout('global-repeat', seed.home);
  const globalRoot = path.join(seed.home, '.config/opencode'), stateRoot = path.join(seed.home, '.local/state');
  const tree = () => Object.fromEntries(fs.readdirSync(globalRoot, { recursive: true }).flatMap((key) => {
    const file = path.join(globalRoot, key);
    return fs.statSync(file).isFile() ? [[key, fs.readFileSync(file)]] : [];
  }));
  const original = tree(), olderState = fs.readFileSync(path.join(stateRoot, 'nitm-ai-dev-toolkit/state.json'));
  const preview = p.current('patch', '--dry-run');
  const applied = p.current('patch', '--expect', preview.token);
  assert.equal(applied.status, 0, applied.out);
  assert.match(p.current('patch', '--dry-run').out, /already complete.*nothing/i);
  assert.match(applied.out, /restore\.json[\s\S]*state\.json/);
  const backup = applied.out.match(/Restorable backup: ([^\r\n\x1b]+)/)[1].trim();
  const index = JSON.parse(fs.readFileSync(path.join(backup, 'restore.json')));
  const digest = (file) => fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
  for (const [where, files] of Object.entries(index.files)) for (const file of files) {
    const target = path.join(index.roots[where], file.path);
    assert.equal(digest(target), file.after);
    if (file.before === null) fs.unlinkSync(target);
    else fs.copyFileSync(path.join(backup, where, file.path), target);
  }
  assert.equal(digest(index.state.path), index.state.after);
  if (index.state.before === null) fs.unlinkSync(index.state.path);
  else fs.copyFileSync(path.join(backup, 'state.json'), index.state.path);
  assert.deepEqual(tree(), original);
  assert.equal(fs.existsSync(path.join(stateRoot, 'nitm-ai-assisted-dev-toolkit/state.json')), false);
  assert.deepEqual(fs.readFileSync(path.join(stateRoot, 'nitm-ai-dev-toolkit/state.json')), olderState);
  const retry = p.current('patch', '--dry-run');
  assert.equal(retry.status, 0, retry.out);
  assert.match(retry.out, /Earlier toolkit upgrade/);
  assert.equal(p.current('patch', '--expect', retry.token).status, 0);
});

test('real global and combined upgrades preserve old state, custom skills, and open jobs', live, (t) => {
  const f = fixture(t);
  f.prepare();
  const g = f.checkout('global');
  g.install('global');
  const globalRoot = path.join(g.home, '.config/opencode');
  const oldState = path.join(g.home, '.local/state/nitm-ai-dev-toolkit/state.json');
  const initialState = fs.readFileSync(oldState);
  const detached = f.checkout('detached', g.home);
  const standalone = detached.current('patch', '--dry-run');
  assert.equal(standalone.status, 0, standalone.out);
  assert.doesNotMatch(standalone.out, /held for review|customized; kept|unowned; kept/);
  assert.match(standalone.out, /Upgrade totals: [1-9]\d* items/);
  assert.doesNotMatch(standalone.out, /^\s+Project \./m);
  assert.match(detached.current('patch', '--dry-run', '--verbose').out, /Global .*commands\/implement\.md/);
  const globalOnly = detached.current('patch', '--expect', standalone.token);
  assert.equal(globalOnly.status, 0, globalOnly.out);
  assert.equal(fs.existsSync(detached.file('.toolkit-version')), false);
  const again = detached.current('patch', '--dry-run');
  assert.match(again.out, /already complete.*nothing/i);
  assert.doesNotMatch(again.out, /Would add|Review token/);
  assert.deepEqual(fs.readFileSync(oldState), initialState);
  assert.equal(fs.existsSync(path.join(globalRoot, 'skills/debugger/SKILL.md')), false);

  const p = f.checkout('both');
  p.install();
  f.checkout('seed-global', p.home).install('global');
  const user = 'my-```-skill';
  for (const name of [user, 'lock-owned', 'package-owned', 'plugin-owned']) {
    const folder = p.file(`.agents/skills/${name}`);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'SKILL.md'), 'user-owned skill');
  }
  fs.writeFileSync(p.file('.agents/skills/package-owned/package.json'), '{}');
  fs.writeFileSync(p.file('.agents/skills/plugin-owned/plugin.json'), '{}');
  fs.writeFileSync(p.file('skills-lock.json'), '{"skills":{"lock-owned":{}}}');
  fs.symlinkSync(p.file(`.agents/skills/${user}`), p.file('.agents/skills/linked'));
  const customized = p.file('.agents/skills/logging/SKILL.md');
  fs.appendFileSync(customized, '\nkeep customized copy');
  fs.writeFileSync(p.file('.agents/skills/logging/local-note.md'), 'extra skill context');
  const forged = Buffer.from('forged AGENTS content');
  fs.writeFileSync(p.file('AGENTS.md'), forged);
  const manifest = JSON.parse(fs.readFileSync(p.file('.nitm/manifest.json')));
  manifest.files['AGENTS.md'] = createHash('sha256').update(forged).digest('hex');
  fs.writeFileSync(p.file('.nitm/manifest.json'), JSON.stringify(manifest));
  const job = 'factory/jobs/001-old/job.json';
  fs.mkdirSync(path.dirname(p.file(job)), { recursive: true });
  fs.writeFileSync(p.file(job), '{"status":"implementing"}');
  const preview = p.current('patch', '--dry-run');
  assert.equal(preview.status, 0, preview.out);
  assert.match(preview.out, /001-old\/job\.json/);
  assert.match(preview.out, /Kept \(\d+ files\)/);
  const applied = p.current('patch', '--expect', preview.token);
  assert.equal(applied.status, 0, applied.out);
  assert.match(applied.out, /packaged \.claude\/prompt-snippets\/bootstrap-skill-compression\.md; the list is \.nitm\/UPGRADE-REVIEW\.md/);
  assert.deepEqual(fs.readFileSync(p.file('AGENTS.md')), forged);
  assert.match(fs.readFileSync(customized, 'utf8'), /keep customized copy/);
  assert.equal(fs.readFileSync(p.file(job), 'utf8'), '{"status":"implementing"}');
  const note = p.file('.nitm/UPGRADE-REVIEW.md');
  const text = fs.readFileSync(note, 'utf8');
  const entry = /"path": "AGENTS\.md",\s+"group": "entry files",\s+"version": "6\.0\.0",\s+"stillShipped": true/;
  assert.match(text, entry);
  for (const output of [preview.out, applied.out]) assert.doesNotMatch(output, /Project AGENTS\.md: review required/);
  const report = JSON.parse(text.match(/```json\n([\s\S]+?)\n```/)[1]);
  assert.deepEqual(Object.keys(report), ['files', 'skills']);
  assert.ok(report.files.every((file) => file.group !== 'skills' && !file.path.includes('/skills/')));
  const logging = report.skills.filter((skill) => skill.path.endsWith('/logging/SKILL.md'));
  assert.equal(logging.length, 1);
  assert.equal(logging[0].kind, 'customized toolkit');
  assert.equal(logging[0].stillShipped, true);
  assert.ok(logging[0].files.some((file) => file.path.endsWith('/logging/local-note.md') && !file.stillShipped));
  assert.ok(report.skills.some((skill) => skill.kind === 'user-owned' && skill.path.endsWith(`/${user}/SKILL.md`)));
  assert.doesNotMatch(text, /lock-owned/);
  assert.doesNotMatch(text, /package-owned/);
  assert.doesNotMatch(text, /plugin-owned/);
  assert.doesNotMatch(text, /linked/);
  fs.unlinkSync(note);
  assert.doesNotMatch(p.current('patch', '--dry-run').out, /UPGRADE-REVIEW/);
  assert.equal(fs.existsSync(note), false);

  const managed = f.checkout('managed-only');
  managed.install();
  for (const name of ['lock-owned', 'package-owned', 'plugin-owned']) {
    fs.mkdirSync(managed.file(`.agents/skills/${name}`));
    fs.writeFileSync(managed.file(`.agents/skills/${name}/SKILL.md`), 'managed skill');
  }
  fs.writeFileSync(managed.file('skills-lock.json'), '{"skills":{"lock-owned":{}}}');
  fs.writeFileSync(managed.file('.agents/skills/package-owned/package.json'), '{}');
  fs.writeFileSync(managed.file('.agents/skills/plugin-owned/plugin.json'), '{}');
  fs.symlinkSync(managed.file('.agents/skills/lock-owned'), managed.file('.agents/skills/linked'));
  const managedPreview = managed.current('patch', '--dry-run');
  assert.equal(managedPreview.status, 0, managedPreview.out);
  const managedResult = managed.current('patch', '--expect', managedPreview.token);
  assert.equal(managedResult.status, 0, managedResult.out);
  for (const reason of ['locked', 'package-owned', 'plugin-owned', 'linked'])
    assert.match(managedResult.out, new RegExp(`\\(${reason}\\)`));
  assert.match(fs.readFileSync(managed.file('.nitm/UPGRADE-REVIEW.md'), 'utf8'), /undo-config <backup-directory>/);
});

test('real combined upgrade resumes after each durable phase', live, (t) => {
  const f = fixture(t, ['5.5.0', '6.0.0']);
  f.prepare();
  const hook = path.join(f.dir, 'interrupt.js');
  fs.writeFileSync(hook, `
const fs = require('node:fs');
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (String(to) === process.env.NITM_V6_INTERRUPT) process.exit(71);
};`);
  for (const [i, target] of ['pending.json', 'opencode/nitm/commands/implement.md', 'opencode/opencode.jsonc', 'nitm-ai-assisted-dev-toolkit/state.json',
    'project/AGENTS.md', 'project/.toolkit-version'].entries()) {
    const home = path.join(f.dir, `shared-${i}`);
    const p = f.checkout(`run-${i}/project`, home);
    p.install();
    f.checkout(`seed-${i}`, home).install('global');
    const preview = p.current('patch', '--dry-run');
    assert.equal(preview.status, 0, preview.out);
    const state = path.join(home, '.local/state/nitm-ai-assisted-dev-toolkit');
    const destination = target.startsWith('project/') ? p.file(target.slice('project/'.length))
      : target.startsWith('opencode/') ? path.join(home, '.config', target) : path.join(state, path.basename(target));
    const interrupted = p.interrupted({ NODE_OPTIONS: `--require=${hook}`, NITM_V6_INTERRUPT: destination }, 'patch', '--expect', preview.token);
    assert.equal(interrupted.status, 71, `${target}: ${interrupted.out}`);
    fs.unlinkSync(path.join(state, 'lock')); // Known crashed process from this fixture, not a live installer.
    const resume = p.current('patch', '--dry-run');
    assert.equal(resume.status, 0, resume.out);
    assert.notEqual(resume.token, preview.token, target);
    const applied = p.current('patch', '--expect', resume.token);
    assert.equal(applied.status, 0, applied.out);
    assert.equal(fs.existsSync(path.join(state, 'pending.json')), false);
    assert.equal(fs.readFileSync(p.file('.toolkit-version'), 'utf8').trim(), require('../package.json').version);
  }
  const historic = f.checkout('historic-project', null, '5.5.0');
  historic.install();
  const job = historic.file('factory/jobs/005-open/job.json');
  fs.mkdirSync(path.dirname(job), { recursive: true });
  fs.writeFileSync(job, '{"status":"review"}');
  const handoff = historic.file('.nitm/UPGRADE-REVIEW.md');
  fs.writeFileSync(handoff, 'operator-owned handoff\n');
  fs.appendFileSync(historic.file('AGENTS.md'), '\noperator notes');
  const first = historic.current('patch', '--dry-run');
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /Open or unverified Factory job: factory\/jobs\/005-open\/job\.json/);
  const crashed = historic.interrupted({ NODE_OPTIONS: `--require=${hook}`, NITM_V6_INTERRUPT: historic.file('.toolkit-version') },
    'patch', '--expect', first.token);
  assert.equal(crashed.status, 71, crashed.out);
  fs.unlinkSync(path.join(historic.home, '.local/state/nitm-ai-assisted-dev-toolkit/lock'));
  const later = historic.file('factory/jobs/006-new/job.json');
  fs.mkdirSync(path.dirname(later), { recursive: true });
  fs.writeFileSync(later, '{"status":"review"}');
  const next = historic.current('patch', '--dry-run');
  assert.equal(next.status, 0, next.out);
  assert.match(next.out, /006-new\/job\.json/);
  assert.notEqual(next.token, first.token);
  const resumed = historic.current('patch', '--expect', next.token);
  assert.equal(resumed.status, 0, resumed.out);
  assert.match(resumed.out, /Kept \(\d+ files?\)[\s\S]*AGENTS\.md/);
  assert.equal(fs.readFileSync(job, 'utf8'), '{"status":"review"}');
  assert.equal(fs.readFileSync(handoff, 'utf8'), 'operator-owned handoff\n');
});

test('historical git tags come from the toolkit repository, not the caller directory', (t) => {
  const { gitTags } = require('../scripts/earlier-template-history.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-tags-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = process.cwd();
  try {
    process.chdir(dir);
    const expected = execFileSync('git', ['tag', '--list'], { cwd: root, encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    assert.deepEqual(gitTags(), expected);
  } finally { process.chdir(previous); }
});

test('missing and unreadable earlier catalogue are reported without preventing startup', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(path.join(root, 'bin/template-origin.js'), path.join(dir, 'template-origin.js'));
  const probe = () => spawnSync(process.execPath, ['-e', "console.log(require('./template-origin').earlierAvailable)"], { cwd: dir, encoding: 'utf8' });
  assert.equal(probe().stdout.trim(), 'false');
  fs.writeFileSync(path.join(dir, 'earlier-template-history.json.gz'), 'corrupt');
  const result = probe();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'false');
});

test('earlier preview is concise and verbose shows the full write list with the same token', (t) => {
  const f = fixture(t, [], ['3.0.0']), p = f.checkout('concise', null, '3.0.0');
  p.manual();
  fs.writeFileSync(p.file('.toolkit-version'), '3.0.0\n');
  fs.appendFileSync(p.file('AGENTS.md'), '\nmy custom instructions\n');
  f.prepare();
  const short = p.current('patch', '--dry-run'), full = p.current('patch', '--dry-run', '--verbose');
  assert.equal(short.status, 0, short.out);
  assert.equal(full.status, 0, full.out);
  assert.equal(short.token, full.token);
  assert.doesNotMatch(short.out, /```json/);
  assert.match(short.out, /Upgrade totals:.*updated.*added.*removed.*kept/);
  assert.equal((short.out.match(/Kept \(\d+ files?\)/g) || []).length, 1);
  assert.ok(short.out.split('\n').length < full.out.split('\n').length, 'verbose must show the complete list');
});

test('6.0.0 preview and apply distinguish command moves, skill merges and genuine removals', (t) => {
  const f = fixture(t, [], ['6.0.0']), p = f.checkout('move-summary', null, '6.0.0');
  p.manual();
  fs.writeFileSync(p.file('.toolkit-version'), '6.0.0\n');
  const current = '.cursor/commands/nitm-plan.md';
  fs.copyFileSync(path.join(root, 'src/repo', current), p.file(current));
  const snippet = '.claude/rules-snippets/';
  const edited = fs.readdirSync(p.file(snippet)).filter((name) => name.endsWith('.md') &&
    fs.existsSync(path.join(root, 'src/repo', snippet, name))).slice(0, 8).map((name) => snippet + name);
  const customCommand = '.claude/commands/assign-tasks.md';
  const customSkill = '.agents/skills/project-documentation/SKILL.md';
  for (const rel of [...edited, customCommand, customSkill]) fs.appendFileSync(p.file(rel), '\nProject wording.\n');
  f.prepare();
  const preview = p.current('patch', '--dry-run');
  const verbose = p.current('patch', '--dry-run', '--verbose');
  assert.equal(preview.status, 0, preview.out);
  assert.equal(verbose.status, 0, verbose.out);
  assert.equal(preview.token, verbose.token);
  const totals = (out) => out.match(/Upgrade totals: [^\n]+/)?.[0];
  assert.ok(totals(preview.out), preview.out);
  assert.equal(totals(preview.out), totals(verbose.out));
  const refused = p.current('patch', '--expect', '0'.repeat(64));
  assert.equal(refused.status, 1, refused.out);
  assert.doesNotMatch(refused.out, /were renamed|Upgrade totals:/);
  assert.ok(fs.existsSync(p.file('.claude/commands/plan.md')));
  const applied = p.current('patch', '--expect', preview.token);
  assert.equal(applied.status, 0, applied.out);
  assert.equal(totals(applied.out), totals(preview.out));
  for (const { out } of [preview, applied]) {
    for (const kind of ['Renamed', 'Merged', 'Updated 6\\.0\\.0 → 7\\.0\\.0', 'Added', 'Removed', 'Kept'])
      assert.equal((out.match(new RegExp(`${kind} \\(\\d+ `, 'g')) || []).length, 1, out);
    assert.match(out, /\/plan → \/nitm:plan \(Claude Code, GitHub Copilot, OpenCode\), \/nitm-plan \(Cursor\), \$nitm-plan \(Codex\)/);
    assert.match(out, /debugger → systematic-debugging/);
    assert.match(out, /requesting-code-review → code-review/);
    assert.match(out, /adds \d+ \/nitm: commands to \.opencode\/opencode\.jsonc; your other settings stay/);
    assert.match(out, /Only files you never changed are removed/);
    assert.match(out, /Nothing in these files changes now\. Bootstrap/);
    assert.doesNotMatch(out, /review required \(kept, differs from template\)/);
    assert.doesNotMatch(out, /Project \.claude\/commands\/plan\.md\b/);
    assert.doesNotMatch(out, /Project .*\/(?:debugger|requesting-code-review)\//);
    assert.doesNotMatch(out, /^\s+Project /m);
    assert.match(out, /this project doesn't use Playwright:\n\s+\/playwright-test \(Claude Code, Cursor, GitHub Copilot, OpenCode\)/);
    assert.equal(out.split("/playwright-test (").length - 1, 1, out);
    assert.match(out, /Factory no longer needs a copy:\n\s+\.agents\/skills\/factory\/bundled\//);
    assert.match(out.match(/Factory no longer needs a copy:\n((?: {6}[^\n]+\n)+)/)?.[1] || '',
      /factory\/bundled\/rules-snippets\/ui-accessibility\.md/);
    assert.doesNotMatch(out, /no stack manifest found/);
    assert.match(out, /example or background file, no longer shipped:\n\s+\.agents\/skills\/systematic-debugging\//);
    assert.match(out, /retired in 7\.0\.0:[\s\S]*\.claude\/prompt-snippets\/ponytail-help\.md/);
    assert.match(out, /no longer shipped:\n\s+\S/);
    assert.match(out, /\/assign-tasks \(you changed it\) stays; the new \/nitm:assign-tasks is added next to it/);
    assert.doesNotMatch(out, /\/playwright-test →/);
    const counts = Object.fromEntries([...totals(out).matchAll(/(\d+) (renamed|merged|updated|added|removed|kept)/g)]
      .map(([, n, kind]) => [kind, Number(n)]));
    assert.equal(Object.values(counts).reduce((sum, n) => sum + n, 0), Number(totals(out).match(/: (\d+) items/)[1]));
    assert.equal(counts.kept, edited.length + 2, out);
    for (const rel of edited) assert.ok(!out.includes(rel), rel);
  }
  assert.match(verbose.out, /\.claude\/commands\/plan\.md → \.claude\/commands\/nitm\/plan\.md/);
  assert.match(verbose.out, /\.claude\/commands\/playwright-test\.md/);
  assert.ok(verbose.out.includes(customSkill));
  for (const rel of edited) assert.ok(verbose.out.includes(rel), rel);
  assert.match(preview.out, /will be renamed/);
  assert.match(applied.out, /were renamed/);
  assert.ok(fs.existsSync(p.file(current)));
  assert.match(fs.readFileSync(p.file(customCommand), 'utf8'), /Project wording/);
  assert.match(fs.readFileSync(p.file(customSkill), 'utf8'), /Project wording/);
  assert.equal(fs.existsSync(p.file('.claude/commands/nitm/playwright-test.md')), false);
});

test('an existing upgrade review and a retired command destination are not presented as new writes', (t) => {
  const f = fixture(t, [], ['6.0.0']), p = f.checkout('retired-destination', null, '6.0.0');
  p.manual();
  fs.writeFileSync(p.file('.toolkit-version'), '6.0.0\n');
  const old = '.claude/commands/plan.md';
  const next = '.claude/commands/nitm/plan.md';
  fs.appendFileSync(p.file(old), '\nOperator wording.\n');
  fs.mkdirSync(p.file('.nitm'), { recursive: true });
  fs.writeFileSync(p.file('.nitm/retired.json'), JSON.stringify({ retired: [{ path: next, reason: 'Operator choice', date: '2026-12-01' }] }));
  const receipt = p.file('.nitm/UPGRADE-REVIEW.md');
  fs.writeFileSync(receipt, 'Existing operator review.\n');
  f.prepare();
  const preview = p.current('patch', '--env', 'claude', '--dry-run');
  assert.equal(preview.status, 0, preview.out);
  const verbose = p.current('patch', '--env', 'claude', '--dry-run', '--verbose');
  assert.equal(verbose.status, 0, verbose.out);
  assert.equal(verbose.token, preview.token);
  assert.match(verbose.out, /\.claude\/commands\/plan\.md\n/);
  const applied = p.current('patch', '--env', 'claude', '--expect', preview.token);
  assert.equal(applied.status, 0, applied.out);
  for (const { out } of [preview, verbose, applied]) {
    assert.match(out, /Kept \(\d+ files?\)[^\n]*Bootstrap can review the files listed here; the existing \.nitm\/UPGRADE-REVIEW\.md stays unchanged\./);
    assert.doesNotMatch(out, /now \/nitm:plan|the new \/nitm:plan is added|\/plan →/);
  }
  assert.equal(fs.existsSync(p.file(next)), false);
  assert.equal(fs.readFileSync(receipt, 'utf8'), 'Existing operator review.\n');
});

test('an earlier upgrade leaves a roadmap conflict to bootstrap without failing the patch', async (t) => {
  const f = fixture(t, [], ['6.0.0']), p = f.checkout('roadmap-conflict', null, '6.0.0');
  p.manual();
  fs.writeFileSync(p.file('.toolkit-version'), '6.0.0\n');
  const roadmap = p.file('docs/roadmap.md');
  const markdown = '# Handwritten roadmap\n';
  fs.writeFileSync(roadmap, markdown);
  f.prepare();
  const hook = path.join(f.dir, 'roadmap.cjs');
  fs.writeFileSync(hook, `
    const engine = require(${JSON.stringify(path.join(f.dir, 'v7/bin/engine.js'))});
    engine.resolveEngine = () => ({status:'verified', target:'test', sha256:'test', sourceRevision:'test'});
    engine.installedPlan = () => null;
    engine.runEngine = () => ({status:3, stdout:'{"status":"conflict","wrote":[]}'});
  `);
  const run = (...args) => p.interrupted({ NODE_OPTIONS: `--require=${hook}` }, 'patch', '--env', 'codex', ...args);
  const preview = run('--dry-run');
  await t.test('preview is successful and gives the apply command', () => {
    assert.equal(preview.status, 0, preview.out);
    assert.match(preview.out, /patch --expect <token>.*Bootstrap resolves the roadmap/i);
    assert.equal(fs.readFileSync(p.file('.toolkit-version'), 'utf8'), '6.0.0\n');
  });
  await t.test('apply is successful and gives the harness bootstrap command', () => {
    assert.ok(preview.token, preview.out);
    assert.equal(run('--expect', '0'.repeat(64)).status, 1);
    const result = run('--expect', preview.token);
    assert.equal(result.status, 0, result.out);
    assert.match(result.out, /Upgrade applied\. The roadmap decision is still pending\./);
    assert.equal(fs.readFileSync(p.file('.toolkit-version'), 'utf8').trim(), require('../package.json').version);
    assert.equal(fs.readFileSync(roadmap, 'utf8'), markdown);
  });
});

test('an earlier upgrade reports relevant destinations, groups kept skills and leaves an exact undo receipt', (t) => {
  const f = fixture(t, [], ['3.0.0']), p = f.checkout('standalone-review', null, '3.0.0');
  p.manual();
  fs.writeFileSync(p.file('.toolkit-version'), '3.0.0\n');
  const manifest = p.file('.nitm/manifest.json');
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  fs.writeFileSync(manifest, '{"files":{},"operator":{"custom":"keep"}}\n');
  fs.appendFileSync(p.file('.claude/commands/playwright-test.md'), '\ncustom no-Playwright checks\n');
  fs.appendFileSync(p.file('.opencode/commands/playwright-test.md'), '\ncustom no-Playwright checks\n');
  const companion = '.agents/skills/local-skill/references/details.md';
  fs.mkdirSync(path.dirname(p.file(companion)), { recursive: true });
  fs.writeFileSync(p.file(companion), 'my detailed guidance\n');
  fs.writeFileSync(p.file('.agents/skills/local-skill/SKILL.md'), 'my skill\n');
  f.prepare();
  const preview = p.current('patch', '--dry-run');
  assert.equal(preview.status, 0, preview.out);
  assert.match(preview.out, /playwright-test\.md[^\n]*not installed[^\n]*this project doesn't use Playwright/i);
  assert.doesNotMatch(preview.out, /now \/nitm:playwright-test/);
  assert.match(preview.out, /Kept user-owned skill: .*local-skill\/SKILL\.md.*1 companion file/);
  assert.ok(!preview.out.includes(companion), preview.out);
  const full = p.current('patch', '--dry-run', '--verbose');
  assert.equal(full.token, preview.token);
  assert.ok(full.out.includes(companion), full.out);
  const applied = p.current('patch', '--expect', preview.token);
  assert.equal(applied.status, 0, applied.out);
  assert.match(applied.out, /Upgrade applied\.[\s\S]*^Read and follow \.nitm\/BOOTSTRAP\.md/m);
  assert.doesNotMatch(applied.out, /roadmap decision/);
  const backup = applied.out.match(/Restorable backup: (.+)/)?.[1];
  assert.ok(backup, applied.out);
  const report = fs.readFileSync(p.file('.nitm/UPGRADE-REVIEW.md'), 'utf8');
  assert.ok(!report.includes(p.home), report);
  assert.ok(report.includes(`~/${path.relative(p.home, backup).split(path.sep).join('/')}`), report);
  assert.ok(report.includes(companion), report);
  assert.match(report, /carry the user's changes[\s\S]*only with the user's approval/i);
  assert.match(report, /"newPath": "\.claude\/commands\/nitm\/playwright-test\.md"/);
  assert.match(report, /"newEntry": "nitm:playwright-test"/);
  assert.ok(fs.existsSync(path.join(backup, 'restore.json')));
  const undo = p.current('undo-config', backup);
  assert.equal(undo.status, 0, undo.out);
  const legacyConfig = fs.readFileSync(p.file('.opencode/opencode.json'), 'utf8');
  assert.match(legacyConfig, /"plugins": \[/, 'exact 3.0.0 config gains missing shipped settings');
  assert.match(legacyConfig, /"skills": \{\s*"paths"/, 'existing settings stay');
  const first = fs.readFileSync(manifest, 'utf8'), mtime = fs.statSync(manifest).mtimeMs;
  const again = p.current('patch', '--dry-run');
  assert.equal(again.status, 0, again.out);
  assert.doesNotMatch(again.out, /\d+\. \.nitm\/manifest\.json/);
  const repeated = p.current('patch', '--expect', again.token);
  assert.equal(repeated.status, 0, repeated.out);
  assert.equal(fs.readFileSync(manifest, 'utf8'), first);
  assert.equal(fs.statSync(manifest).mtimeMs, mtime);
});

test('obsolete customized files are counted as kept separately from reviews', (t) => {
  const f = fixture(t, [], ['3.0.0']), p = f.checkout('separate-count', null, '3.0.0');
  p.manual();
  fs.writeFileSync(p.file('.toolkit-version'), '3.0.0\n');
  fs.appendFileSync(p.file('.claude/agents/admin-portal.md'), '\ncustom obsolete\n');
  f.prepare();
  const result = p.current('patch', '--dry-run');
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Kept \(1 file\)[\s\S]*\.claude\/agents\/admin-portal\.md/);
  assert.doesNotMatch(result.out, /Project \.claude\/agents\/admin-portal\.md/);
});

test('unrecognized earlier bootstrap is named, backed up, and kept', (t) => {
  const f = fixture(t, [], ['3.0.0']), p = f.checkout('unknown-handoff', null, '3.0.0');
  p.manual();
  fs.writeFileSync(p.file('.toolkit-version'), '3.0.0\n');
  fs.mkdirSync(path.dirname(p.file('.nitm/BOOTSTRAP.md')), { recursive: true });
  fs.writeFileSync(p.file('.nitm/BOOTSTRAP.md'), 'unrecognized custom handoff\n');
  f.prepare();
  const preview = p.current('patch', '--dry-run');
  assert.equal(preview.status, 0, preview.out);
  assert.match(preview.out, /BOOTSTRAP\.md.*(?:unrecognized|unknown).*backup/i);
  const applied = p.current('patch', '--expect', preview.token);
  assert.equal(applied.status, 0, applied.out);
  const backup = applied.out.match(/Restorable backup: ([^\r\n\x1b]+)/)[1].trim();
  assert.equal(fs.readFileSync(path.join(backup, 'project/.nitm/BOOTSTRAP.md'), 'utf8'), 'unrecognized custom handoff\n');
  assert.equal(fs.readFileSync(p.file('.nitm/BOOTSTRAP.md'), 'utf8'), 'unrecognized custom handoff\n');
});

test('old Factory jobs notice appears only when jobs exist, including closed jobs', (t) => {
  const f = fixture(t, [], ['3.0.0']), p = f.checkout('jobs-notice', null, '3.0.0');
  p.manual();
  fs.writeFileSync(p.file('.toolkit-version'), '3.0.0\n');
  f.prepare();
  let result = p.current('patch', '--dry-run');
  assert.equal(result.status, 0, result.out);
  assert.doesNotMatch(result.out, /Old Factory jobs stay/);
  fs.mkdirSync(p.file('factory/jobs/001-closed'), { recursive: true });
  fs.writeFileSync(p.file('factory/jobs/001-closed/job.json'), '{"status":"merged"}');
  result = p.current('patch', '--dry-run');
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Old Factory jobs stay/);
  assert.doesNotMatch(result.out, /Open or unverified Factory job: factory\/jobs\/001-closed/);
});

test('undo records executable mode for removed project files', { skip: process.platform === 'win32' && 'Windows does not preserve Unix executable mode bits' }, (t) => {
  const f = fixture(t, [], ['3.0.0']), p = f.checkout('project-mode', null, '3.0.0');
  p.manual();
  fs.writeFileSync(p.file('.toolkit-version'), '3.0.0\n');
  const key = '.agents/skills/writing-skills/render-graphs.js';
  fs.chmodSync(p.file(key), 0o755);
  f.prepare();
  const preview = p.current('patch', '--dry-run');
  const result = p.current('patch', '--expect', preview.token);
  assert.equal(result.status, 0, result.out);
  const backup = result.out.match(/Restorable backup: ([^\r\n\x1b]+)/)[1].trim();
  const index = JSON.parse(fs.readFileSync(path.join(backup, 'restore.json')));
  const entry = index.files.project.find((w) => w.path === key);
  assert.equal(entry.beforeMode, 0o755);
  fs.copyFileSync(path.join(backup, 'project', key), p.file(key));
  fs.chmodSync(p.file(key), entry.beforeMode);
  assert.equal(fs.statSync(p.file(key)).mode & 0o777, 0o755);
});

test('global customized file is named once in the short migration preview', live, (t) => {
  const f = fixture(t), p = f.checkout('global-custom');
  p.install('global');
  f.prepare();
  const file = path.join(p.home, '.config/opencode/skills/acli/SKILL.md');
  fs.appendFileSync(file, '\nmy global customization\n');
  const preview = p.current('patch', '--dry-run');
  assert.equal(preview.status, 0, preview.out);
  assert.equal(preview.out.split('skills/acli').length - 1, 1, preview.out);
});

test('kept skill names are escaped in the terminal preview', (t) => {
  const f = fixture(t, [], ['3.0.0']), p = f.checkout('unsafe-name', null, '3.0.0');
  p.manual();
  fs.writeFileSync(p.file('.toolkit-version'), '3.0.0\n');
  const name = process.platform === 'win32' ? 'user-\u202e' : 'user-\x1b[31m-\u202e';
  fs.mkdirSync(p.file(`.agents/skills/${name}`), { recursive: true });
  fs.writeFileSync(p.file(`.agents/skills/${name}/SKILL.md`), 'user skill');
  f.prepare();
  const preview = p.current('patch', '--dry-run');
  assert.equal(preview.status, 0, preview.out);
  assert.ok(!preview.out.includes(name), 'raw terminal controls must not be printed');
  assert.match(preview.out, process.platform === 'win32' ? /user-\\u202e/ : /user-\\u001b\[31m-\\u202e/);
});
