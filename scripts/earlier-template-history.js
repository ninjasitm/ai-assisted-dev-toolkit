'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const name = 'nitm-ai-dev-toolkit';
const registry = 'https://registry.npmjs.org';
const harnesses = {
  claude: ['Claude Code', '/bootstrap (Claude Code command in .claude/commands/)'],
  codex: ['OpenAI Codex', 'read and follow .nitm/BOOTSTRAP.md'],
  copilot: ['GitHub Copilot', '/bootstrap (Copilot prompt in .github/prompts/bootstrap.prompt.md)'],
  cursor: ['Cursor', '/bootstrap (Cursor command in .cursor/commands/)'],
  opencode: ['OpenCode', 'the bootstrap command in .opencode/commands/'],
};

// Earlier installers used these two fixed prefixes around the archived snippet.
function header(env, old) {
  if (env) {
    const [tool, command] = harnesses[env];
    return [`# Bootstrap handoff — environment: ${tool}`, '', `${old ? 'Run the bootstrap via' : 'Bootstrap entry point'}: ${command}`, '',
      'Then ask your AI agent to run the full bootstrap flow (procedure below). Key steps:',
      '1. Replace all `{{PLACEHOLDER}}` values in the AI instruction files.',
      `2. Calibrate each agent's tools for ${tool} (see the Agent Tool & Permission Calibration section).`,
      `3. Verify with \`npx ${name} doctor --env ${env}\`.`, '', 'The full bootstrap procedure follows.'].join('\n');
  }
  return ['# Bootstrap handoff', '',
    'Your AI agent should run the full bootstrap flow (the complete procedure is below). Key steps:',
    '1. Replace all `{{PLACEHOLDER}}` values in the AI instruction files.',
    "2. Calibrate each agent's tools for your environment (see the Agent Tool & Permission Calibration section).",
    `3. Verify with \`npx ${name} doctor\`.`, '',
    ...(old ? ['The `/bootstrap` command auto-detects your harness (Claude Code, GitHub Copilot, Cursor, or OpenCode),',
      'so you do not need to specify it — just run `/bootstrap` from whatever environment you are in.'] :
    ['The default scaffold includes Claude Code, OpenAI Codex, GitHub Copilot, Cursor, and OpenCode.',
    'Ask your AI agent to read and follow `.nitm/BOOTSTRAP.md`.',
    'Claude Code, GitHub Copilot, Cursor, and OpenCode also have harness-specific bootstrap commands.',
    'For OpenAI Codex, use the handoff file directly; no native `/bootstrap` command is provided.']),
    '', 'The full bootstrap procedure follows.'].join('\n');
}

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const oldVersion = (v) => /^[0-6]\.\d+\.\d+(?:-[\w.-]+)?$/.test(v);
function earlierSnapshot(archive, tag) {
  const members = JSON.parse(execFileSync('python3', [path.join(__dirname, 'read-template-archive.py'), archive], { maxBuffer: 8 * 1024 * 1024 }));
  const pkg = tag ? { version: tag } : JSON.parse(members['package/package.json'][1]);
  if (!oldVersion(pkg.version) || (!tag && pkg.name !== name)) throw new Error('Not an earlier toolkit release.');
  const inventory = pkg.version === '6.0.0' && JSON.parse(members['package/bin/global-inventory.json'][1]);
  const data = new Map();
  const add = (key, hash) => {
    if (!data.has(key)) data.set(key, new Set());
    data.get(key).add(hash);
  };
  for (const [member, [hash, body]] of Object.entries(members)) {
    const match = /^package\/src\/(repo|monorepo)\/(.+)$/.exec(member);
    if (!match) continue;
    const [, type, rel] = match;
    add(rel.replace(/(^|\/)_gitignore$/, '$1.gitignore'), hash);
    if (!tag && rel === '.claude/prompt-snippets/bootstrap.md') {
      const old = /^3\.0\.(?:1[5-9]|2[0-2])(?:-|$)/.test(pkg.version);
      for (const env of [undefined, ...Object.keys(harnesses).filter((h) => !old || h !== 'codex')])
        add('.nitm/BOOTSTRAP.md', digest(`${header(env, old)}\n\n${body}`));
    }
    if (!inventory || type !== 'repo') continue;
    const skill = /^\.agents\/(skills\/([^/]+)\/.+)$/.exec(rel);
    const config = /^\.opencode\/((agents|commands|rules)\/([^/]+)\.md)$/.exec(rel);
    if (skill && inventory.skills.global.includes(skill[2])) add(`global:${skill[1]}`, hash);
    if (config && inventory.settings.global[config[2]]?.includes(config[3])) add(`global:${config[1]}`, hash);
  }
  if (!data.size) throw new Error(`No archived templates for ${pkg.version}.`);
  return [pkg.version, data];
}

function encode(snapshots, published) {
  const releases = new Map(snapshots);
  for (const version of published)
    if (!releases.get(version)?.size) throw new Error(`Earlier template history missing published release ${version}.`);
  const files = new Map(), origins = new Map();
  for (const [version, data] of releases) for (const [key, hashes] of data) {
    if (!files.has(key)) files.set(key, new Set());
    for (const hash of hashes) {
      files.get(key).add(hash);
      if (!key.endsWith('/SKILL.md')) continue;
      const id = `${key}:${hash}`;
      origins.set(id, origins.has(id) ? null : version);
    }
  }
  return gzipSync(JSON.stringify({ versions: [...releases.keys()], files: Object.fromEntries(
    [...files].sort(([a], [b]) => a.localeCompare(b)).map(([key, hashes]) => [key, [...hashes].sort()])),
  origins: Object.fromEntries([...origins].filter(([, version]) => version)) }), { level: 9 });
}

const repo = path.resolve(__dirname, '..');
function gitTags() {
  try {
    return execFileSync('git', ['tag', '--list'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n').filter(Boolean);
  } catch (error) {
    throw new Error(`Cannot read toolkit repository tags in ${repo}; run from a toolkit Git checkout.`, { cause: error });
  }
}
function build(dir) {
  const tags = gitTags();
  const npm = (...args) => JSON.parse(execFileSync('npm', [...args, '--registry', registry, '--json']));
  const versions = npm('view', name, 'versions').filter(oldVersion).sort();
  if (!versions.includes('6.0.0')) throw new Error('The earlier catalogue must include 6.0.0.');
  const snapshots = versions.map((v) => {
    const [packed] = npm('pack', `${name}@${v}`, '--ignore-scripts', '--pack-destination', dir);
    const data = earlierSnapshot(path.join(dir, packed.filename));
    if (data[0] !== v) throw new Error(`Packed wrong earlier version: ${v}`);
    return data;
  });
  for (const tag of tags.filter(oldVersion)) {
    if (versions.includes(tag)) continue;
    const archive = path.join(dir, `${tag}.tar`);
    execFileSync('git', ['-c', 'core.autocrlf=false', 'archive', '--prefix=package/', `--output=${archive}`, `refs/tags/${tag}`, 'src'], { cwd: repo });
    snapshots.push(earlierSnapshot(archive, tag));
    fs.unlinkSync(archive);
  }
  return encode(snapshots, versions);
}

if (require.main === module) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-earlier-catalogue-'));
  try { process.stdout.write(build(dir)); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
module.exports = { earlierSnapshot, encode, gitTags };
