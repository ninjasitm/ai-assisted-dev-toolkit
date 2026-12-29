'use strict';

// Whether a path really is the project's own, before anything there is deleted.

const fs = require('fs');
const path = require('path');

const lstat = (file) => { try { return fs.lstatSync(file, { bigint: true }); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

// Linux shows bind mounts here, which share their device. A line that doesn't read is an error.
function mountPoints() {
  if (process.platform !== 'linux') return new Set();
  const points = new Set();
  for (const line of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
    if (!line) continue;
    const field = line.split(' ')[4];
    if (!field || field[0] !== '/') throw new Error('The mount table does not read.');
    points.add(field.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))));
  }
  if (!points.size) throw new Error('The mount table does not read.');
  return points;
}

// A test for keys below `root` (a real path): false when anything on the way, or the path itself, is a link or
// junction, is mounted or on another device, or is (inside) another repository, submodule or worktree.
function ownPaths(root) {
  let mounts;
  let device;
  try {
    mounts = mountPoints();
    device = fs.lstatSync(root, { bigint: true }).dev;
  } catch (_) {
    return () => false;
  }
  return (key) => {
    let at = root;
    try {
      for (const part of key.split('/')) {
        at = path.join(at, part);
        const found = lstat(at);
        if (!found) return true; // nothing there to lose
        if (found.isSymbolicLink() || found.dev !== device || mounts.has(at)) return false;
        if (found.isDirectory() && lstat(path.join(at, '.git'))) return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  };
}

function ignoredBackupDir(root) {
  const key = '.nitm/backups';
  const ignore = `${key}/.gitignore`;
  if (!ownPaths(root)(ignore)) throw new Error(`${key} or its .gitignore is not this project's own.`);
  fs.mkdirSync(path.join(root, key), { recursive: true });
  const target = path.join(root, ignore);
  try { fs.writeFileSync(target, '*\n', { flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const state = require('./doctor-reader.js').createReader(root).read(ignore);
    if (state.kind !== 'file' || !/^\*\r?\n?$/.test(state.buf.toString('utf8')))
      throw new Error(`${ignore} must contain only * before writing backups.`);
  }
  return key;
}

module.exports = { ownPaths, ignoredBackupDir };
