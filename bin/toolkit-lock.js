'use strict';

const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createReader } = require('./doctor-reader.js');
const { locations, ensurePrivateDirectory } = require('./global.js');
const busy = (error) => ['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code);

function release(lock, owner) {
  try {
    if (owner) fs.unlinkSync(path.join(lock, owner));
    fs.rmdirSync(lock);
  } catch (error) { if (!busy(error)) throw error; }
}

function reap(lock, host) {
  try {
    if (!fs.lstatSync(lock).isDirectory()) return;
    const entries = fs.readdirSync(lock);
    if (!entries.length) return release(lock);
    const [owner] = entries;
    const pid = entries.length === 1 && /^([1-9]\d{0,9})-[a-f0-9-]{36}$/.exec(owner)?.[1];
    const ownerHost = pid && createReader(lock, { maxBytes: 1024 }).read(owner);
    if (ownerHost?.buf?.toString() !== host) return;
    try { process.kill(Number(pid), 0); }
    catch (error) { if (error.code === 'ESRCH') release(lock, owner); }
  } catch (error) { if (!busy(error)) throw error; }
}

function withToolkitLock(root, run) {
  root = fs.realpathSync(root);
  const dir = path.join(locations({ xdg: null }).state, 'settings-locks');
  const relative = path.relative(root, dir);
  const lock = path.join(dir, `${createHash('sha256').update(root).digest('hex')}.lock`);
  let staged;
  try {
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)))
      throw new Error('private state would be inside the project');
    ensurePrivateDirectory(dir);
    staged = fs.mkdtempSync(`${lock}-`);
  } catch (error) { throw new Error(`Cannot use toolkit settings lock ${lock}; no setting was written. ${error.message}`); }
  const owner = `${process.pid}-${randomUUID()}`, host = os.hostname();
  // Private locks cannot serialize different machines; the write still rechecks the reviewed file.
  // Publish the owner and lock together. Reaping removes only that owner's marker, never a successor's.
  try {
    fs.writeFileSync(path.join(staged, owner), host, { flag: 'wx', mode: 0o600 });
    const until = Date.now() + 3000, wait = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try { fs.renameSync(staged, lock); break; }
      catch (error) { if (!busy(error) && !['EPERM', 'EACCES'].includes(error.code)) throw error; }
      reap(lock, host);
      if (Date.now() >= until) throw new Error(`Toolkit settings lock is held at ${lock}. Try again.`);
      Atomics.wait(wait, 0, 0, 20);
    }
    try { return run(); } finally { release(lock, owner); }
  } finally { release(staged, owner); }
}

module.exports = { withToolkitLock };
