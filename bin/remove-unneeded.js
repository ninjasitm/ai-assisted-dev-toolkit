'use strict';

// Removing the toolkit files a project doesn't need: what may go, and taking it away. It is planned across
// every harness, whatever the selection says, so no wrapper is left without its snippet. A unit (one skill
// folder, one file name in every harness and app, or one MCP file) goes only as a whole, and only when each
// of its files is byte for byte a template of this package: the project's manifest vouches for nothing. An
// edited, linked or added file keeps all of it, as does anything below a link, a mount or another repository.
// Nothing is retired, staged or committed, and global installs, AGENTS.md and the manifest are never written.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const relevance = require('./relevance.js');
const { createReader } = require('./doctor-reader.js');
const { ownPaths } = require('./project-path.js');
const { isShippedTemplate } = require('./template-origin.js');
// Lazy: cli.js loads this module for its command.
const cli = () => require('./cli.js');

const PKG_ROOT = path.join(__dirname, '..');
// The guides of hosts that also carry pull requests.
const HOSTED = ['tracker:github', 'tracker:gitlab', 'tracker:bitbucket'];
const SKILL_RE = /^\.agents\/skills\/[^/]+\//;
const MAX_LIST = 2000; // the facts contract's
const MAX_ENTRIES = 2000;
const MAX_INDEX = 64 << 20;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const toKey = (rel) => rel.split(path.sep).join('/');
const full = (root, key) => path.join(root, ...key.split('/'));
const lstat = (file) => { try { return fs.lstatSync(file); } catch (_) { return null; } };
// A path the engine accepts.
const sendable = (key) => Buffer.byteLength(key) <= 1024 && !/[\\\0\r\n]/.test(key);

// Every unit of both templates, with the content each of its paths ships with.
function catalogue() {
  const units = new Map();
  for (const type of ['repo', 'monorepo']) {
    for (const rel of cli().templateFiles(type)) {
      const key = toKey(cli().installName(rel));
      const skill = SKILL_RE.exec(key);
      const topic = relevance.topicOf(skill ? `${skill[0]}SKILL.md` : key);
      if (!topic) continue;
      const stem = !skill && topic !== 'mcp' ? path.posix.basename(key).split('.')[0] : null;
      const id = skill ? skill[0] : stem || key;
      if (!units.has(id)) units.set(id, { topic, skill: skill ? skill[0].slice(0, -1) : null, stem, files: new Map() });
      const { files } = units.get(id);
      if (!files.has(key)) files.set(key, new Set());
      files.get(key).add(sha256(fs.readFileSync(path.join(PKG_ROOT, 'src', type, rel))));
    }
  }
  return [...units.values()];
}

const id = (file) => { try { const s = fs.statSync(file, { bigint: true }); return `${s.dev}:${s.ino}`; } catch (_) { return null; } };
// A path and every folder above it, as identities.
const chain = (file) => {
  const ids = [];
  for (let at = file; ; at = path.dirname(at)) {
    ids.push(id(at));
    if (path.dirname(at) === at) return ids;
  }
};

// The folders the tools keep their files for every project in.
function globalDirs(home) {
  const dirs = ['.claude', '.agents', '.codex', '.cursor', '.copilot'].map((dir) => path.join(home, dir));
  for (const config of [process.env.XDG_CONFIG_HOME, path.join(home, '.config')]) if (config) dirs.push(path.join(config, 'opencode'));
  return dirs;
}

// Whether global files live in this folder: the home folder or one above it, or a tool's own folder.
function holdsGlobalFiles(root) {
  const home = os.homedir();
  const mine = id(root);
  if (!home || !mine) return true;
  if (chain(home).includes(mine)) return true;
  const above = chain(root);
  return [...globalDirs(home), path.join(home, '.config')].map(id).some((found) => found && above.includes(found));
}

// Whether a file of the project is also a global one: a tool's folder, or something in it, may link there.
function globallyLinked(root) {
  const shared = new Set();
  const LINKABLE = ['skills', 'commands', 'rules', 'agents', 'prompts', 'instructions', 'plugins'];
  const inside = (dir) => { try { return fs.readdirSync(dir).slice(0, MAX_ENTRIES).map((name) => path.join(dir, name)); } catch (_) { return []; } };
  for (const dir of globalDirs(os.homedir())) {
    for (const file of [dir, ...inside(dir)]) {
      shared.add(id(file));
      if (LINKABLE.includes(path.basename(file))) for (const child of inside(file)) shared.add(id(child));
    }
  }
  shared.delete(null);
  return (key) => chain(full(root, key)).some((found) => shared.has(found));
}

