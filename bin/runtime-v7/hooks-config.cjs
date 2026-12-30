'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { toolkitRecord } = require('../strict-json.js');

function readRecord(dir) {
  let found = false;
  try {
    const folder = path.join(dir, '.nitm');
    const st = fs.lstatSync(folder);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const file = path.join(folder, 'toolkit.json');
    let stat;
    try { stat = fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (stat) {
      found = true;
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > 1024 * 1024) return false;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      let text;
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.nlink > 1 || opened.size > 1024 * 1024 || opened.ino !== stat.ino || opened.dev !== stat.dev) return false;
        text = fs.readFileSync(fd, 'utf8');
      } finally { fs.closeSync(fd); }
      if (Buffer.byteLength(text) > 1024 * 1024) return false;
      return toolkitRecord(text, dir).hooks === true;
    }
    return null;
  } catch (e) {
    return !found && e.code === 'ENOENT' ? null : false;
  }
}

// Read small ordinary Git metadata files, never follow a file link.
function metadata(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 65536) throw new Error('invalid Git metadata');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size > 65536 || opened.ino !== st.ino || opened.dev !== st.dev) throw new Error('changed Git metadata');
    const text = fs.readFileSync(fd, 'utf8');
    if (Buffer.byteLength(text) > 65536) throw new Error('large Git metadata');
    return text.trim();
  } finally { fs.closeSync(fd); }
}

const realGitPath = process.platform === 'win32' ? fs.realpathSync.native : fs.realpathSync;

function matchesBacklink(backlink, own) {
  if (backlink === own) return true;
  // This plugin also runs without an installed engine. Accept only Apple's
  // system alias here, not a link introduced inside the worktree's path.
  if (process.platform === 'darwin' && own === `/private${backlink}`) {
    const alias = /^\/(?:var|tmp)(?=\/)/.exec(backlink)?.[0];
    return Boolean(alias && realGitPath(alias) === `/private${alias}`);
  }
  if (process.platform !== 'win32' ||
      path.parse(backlink).root.toLowerCase() !== path.parse(own).root.toLowerCase() ||
      !fs.lstatSync(backlink).isFile()) return false;
  // Let Git use a different Windows spelling, but not a linked path to the marker.
  for (let dir = path.dirname(backlink); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (!fs.lstatSync(dir).isDirectory()) return false;
  }
  return realGitPath(backlink) === realGitPath(own);
}

function mainCheckout(root) {
  try {
    const match = /^gitdir: ([^\r\n]+)\s*$/.exec(metadata(path.join(root, '.git')));
    if (!match) return null;
    const gitdir = realGitPath(path.resolve(root, match[1]));
    const common = realGitPath(path.resolve(gitdir, metadata(path.join(gitdir, 'commondir'))));
    // Only the conventional Git worktree layout, not submodules or arbitrary gitdirs.
    if (path.dirname(path.dirname(gitdir)) !== common || path.basename(path.dirname(gitdir)) !== 'worktrees') return null;
    const main = path.dirname(common);
    if (path.basename(common) !== '.git' || realGitPath(path.join(main, '.git')) !== common ||
        !fs.lstatSync(path.join(main, '.git')).isDirectory()) return null;
    const backlink = path.resolve(gitdir, metadata(path.join(gitdir, 'gitdir')));
    if (!matchesBacklink(backlink, path.join(root, '.git'))) return null;
    const config = metadata(path.join(common, 'config'));
    let extra = '';
    try { extra = metadata(path.join(common, 'config.worktree')); }
    catch (e) { if (e.code !== 'ENOENT') return null; }
    let section = '', bare = [];
    for (const line of `${config}\n${extra}`.split(/\r?\n/)) {
      if (/\\\s*$/.test(line)) return null;
      if (/^\s*(?:[;#]|$)/.test(line)) continue;
      if (/^\s*\[/.test(line)) {
        const header = /^\s*\[([a-z0-9.-]+)(?:\s+"(?:[^"\\]|\\.)*")?\]\s*$/i.exec(line);
        if (!header) return null;
        section = header[1].toLowerCase();
        if (/^include(?:if)?(?:\.|$)/.test(section)) return null;
      } else {
        if (!/^\s*[a-z][a-z0-9-]*(?:\s*=\s*.*)?\s*$/i.test(line)) return null;
        if (section !== 'core') continue;
        if (/^\s*worktree(?:\s*=|\s*(?:[;#]|$))/i.test(line)) return null;
        const setting = /^\s*bare\s*=\s*(.*?)\s*(?:[;#].*)?$/i.exec(line);
        if (setting) bare.push(setting[1].toLowerCase());
      }
    }
    if (bare.length !== 1 || bare[0] !== 'false') return null;
    return main;
  } catch (_) { return null; }
}

// A project record, never a user-level setting, controls both plugin halves.
function hooksState(directory) {
  try {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) return { enabled: false, repository: false };
    const start = fs.realpathSync(directory);
    let root = start;
    while (!fs.existsSync(path.join(root, '.git'))) {
      const parent = path.dirname(root);
      if (parent === root) return { enabled: false, repository: false };
      root = parent;
    }
    for (let dir = start;; dir = path.dirname(dir)) {
      const record = readRecord(dir);
      if (record !== null) return { enabled: record, repository: true };
      if (dir === root) break;
    }
    const main = mainCheckout(root);
    const record = main ? readRecord(main) : null;
    return { enabled: record === true, repository: true, source: record !== null ? 'main' : undefined };
  } catch (_) { /* An unreadable project is off. */ }
  return { enabled: false, repository: false };
}

const hooksEnabled = (directory) => hooksState(directory).enabled;
// Shared even across separately loaded copies of the package in this process.
function claim(directory, part) {
  let key;
  try { key = `${part}:${fs.realpathSync(directory)}`; } catch (_) { return null; }
  const name = Symbol.for('nitm.runtime-v7.claims');
  const claims = globalThis[name] ??= new Set();
  if (claims.has(key)) return null;
  claims.add(key);
  return () => claims.delete(key);
}

module.exports = { hooksEnabled, hooksState, claim };
