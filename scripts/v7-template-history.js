'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const cli = require('../bin/cli.js');
const { packaged } = require('../bin/global.js');
const commands = require('../bin/opencode-commands.js');
const { name, version } = require('../package.json');
const entry = 'package/bin/template-history.json';
const registry = 'https://registry.npmjs.org';
const tar = (...args) => execFileSync('tar', args, { maxBuffer: 32 * 1024 * 1024 });
const scratch = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-template-history-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

// Extract only our freshly packed draft. Published archives are read by exact member, not unpacked or run.
function snapshot(archive) {
  return scratch((dir) => {
    // Select exact members from the freshly packed draft; BSD tar has no --wildcards.
    const members = tar('-tzf', archive).toString('utf8').split(/\r?\n/)
      .filter((name) => name === 'package/package.json' || name.startsWith('package/src/'));
    if (!members.includes('package/package.json')) throw new Error('Packed package.json is missing.');
    const list = path.join(dir, 'members');
    fs.writeFileSync(list, members.join('\n') + '\n', { mode: 0o600 });
    tar('-xzf', archive, '-C', dir, '-T', list);
    const src = path.join(dir, 'package/src'), catalog = new Map();
    const add = (key, bytes) => {
      if (!catalog.has(key)) catalog.set(key, new Set());
      catalog.get(key).add(createHash('sha256').update(bytes).digest('hex'));
    };
    for (const type of ['repo', 'monorepo']) {
      const base = path.join(src, type);
      for (const rel of cli.templateFiles(type, src))
        add(cli.installName(rel).split(path.sep).join('/'), fs.readFileSync(path.join(base, rel)));
      const body = fs.readFileSync(path.join(base, '.claude/prompt-snippets/bootstrap.md'), 'utf8');
      for (const env of [undefined, ...Object.keys(cli.ENV_DIRS)])
        add('.nitm/BOOTSTRAP.md', `${cli.envHeader(type, env)}\n\n${body}`);
      for (const [name, raw] of Object.entries(commands.sourceValues(type, base))) {
        add(`config-command:project:${name}`, raw);
        add(`config-command:project:${name}`, JSON.stringify(JSON.parse(raw)));
      }
    }
    const repo = commands.sourceValues('repo', path.join(src, 'repo'));
    for (const [name, value] of Object.entries(commands.entries('global', 'repo', repo)))
      add(`config-command:global:${name}`, JSON.stringify(value));
    for (const [unit, data] of Object.entries(packaged(path.join(src, 'repo'))))
      for (const [file, bytes] of Object.entries(data.files))
        add(`global:${unit}${file ? '/' + file : ''}`, bytes);
    const { version: packed } = JSON.parse(fs.readFileSync(path.join(dir, 'package/package.json')));
    return { [packed]: Object.fromEntries([...catalog.keys()].sort().map((key) => [key, [...catalog.get(key)].sort()])) };
  });
}

function check(history, versions) {
  for (const v of versions)
    if (!Object.hasOwn(history, v) || !Object.keys(history[v] || {}).length) throw new Error(`Template history missing ${v}`);
}

function readRelease(archive, version) {
  const history = JSON.parse(tar('-xOzf', archive, entry));
  check(history, [version]);
  return history[version];
}

async function build(archive) {
  const response = await fetch(`${registry}/${name}`, { headers: { Accept: 'application/vnd.npm.install-v1+json' } });
  if (!response.ok && response.status !== 404) throw new Error(`Release history registry: ${response.status}`);
  const published = response.ok ? Object.keys((await response.json()).versions) : [];
  const earlier = published.filter((v) => /^7\.\d+\.\d+(?:-[\w.-]+)?$/.test(v) && cli.compareVersions(v, version) < 0).sort(cli.compareVersions);
  const history = {};
  scratch((dir) => {
    for (const v of earlier) {
      const [packed] = JSON.parse(execFileSync('npm', ['pack', `${name}@${v}`, '--ignore-scripts', '--json',
        '--prefer-online', '--registry', registry, '--pack-destination', dir], { encoding: 'utf8' }));
      history[v] = readRelease(path.join(dir, packed.filename), v);
    }
  });
  Object.assign(history, snapshot(archive));
  check(history, [...earlier, version]);
  process.stdout.write(JSON.stringify(history) + '\n');
}

if (require.main === module) build(process.argv[2]).catch((e) => { console.error(e.message); process.exitCode = 1; });
module.exports = { snapshot, check, readRelease };