// The entries of a folder reached through no link, or none.
function entries(root, key) {
  let at = root;
  for (const part of key.split('/')) {
    at = path.join(at, part);
    if (!lstat(at)?.isDirectory()) return [];
  }
  try { return fs.readdirSync(at, { withFileTypes: true }); } catch (_) { return null; }
}

// The app and package folders of a monorepo.
function appDirs(root, project) {
  const dirs = new Set(relevance.workspaceDirs(project));
  for (const parent of ['apps', 'packages']) {
    for (const entry of entries(root, parent) || []) if (entry.isDirectory()) dirs.add(`${parent}/${entry.name}`);
  }
  return [...dirs].sort();
}

// Files somebody added to a unit. A folder that can't be listed counts as one.
function added(root, unit, bases, known) {
  const found = [];
  let seen = 0;
  const walk = (dir) => {
    const list = entries(root, dir);
    if (!list || (seen += list.length) > MAX_ENTRIES) return found.push(dir);
    for (const entry of list) {
      const key = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(key);
      else if (!known.has(key)) found.push(key);
    }
    return undefined;
  };
  const folders = new Set([...unit.files.keys()].map((key) => path.posix.dirname(key)));
  for (const base of bases) {
    if (unit.skill) walk(base + unit.skill);
    if (!unit.stem) continue;
    for (const folder of folders) {
      const dir = folder === '.' ? base.slice(0, -1) : base + folder;
      if (!dir) continue;
      const list = entries(root, dir);
      if (!list) { found.push(dir); continue; }
      for (const entry of list) {
        const key = `${dir}/${entry.name}`;
        if (entry.name.split('.')[0].toLowerCase() === unit.stem && !known.has(key)) found.push(key);
      }
    }
  }
  return found;
}

// The set bits of one of Git's compressed bitmaps, and where the next thing starts.
function bitmap(data, at, limit) {
  const size = data.readUInt32BE(at);
  const words = data.readUInt32BE(at + 4);
  if (size > limit || at + 12 + words * 8 > data.length) throw new Error('bitmap');
  const set = [];
  let bit = 0;
  for (let word = 0; word < words;) {
    const rlw = data.readBigUInt64BE(at + 8 + 8 * word++);
    const run = Number((rlw >> 1n) & 0xffffffffn) * 64;
    if (rlw & 1n) for (let i = 0; i < run && bit + i < size; i++) set.push(bit + i);
    bit += run;
    for (let n = Number(rlw >> 33n); n > 0; n--, bit += 64) {
      const literal = data.readBigUInt64BE(at + 8 + 8 * word++);
      for (let i = 0; i < 64; i++) if ((literal >> BigInt(i)) & 1n) set.push(bit + i);
    }
  }
  if (set.some((n) => n >= size)) throw new Error('bitmap');
  return { set, next: at + 12 + words * 8 };
}

// The entries of one index file, and its link to a shared one. Anything not fully understood throws.
function readIndex(file, algorithm) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_INDEX) throw new Error('index');
  const buf = fs.readFileSync(file);
  const size = algorithm === 'sha256' ? 32 : 20;
  const end = buf.length - size;
  const version = buf.readUInt32BE(4);
  if (end < 12 || buf.toString('latin1', 0, 4) !== 'DIRC' || version < 2 || version > 4) throw new Error('index');
  // All zeroes means Git was told not to sum it.
  const sum = buf.subarray(end);
  if (sum.some(Boolean) && !crypto.createHash(algorithm).update(buf.subarray(0, end)).digest().equals(sum)) throw new Error('checksum');
  const entries = [];
  let at = 12;
  let previous = Buffer.alloc(0);
  for (let n = buf.readUInt32BE(8); n > 0; n--) {
    const start = at;
    const mode = buf.readUInt32BE(at + 24);
    at += 40;
    const blob = buf.toString('hex', at, at + size);
    at += size;
    const flags = buf.readUInt16BE(at);
    at += version >= 3 && flags & 0x4000 ? 4 : 2;
    let name;
    if (version === 4) {
      let byte = buf[at++];
      let cut = byte & 127;
      while (byte & 128) {
        byte = buf[at++];
        cut = ((cut + 1) * 128) + (byte & 127);
      }
      const stop = buf.indexOf(0, at);
      if (stop < 0 || cut > previous.length) throw new Error('name');
      name = Buffer.concat([previous.subarray(0, previous.length - cut), buf.subarray(at, stop)]);
      at = stop + 1;
    } else {
      const stop = buf.indexOf(0, at);
      if (stop < 0) throw new Error('name');
      name = buf.subarray(at, stop);
      at = start + ((stop - start + 8) & ~7);
    }
    if (at > end) throw new Error('cut short');
    previous = name;
    // Only a plain file that is not in a merge conflict counts as saved.
    entries.push({ name: name.toString('utf8'), blob, saved: !(flags & 0x3000) && (mode & 0o170000) === 0o100000 });
  }
  let link = null;
  while (at < end) {
    const name = buf.toString('latin1', at, at + 4);
    const length = buf.readUInt32BE(at + 4);
    at += 8;
    if (at + length > end) throw new Error('extension');
    // A capital first letter marks what a reader may skip.
    if (name === 'link') link = buf.subarray(at, at + length);
    else if (!/^[A-Z]/.test(name)) throw new Error(`extension ${name}`);
    at += length;
  }
  return { entries, link, size };
}

