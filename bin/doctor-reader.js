'use strict';

const fs = require('fs');
const path = require('path');
const MAX_FILE_BYTES = 1024 * 1024;

const badPath = (relative) => typeof relative !== 'string' || !relative || relative.includes('\0') || path.isAbsolute(relative) ||
  path.win32.isAbsolute(relative) || /^[A-Za-z]:/.test(relative) || relative.includes('\\') ||
  relative.split('/').some((p) => !p || p === '.' || p === '..');

function createReader(root, { maxBytes = MAX_FILE_BYTES, maxEntries = 2000 } = {}) {
  const base = fs.realpathSync(root);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid size limit');
  const read = (relative) => {
    if (badPath(relative)) return { kind: 'unreadable', reason: 'invalid relative path' };
    let fd;
    try {
      let current = base;
      const parts = relative.split('/');
      let target;
      for (let i = 0; i < parts.length; i++) {
        current = path.join(current, parts[i]);
        target = fs.lstatSync(current, { bigint: true });
        if (target.isSymbolicLink()) return { kind: 'unreadable', reason: 'symbolic link or junction' };
        if (i < parts.length - 1 && !target.isDirectory()) return { kind: 'unreadable', reason: 'not a directory' };
      }
      if (!target.isFile()) return { kind: 'unreadable', reason: 'not a regular file' };
      fd = fs.openSync(current, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const stat = fs.fstatSync(fd, { bigint: true });
      const meta = fs.fstatSync(fd);
      if (!stat.isFile()) return { kind: 'unreadable', reason: 'not a regular file' };
      if (stat.dev !== target.dev || stat.ino !== target.ino) return { kind: 'unreadable', reason: 'file changed during read' };
      const resolved = fs.realpathSync(current);
      const relativeResolved = path.relative(base, resolved);
      if (!relativeResolved || path.isAbsolute(relativeResolved) || relativeResolved === '..' ||
          relativeResolved.startsWith(`..${path.sep}`)) return { kind: 'unreadable', reason: 'path escaped root' };
      // A directory can still be replaced between the checks; this read-only check accepts that small race.
      if (stat.size > BigInt(maxBytes)) return { kind: 'unreadable', reason: 'file exceeds size limit' };
      // Sized to the file, so a cached small file does not hold a buffer of the size limit.
      const buffer = Buffer.alloc(Number(stat.size) + 1);
      let length = 0;
      while (length < buffer.length) {
        const n = fs.readSync(fd, buffer, length, buffer.length - length, null);
        if (!n) break;
        length += n;
      }
      if (length > Number(stat.size)) return { kind: 'unreadable', reason: 'file changed during read' };
      const identity = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.mode}:${s.nlink}`;
      if (length !== Number(stat.size) || identity(meta) !== identity(fs.fstatSync(fd)))
        return { kind: 'unreadable', reason: 'file changed during read' };
      return { kind: 'file', buf: buffer.subarray(0, length), mode: meta.mode & 0o777,
        nlink: meta.nlink, identity: identity(meta) };
    } catch (error) {
      if (error.code === 'ENOENT') return { kind: 'missing' };
      return { kind: 'unreadable', reason: error.code || 'read failed' };
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
  // What is at a path, without opening it: file, dir, missing or unreadable (a link anywhere on the way).
  const stat = (relative) => {
    if (badPath(relative)) return { kind: 'unreadable', reason: 'invalid relative path' };
    let current = base;
    try {
      const parts = relative.split('/');
      for (let i = 0; i < parts.length; i++) {
        current = path.join(current, parts[i]);
        const found = fs.lstatSync(current);
        if (found.isSymbolicLink()) return { kind: 'unreadable', reason: 'symbolic link or junction' };
        if (i < parts.length - 1) {
          if (!found.isDirectory()) return { kind: 'missing' }; // nothing can be below a file
        } else if (found.isFile() || found.isDirectory()) return { kind: found.isFile() ? 'file' : 'dir' };
      }
      return { kind: 'unreadable', reason: 'not a regular file' };
    } catch (error) {
      if (error.code === 'ENOENT') return { kind: 'missing' };
      return { kind: 'unreadable', reason: error.code || 'read failed' };
    }
  };
  // '' lists the root itself.
  const list = (relative) => {
    const found = relative === '' ? { kind: 'dir' } : stat(relative);
    if (found.kind !== 'dir') return found.kind === 'file' ? { kind: 'unreadable', reason: 'not a directory' } : found;
    let handle;
    try {
      handle = fs.opendirSync(relative ? path.join(base, ...relative.split('/')) : base);
      const entries = [];
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (entries.length === maxEntries) return { kind: 'unreadable', reason: 'too many entries' };
        entries.push(entry);
      }
      // Sorted, so what falls over a limit is the same on every run.
      entries.sort((x, y) => (x.name < y.name ? -1 : 1));
      return { kind: 'dir', entries };
    } catch (error) {
      return { kind: 'unreadable', reason: error.code || 'read failed' };
    } finally {
      if (handle) handle.closeSync();
    }
  };
  return { read, stat, list };
}

module.exports = { createReader, MAX_FILE_BYTES };
