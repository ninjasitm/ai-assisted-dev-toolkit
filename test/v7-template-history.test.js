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
const { hostCommand } = require('../bin/host-command.js');
const toolStub = require('./helpers/tool-stub.js');

const root = path.resolve(__dirname, '..');
const sha = (text) => createHash('sha256').update(text).digest('hex');
const historyFile = 'bin/template-history.json';

test('release history rejects a missing earlier version', () => {
  const { check } = require('../scripts/v7-template-history.js');
  assert.throws(() => check({ '7.0.1': { 'AGENTS.md': [sha('content')] } }, ['7.0.0', '7.0.1']), /missing.*7\.0\.0/i);
});

test('packed v7 history updates project and rendered global files without trusting manifests', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-v7-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkg = path.join(dir, 'package');
  fs.mkdirSync(pkg);
  for (const name of ['bin', 'src', 'package.json']) fs.cpSync(path.join(root, name), path.join(pkg, name), { recursive: true });
  const manifest = path.join(pkg, 'package.json');
  const metadata = JSON.parse(fs.readFileSync(manifest));
  const setVersion = (version) => fs.writeFileSync(manifest, JSON.stringify({ ...metadata, version }));
  const run = (exe, args) => {
    const opts = { cwd: pkg, encoding: 'utf8' };
    return (exe === 'npm' ? execFileSync(...hostCommand(exe, args, opts)) : execFileSync(exe, args, opts)).trim();
  };
  setVersion('7.0.0');
  const integrity = path.join(pkg, 'bin/skill-integrity.manifest.json');
  const snapshot = () => {
    const candidate = path.join(dir, 'integrity.json');
    run(process.execPath, ['bin/skill-integrity.js', 'snapshot', candidate]);
    fs.copyFileSync(candidate, integrity);
    fs.unlinkSync(candidate);
  };
  snapshot();
  const archive = path.join(dir, run('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', dir]));
  const { snapshot: catalogue, readRelease } = require('../scripts/v7-template-history.js');
  const history = catalogue(archive);
  const { entries, values } = require('../bin/opencode-commands.js');
  assert.ok(history['7.0.0']['config-command:project:nitm:plan'].includes(sha(JSON.stringify(entries('project')['nitm:plan']))));
  assert.ok(history['7.0.0']['config-command:global:nitm:factory'].includes(sha(JSON.stringify(entries('global')['nitm:factory']))));
  fs.writeFileSync(path.join(pkg, historyFile), JSON.stringify(history));
  const finalDir = fs.mkdtempSync(path.join(dir, 'published-'));
  const published = path.join(finalDir, run('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', finalDir]));
  assert.deepEqual(readRelease(published, '7.0.0'), history['7.0.0']);
  assert.throws(() => readRelease(published, '7.0.1'), /missing.*7\.0\.1/i);
  toolStub(dir, 'opencode', "console.log('2.4.3');");
  const install = (name, mode) => {
    const cwd = path.join(dir, name), home = path.join(cwd, 'home');
    fs.mkdirSync(path.join(home, '.config'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
    if (mode === 'global') {
      fs.mkdirSync(path.join(cwd, '.nitm'));
      fs.writeFileSync(path.join(cwd, '.nitm/retired.json'), '{"trackers":[]}');
    }
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [path.join(pkg, 'bin/cli.js'), ...args], { cwd, encoding: 'utf8', env: {
        ...process.env, HOME: home, USERPROFILE: home, PATH: `${dir}${path.delimiter}${process.env.PATH}`,
        ...Object.fromEntries(['CONFIG', 'CACHE', 'DATA', 'STATE', 'RUNTIME'].map((k) => [`XDG_${k}_${k === 'RUNTIME' ? 'DIR' : 'HOME'}`, path.join(home, `.${k.toLowerCase()}`)])),
      } });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return r.stdout + r.stderr;
    };
    const apply = (...args) => {
      const preview = cli(...args, '--dry-run');
      cli(...args, '--expect', preview.match(/Review token: ([a-f0-9]{64})/)[1]);
      return preview;
    };
    const args = mode === 'global' ? ['install', '--only', 'opencode', '--env', 'opencode', '--mode', mode] : ['install'];
    if (mode === 'global') apply(...args); else cli(...args);
    return { cwd, home, cli, apply, file: (rel) => path.join(cwd, rel) };
  };
  const project = install('project', 'project'), global = install('global', 'global');
  const custom = install('custom', 'project'), forged = install('forged', 'project');
  const command = path.join(global.home, '.config/opencode/nitm/commands/implement.md');
  const handoff = '.nitm/BOOTSTRAP.md';
  const configPath = '.opencode/opencode.jsonc';
  const commandConfig = path.join(pkg, 'src/repo', configPath);
  const changedDescription = 'An updated plan command description';
  const oldDescription = entries('project')['nitm:plan'].description;
  const customConfig = custom.file(configPath);
  fs.writeFileSync(customConfig, fs.readFileSync(customConfig, 'utf8').replace(oldDescription, 'Operator plan description'));
  const before = [fs.readFileSync(project.file(handoff), 'utf8'), fs.readFileSync(global.file(handoff), 'utf8'), fs.readFileSync(command, 'utf8')];
  fs.appendFileSync(custom.file('AGENTS.md'), '\ncustom instructions\n');
  const forgedBytes = 'fake historical template';
  fs.writeFileSync(forged.file('AGENTS.md'), forgedBytes);
  const record = JSON.parse(fs.readFileSync(forged.file('.nitm/manifest.json')));
  record.files['AGENTS.md'] = sha(forgedBytes);
  fs.writeFileSync(forged.file('.nitm/manifest.json'), JSON.stringify(record));
  setVersion('7.0.1');
  fs.writeFileSync(commandConfig, fs.readFileSync(commandConfig, 'utf8').replace(oldDescription, changedDescription));
  for (const rel of ['AGENTS.md', '.agents/skills/gh-cli/SKILL.md', '.claude/prompt-snippets/bootstrap.md', '.claude/prompt-snippets/implement.md'])
    fs.appendFileSync(path.join(pkg, 'src/repo', rel), '\nNew release text.\n');
  snapshot();
  const patch = ['patch'];
  assert.match(project.apply(...patch), /0 need review/);
  assert.match(values(fs.readFileSync(project.file(configPath), 'utf8'))['nitm:plan'], /updated plan command description/);
  assert.match(fs.readFileSync(project.file('AGENTS.md'), 'utf8'), /New release text/);
  assert.match(fs.readFileSync(project.file('.agents/skills/gh-cli/SKILL.md'), 'utf8'), /New release text/);
  const globalPreview = global.apply(...patch, '--env', 'opencode', '--global-update');
  assert.doesNotMatch(globalPreview, /held for review|review required|customized or unowned; kept/);
  for (const [i, file] of [project.file(handoff), global.file(handoff), command].entries()) {
    const after = fs.readFileSync(file, 'utf8');
    assert.notEqual(after, before[i]);
    assert.match(after, /New release text/);
  }
  for (const p of [custom, forged]) {
    const file = p.file('AGENTS.md'), bytes = fs.readFileSync(file, 'utf8');
    assert.match(p.apply(...patch), p === custom ? /2 need review/ : /1 need review/);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  }
  assert.match(values(fs.readFileSync(customConfig, 'utf8'))['nitm:plan'], /Operator plan description/);
});

test('the release workflow never empties the history file while the script that reads it starts', () => {
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8');
  const line = workflow.split('\n').find((l) => l.includes('scripts/v7-template-history.js'));
  assert.ok(line);
  assert.doesNotMatch(line, />\s*bin\/template-history\.json/);
  assert.match(workflow, /mv "\$draft\/template-history\.json" bin\/template-history\.json/);
});