// The index, with the shared one a split index builds on.
function indexEntries(dir, algorithm) {
  const { entries, link, size } = readIndex(path.join(dir, 'index'), algorithm);
  if (!link) return entries;
  const shared = link.subarray(0, size);
  const base = shared.some(Boolean) ? readIndex(path.join(dir, `sharedindex.${shared.toString('hex')}`), algorithm) : { entries: [] };
  if (base.link) throw new Error('nested link');
  let deleted = [];
  let replaced = [];
  if (link.length > size) {
    const first = bitmap(link, size, base.entries.length);
    const second = bitmap(link, first.next, base.entries.length);
    [deleted, replaced] = [first.set, second.set];
  }
  // Replacements come first, without names, in the order of their bits.
  replaced.forEach((position, i) => {
    if (!entries[i] || entries[i].name) throw new Error('replacement');
    base.entries[position] = { ...entries[i], name: base.entries[position].name };
  });
  const gone = new Set(deleted);
  return [...base.entries.filter((_, i) => !gone.has(i)), ...entries.slice(replaced.length)];
}

// What Git holds, from its index alone: path to blob digest. `unsure` when it can't be read completely.
function gitIndex(root) {
  const git = { files: new Map(), algorithm: 'sha1', unsure: false };
  try {
    let dir = path.join(root, '.git');
    let common = dir;
    const found = lstat(dir);
    if (!found) return git; // not a repository: Git restores nothing
    if (found.isFile()) {
      const line = fs.readFileSync(dir, 'utf8').trim();
      if (!line.startsWith('gitdir: ') || /^[\\/]{2}/.test(line.slice(8))) throw new Error('pointer');
      dir = path.resolve(root, line.slice(8));
      common = path.dirname(path.dirname(dir));
    }
    if (!lstat(path.join(dir, 'HEAD'))) throw new Error('not a Git folder');
    let config = '';
    try { config = fs.readFileSync(path.join(common, 'config'), 'utf8'); } catch (_) { /* the default format */ }
    if (/^\s*objectformat\s*=\s*sha256\s*$/im.test(config)) git.algorithm = 'sha256';
    if (lstat(path.join(dir, 'index'))) {
      for (const entry of indexEntries(dir, git.algorithm)) if (entry.saved) git.files.set(entry.name, entry.blob);
    }
  } catch (_) {
    git.files.clear();
    git.unsure = true;
  }
  return git;
}

