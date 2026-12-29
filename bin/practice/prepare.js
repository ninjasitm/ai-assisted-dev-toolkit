'use strict';
// Makes a practice folder ready: the toolkit's files beside those of the level, and a repository with one commit.
// Files come only from the toolkit's own templates, never from a project of the user.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const profile = require('./profile');
const repository = require('./git');

const FOLDERS = ['.claude/prompt-snippets', '.claude/rules-snippets', '.claude/agents-snippets', 'templates'];
const MAX_FILES = 2000;
const MAX_FILE = 1 << 20;

const AGENTS = `# Order practice

A small practice project in JavaScript, with no packages to install.

| Task | Command |
| --- | --- |
| Test | \`node --test test.js\` |

There is no setup, dev server, lint or build command.
`;
const FACTORY = `# Factory

## Project settings

| Setting | Value |
| --- | --- |
| DEFAULT_BRANCH | main |
| FACTORY_PORT_BASE | 5100 |
| APPROVAL_MODE | human |
| FACTORY_REVIEW_LENSES | code, security |
| FACTORY_FEATURE_PATHS | docs/features |
| MERGE_MODE | local |
`;

// The template files of one folder, read before anything is written: { path: bytes }.
function collect(toolkit, folder, out) {
  const walk = (rel) => {
    const from = path.join(toolkit, rel);
    const s = fs.lstatSync(from);
    if (s.isSymbolicLink()) throw new Error(`refused link in the toolkit: ${rel}`);
    if (s.isDirectory()) return fs.readdirSync(from).sort().forEach((n) => walk(`${rel}/${n}`));
    if (!s.isFile() || s.size > MAX_FILE) throw new Error(`refused entry in the toolkit: ${rel}`);
    if (path.basename(rel).startsWith('.env')) return undefined;
    const fd = fs.openSync(from, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { out[rel] = fs.readFileSync(fd); } finally { fs.closeSync(fd); }
    if (Object.keys(out).length > MAX_FILES) throw new Error('refused: the toolkit has too many files');
    return undefined;
  };
  walk(folder);
}

/**
 * practice: the exercise's folder with nothing in it but the level's files. toolkit: the folder of templates (src/repo).
 * skills: names. On any failure the folder is put back as it was.
 */
function prepare({ practice, toolkit, skills = [] }) {
  if (path.resolve(practice) !== practice || fs.realpathSync(practice) !== practice || !fs.lstatSync(practice).isDirectory()) throw new Error('refused: the practice folder is reached through a link');
  profile.assertNoLinks(practice);
  const level = fs.readdirSync(practice);
  if (level.some((n) => n.startsWith('.') || ['AGENTS.md', 'factory', 'templates'].includes(n))) throw new Error('refused: the practice folder is already prepared or not new');
  const top = fs.realpathSync(toolkit);
  const inside = (a, b) => !path.relative(a, b).startsWith('..');
  if (inside(top, practice) || inside(practice, top)) throw new Error('refused: the practice folder and the toolkit overlap');
  const files = {};
  for (const f of FOLDERS) collect(top, f, files);
  for (const s of skills) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(s)) throw new Error('refused: not the name of a skill');
    collect(top, `.agents/skills/${s}`, files);
  }
  const digests = Object.fromEntries(Object.entries(files).map(([f, b]) => [f, crypto.createHash('sha256').update(b).digest('hex')]));
  Object.assign(files, { 'AGENTS.md': AGENTS, 'factory/README.md': FACTORY, 'factory/.gitignore': 'jobs/\narchive/\n', '.nitm/manifest.json': `${JSON.stringify({ files: digests }, null, 2)}\n` });
  const made = [...new Set(Object.keys(files).map((f) => f.split('/')[0])), '.git'];
  try {
    for (const [f, data] of Object.entries(files)) {
      const to = path.join(practice, f);
      fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
      fs.writeFileSync(to, data, { flag: 'wx', mode: 0o600 });
    }
    profile.assertNoLinks(practice);
    repository.createRepository(practice);
    repository.assertRepository(practice);
  } catch (e) {
    for (const n of made) fs.rmSync(path.join(practice, n), { recursive: true, force: true }); // none was there before
    throw e;
  }
}

module.exports = { prepare };