// What can be removed, by topic. `found` is doctor's inspection; `read` gives one path's state.
// Each entry is the contract's { id, files, kept, untracked, unsure, digest } and the states of its files.
function plan({ root, facts, retired, project }, read) {
  if (holdsGlobalFiles(root)) return [];
  // Which folder this is, so a confirmation for one checkout never fits another that looks the same.
  const folder = fs.statSync(root, { bigint: true });
  // Node and the native launcher can spell the same Windows folder with
  // different case or an 8.3 alias. Bind approval to the same normalized path.
  const realpath = process.platform === 'win32' ? fs.realpathSync.native : fs.realpathSync;
  const here = [realpath(root), `${folder.dev}:${folder.ino}`];
  const own = ownPaths(root);
  const global = globallyLinked(root);
  const apps = appDirs(root, project).map((dir) => `${dir}/`);
  const topics = new Map();
  for (const unit of catalogue()) {
    if (relevance.relevanceOf(unit.files.keys().next().value, facts).status !== 'irrelevant') continue;
    if (facts.hostUnknown && HOSTED.includes(unit.topic)) continue;
    // There is one of each MCP template; an app's own MCP file is not a copy of it.
    const bases = unit.topic === 'mcp' ? [''] : ['', ...apps];
    const owned = new Map();
    const kept = [];
    const known = new Set();
    for (const base of bases) {
      for (const [key, shipped] of unit.files) {
        const file = base + key;
        known.add(file);
        const there = () => fs.existsSync(full(root, file)) || lstat(full(root, file));
        if (base && !there()) continue;
        const state = read(file);
        if (state.kind === 'missing' || (state.kind !== 'file' && !there())) continue;
        const ours = state.kind === 'file' && state.nlink === 1 && isShippedTemplate(key, state.sha256, shipped)
          && !relevance.retiredFor(file, retired.entries) && !relevance.retiredFor(key, retired.entries)
          && own(file) && !global(file);
        if (ours) owned.set(file, state); else kept.push(file);
      }
    }
    kept.push(...added(root, unit, bases, known));
    if (!owned.size && !kept.length) continue;
    if (!topics.has(unit.topic)) topics.set(unit.topic, { states: new Map(), kept: new Set() });
    const topic = topics.get(unit.topic);
    if (kept.length) kept.forEach((file) => topic.kept.add(file));
    else owned.forEach((state, file) => topic.states.set(file, state));
  }
  const git = topics.size ? gitIndex(root) : null;
  return [...topics].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([id, { states, kept }]) => {
    const files = [...states.keys()].sort();
    // Nothing to do means no card.
    if (!files.length || files.length > MAX_LIST || !files.every(sendable)) return [];
    const stays = [...kept].filter(sendable).sort().slice(0, MAX_LIST);
    const untracked = git.unsure ? [] : files.filter((file) => {
      const { buf } = states.get(file);
      return git.files.get(file) !== crypto.createHash(git.algorithm).update(`blob ${buf.length}\0`).update(buf).digest('hex');
    });
    // The digest covers what was shown, Git's part included: unstaging a file withdraws the authorisation.
    const digest = sha256(JSON.stringify([here, id, files.map((file) => [file, states.get(file).sha256]), stays, untracked, git.unsure]));
    return [{ id, files, kept: stays, untracked, unsure: git.unsure, digest, states: new Map(files.map((file) => [file, states.get(file)])) }];
  });
}

// The plan as it is now, with the states a removal checks against.
function current(cwd) {
  const found = require('./doctor-facts.js').inspect(cwd);
  const reader = createReader(found.root);
  const read = (key) => {
    try { return cli().pathState(found.root, key, reader); } catch (error) { return { kind: 'unsafe', reason: error.code }; }
  };
  return { root: found.root, reader, read, topics: plan(found, read) };
}

// The folders of removed skill files that are now empty, deepest first. rmdir refuses one that isn't.
function prune(root, removed) {
  const own = ownPaths(root);
  const dirs = new Set();
  for (const key of removed) {
    const skill = /^(?:.*\/)?\.agents\/skills\/[^/]+(?=\/)/.exec(key);
    if (!skill) continue;
    for (let dir = path.posix.dirname(key); dir.length >= skill[0].length; dir = path.posix.dirname(dir)) dirs.add(dir);
  }
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try { if (own(dir)) fs.rmdirSync(full(root, dir)); } catch (_) { /* not empty */ }
  }
}

// Removes the given topics, each only if it is still what was shown. All are checked before the first file
// goes. `onDelete` runs just before it. Returns { changed, removed, failed, held }: `held` names files that
// could neither be removed nor put back, where they are now.
function remove(cwd, topics, { onDelete } = {}) {
  const now = current(cwd);
  const nothing = { changed: true, removed: [], failed: [], held: [] };
  const chosen = topics.map((t) => now.topics.find((found) => found.id === t.id && found.digest === t.digest));
  if (!chosen.length || chosen.some((found) => !found)) return nothing;
  const targets = chosen.flatMap((found) => [...found.states]);
  if (!targets.every(([key, state]) => cli().sameState(state, now.read(key)))) return nothing;
  if (onDelete) onDelete();
  const result = { changed: false, removed: [], failed: [], held: [] };
  for (const [key, state] of targets) {
    try {
      if (!ownPaths(now.root)(key)) throw new Error(`${key} changed.`);
      cli().unlinkReviewed(now.root, key, state, now.reader);
      result.removed.push(key);
    } catch (error) {
      result.failed.push(key);
      if (error.held) result.held.push(error.held);
    }
  }
  prune(now.root, result.removed);
  return result;
}

module.exports = { plan, current, remove };
