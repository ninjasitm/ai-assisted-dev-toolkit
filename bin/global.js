'use strict';

// The caller enforces skill integrity and the OpenCode version check, rebuilds
// token context under the lock, and coordinates the project transaction.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const inventory = require('./global-inventory.json');
// Lazy lookup also works when the CLI imports this module during its startup.
const cli = () => require('./cli');

const hash = (b) => crypto.createHash('sha256').update(b).digest('hex');
const json = (x) => JSON.stringify(x);
const valid = (s) => typeof s === 'string' && s.length > 0 && !s.includes('\\') &&
  !s.includes('\0') && !path.posix.isAbsolute(s) &&
  s.split('/').every((p) => p && p !== '.' && p !== '..');
function checkKey(s) {
  if (!valid(s)) throw new Error(`Unsafe path: ${s}`);
  return s;
}
function locations({ home = os.homedir(), root, xdg = process.env.XDG_CONFIG_HOME } = {}) {
  home = path.resolve(home);
  const config = path.join(home, '.config');
  if (xdg && path.resolve(xdg) !== config) throw new Error('XDG_CONFIG_HOME differs from ~/.config; global mode is unavailable.');
  return { root: path.resolve(root || path.join(config, 'opencode')), state: path.join(home, '.local', 'state', 'nitm-ai-dev-toolkit') };
}

// Check from the filesystem root, including every ancestor of the private folder.
function directory(dir, create = false, privateDir = false) {
  const absolute = path.resolve(dir);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let st;
    try { st = fs.lstatSync(current); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      if (!create) return false;
      fs.mkdirSync(current, { mode: privateDir && current === absolute ? 0o700 : 0o755 });
      st = fs.lstatSync(current);
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`Unsafe directory: ${current}`);
  }
  if (privateDir && (fs.statSync(absolute).mode & 0o077)) throw new Error(`Private state directory is not owner-only: ${absolute}`);
  return true;
}
function snapshot(root, key) {
  checkKey(key);
  directory(root);
  const st = cli().pathState(root, key);
  if (st.kind === 'unsafe') throw new Error(`Unsafe target ${key}: ${st.reason}`);
  return st;
}
function readPrivate(dir, key) {
  if (!directory(dir, false, true)) return null;
  const st = snapshot(dir, key);
  if (st.kind === 'missing') return null;
  if ((st.mode & 0o077) || st.nlink > 1) throw new Error(`Unsafe private state entry: ${key}`);
  return st.buf;
}
function pendingProject() {
  const dir = locations({ xdg: null }).state;
  return parse(readPrivate(dir, 'pending.json'), null);
}
function privateTree(dir) {
  if (!directory(dir, false, true)) return;
  function walk(p) {
    for (const name of fs.readdirSync(p)) {
      const full = path.join(p, name), st = fs.lstatSync(full);
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()) ||
          (st.mode & 0o077) || (st.isFile() && st.nlink > 1)) throw new Error(`Unsafe private state entry: ${full}`);
      if (st.isDirectory()) walk(full);
    }
  }
  walk(dir);
}
function parse(buf, fallback) {
  if (!buf) return fallback;
  try { return JSON.parse(buf); } catch (_) { throw new Error('Invalid global state; inspect backups and recover manually.'); }
}
function walkFiles(dir) {
  const out = {};
  function walk(d, prefix) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      checkKey(key);
      const p = path.join(d, entry.name), st = fs.lstatSync(p);
      if (st.isSymbolicLink()) throw new Error(`Unsafe symbolic link: ${p}`);
      if (st.isDirectory()) walk(p, key);
      else if (st.isFile()) {
        const state = snapshot(dir, key);
        out[key] = state.buf;
      } else throw new Error(`Unsafe target: ${p}`);
    }
  }
  walk(dir, '');
  return out;
}

// Keys are destination unit paths; skill contents use paths relative to the unit.
function packaged(source = path.join(__dirname, '..', 'src', 'repo')) {
  const units = {};
  for (const name of inventory.skills.global) {
    units[`skills/${name}`] = { kind: 'skill', files: walkFiles(path.join(source, '.agents', 'skills', name)) };
  }
  for (const [kind, names] of Object.entries(inventory.settings.global)) {
    for (const name of names) {
      const key = `${kind}/${name}.md`;
      units[key] = { kind: 'settings', files: { '': fs.readFileSync(path.join(source, '.opencode', key)) } };
    }
  }
  return units;
}
function normalize(units) {
  const result = {};
  for (const [key, unit] of Object.entries(units)) {
    checkKey(key);
    if (!['skill', 'settings'].includes(unit.kind)) throw new Error(`Invalid unit: ${key}`);
    const files = {};
    for (const [name, bytes] of Object.entries(unit.files)) {
      if (unit.kind === 'skill') checkKey(name);
      else if (name !== '') throw new Error(`Invalid settings path: ${name}`);
      files[name] = Buffer.from(bytes);
    }
    if (unit.kind === 'settings' && !Object.hasOwn(files, '')) throw new Error(`Missing settings bytes: ${key}`);
    result[key] = { kind: unit.kind, files };
  }
  return result;
}
const target = (unit, file) => file ? `${unit}/${file}` : unit;
function unitContents(root, key, kind) {
  // Check the root itself as a directory before walking a skill.
  if (kind === 'settings') {
    const s = snapshot(root, key);
    return s.kind === 'missing' ? { present: false, files: {} } : { present: true, files: { '': s } };
  }
  const full = path.join(root, ...key.split('/'));
  if (!directory(full)) return { present: false, files: {} };
  const files = {};
  for (const name of Object.keys(walkFiles(full))) files[name] = snapshot(root, target(key, name));
  return { present: true, files };
}
function describe(st) {
  return st.kind === 'missing' ? null : st.sha256;
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object' && !Buffer.isBuffer(value))
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable(value[k])]));
  return value;
}
function digest(value) { return hash(Buffer.from(json(stable(value)))); }
function baseline(files) {
  return Object.fromEntries(Object.entries(files).map(([k, b]) => [k, hash(b)]));
}
function stateAt(dir) {
  privateTree(dir);
  const bytes = readPrivate(dir, 'state.json');
  const state = parse(bytes, { version: null, units: {} });
  if (!state || typeof state.units !== 'object' || Array.isArray(state.units)) throw new Error('Invalid global state; inspect backups.');
  for (const [key, unit] of Object.entries(state.units)) {
    checkKey(key);
    if (!unit || !['skill', 'settings'].includes(unit.kind) || !unit.files || typeof unit.files !== 'object')
      throw new Error('Invalid global unit state; inspect backups.');
    for (const [name, h] of Object.entries(unit.files)) {
      if (unit.kind === 'skill') checkKey(name);
      else if (name !== '') throw new Error('Invalid settings baseline.');
      if (typeof h !== 'string' || !/^[a-f0-9]{64}$/.test(h)) throw new Error('Invalid baseline hash.');
      const blob = readPrivate(dir, `blobs/${h}`);
      if (!blob || hash(blob) !== h) throw new Error(`Invalid baseline blob ${h}; inspect backups.`);
    }
  }
  return { state, bytes };
}
function lockError(dir) {
  return new Error(`Global lock exists at ${path.join(dir, 'lock')}. Check for a running toolkit process; if none is running, inspect recovery state and remove the stale lock manually.`);
}
function checkLock(dir) {
  if (readPrivate(dir, 'lock')) throw lockError(dir);
}

// A preview is read-only. Its token covers caller context, all observed target
// bytes, incoming bytes, state bytes, the implementation, and exact operations.
function preview(options) {
  const { root, state: dir } = locations(options);
  const version = options.version;
  if (!version) throw new Error('A toolkit version is required.');
  const incoming = normalize(options.units || packaged(options.source));
  const { state, bytes } = stateAt(dir);
  if (!options.inspect) checkLock(dir);
  if (!options.inspect && options.globalPlan !== 'none' && state.version && cli().compareVersions(version, state.version) < 0) throw new Error('Global downgrade refused.');
  const pendingBytes = readPrivate(dir, 'pending.json');
  if (pendingBytes && !options.inspect) return recoveryPreview(options, root, dir, pendingBytes, bytes);
  verifyProject(options.project, false, dir);
  if (options.globalPlan === 'none') {
    return finishPreview({ root, dir, version, units: {}, writes: [], next: state,
      stateHash: bytes ? hash(bytes) : null, context: options.context || null,
      project: options.project || null, globalPlan: 'none', observed: observeRoot(root), operation: 'update' });
  }
  const units = {}, writes = [], next = JSON.parse(json(state));
  next.version = version;
  for (const key of [...new Set([...Object.keys(state.units), ...Object.keys(incoming)])].sort()) {
    checkKey(key);
    const old = state.units[key], fresh = incoming[key];
    const kind = (fresh || old).kind;
    if (!['skill', 'settings'].includes(kind) || (old && fresh && old.kind !== fresh.kind)) throw new Error(`Invalid unit kind: ${key}`);
    const disk = unitContents(root, key, kind);
    const before = Object.fromEntries(Object.entries(disk.files).map(([name, st]) => [name, st.sha256]));
    const prior = old ? old.files : {};
    const after = fresh ? baseline(fresh.files) : {};
    const edited = old && Object.entries(prior).some(([name, h]) => before[name] !== h);
    const changed = json(stable(prior)) !== json(stable(after));
    const collision = old && fresh && Object.keys(after).some((name) => !Object.hasOwn(prior, name) && Object.hasOwn(before, name));
    let classification;
    if (!old && disk.present) classification = 'unowned';
    else if (old && !fresh && !disk.present) classification = 'removed+missing';
    else if (old && !fresh && !edited) classification = 'removed+unedited';
    else if (old && !fresh) classification = 'removed+edited';
    else if (old && !disk.present) classification = 'missing';
    else if (collision) classification = 'collision';
    else if (old && !edited) classification = 'unedited';
    else if (old && !changed) classification = 'edited-no-incoming';
    else if (old) classification = 'edited-incoming';
    else classification = 'new';
    const review = classification === 'collision' || classification === 'edited-incoming';
    units[key] = { kind, classification, review, before, incoming: after };
    if (['removed+missing', 'removed+unedited', 'removed+edited'].includes(classification)) delete next.units[key];
    if (['new', 'missing', 'unedited'].includes(classification)) {
      next.units[key] = { kind, version, files: after };
      for (const name of new Set([...Object.keys(prior), ...Object.keys(after)])) {
        if (before[name] === after[name]) continue;
        writes.push({ path: target(key, name), before: before[name] || null, after: after[name] || null,
          bytes: fresh.files[name] ? fresh.files[name].toString('base64') : null });
      }
    }
    if (classification === 'removed+unedited') {
      for (const name of Object.keys(prior)) writes.push({ path: target(key, name), before: before[name], after: null, bytes: null });
    }
  }
  return finishPreview({ root, dir, version, units, writes, next, stateHash: bytes ? hash(bytes) : null,
    context: options.context || null, project: options.project || null, incoming, operation: 'update' });
}
function observeRoot(root) {
  return directory(root) ? baseline(walkFiles(root)) : {};
}
function finishPreview(plan) {
  const blobs = { ...(plan.blobs || {}) };
  for (const unit of Object.values(plan.incoming || {})) for (const b of Object.values(unit.files)) blobs[hash(b)] = b.toString('base64');
  delete plan.incoming;
  plan.blobs = blobs;
  plan.logic = hash(fs.readFileSync(__filename));
  plan.token = digest(plan);
  return plan;
}

function resolvePreview(options) {
  const { root, state: dir } = locations(options);
  const incoming = normalize(options.units || packaged(options.source));
  const { state, bytes } = stateAt(dir);
  checkLock(dir);
  const pending = readPrivate(dir, 'pending.json');
  if (pending) return recoveryPreview(options, root, dir, pending, bytes);
  if (state.version && cli().compareVersions(options.version, state.version) < 0) throw new Error('Global downgrade refused.');
  const key = checkKey(options.item), fresh = incoming[key], old = state.units[key];
  if (!fresh || !old || fresh.kind !== old.kind) throw new Error('Resolution requires an owned incoming unit.');
  if (Boolean(options.merge) === Boolean(options.keepMine)) throw new Error('Choose exactly one of merge or keep-mine.');
  const disk = unitContents(root, key, fresh.kind);
  let merged = {};
  if (options.merge) {
    const st = fs.lstatSync(options.merge);
    if (st.isSymbolicLink() || (fresh.kind === 'skill' ? !st.isDirectory() : !st.isFile()))
      throw new Error(`Merge must be a ${fresh.kind === 'skill' ? 'directory' : 'file'}.`);
    if (fresh.kind === 'skill') { directory(options.merge); merged = walkFiles(options.merge); }
    else {
      directory(path.dirname(path.resolve(options.merge)));
      const s = snapshot(path.dirname(path.resolve(options.merge)), path.basename(options.merge));
      merged = { '': s.buf };
    }
  }
  const before = Object.fromEntries(Object.entries(disk.files).map(([name, s]) => [name, s.sha256]));
  const writes = [];
  if (options.merge) for (const name of new Set([...Object.keys(old.files), ...Object.keys(fresh.files), ...Object.keys(merged)])) {
    const after = merged[name] ? hash(merged[name]) : null;
    if ((before[name] || null) === after) continue;
    writes.push({ path: target(key, name), before: before[name] || null, after,
      bytes: merged[name] ? merged[name].toString('base64') : null });
  }
  const next = JSON.parse(json(state));
  next.units[key] = { kind: fresh.kind, version: options.version, files: baseline(fresh.files) };
  return finishPreview({ root, dir, version: options.version, units: { [key]: { kind: fresh.kind, before, incoming: baseline(fresh.files) } },
    writes, next, stateHash: bytes ? hash(bytes) : null, context: options.context || null, incoming, operation: 'resolve', item: key });
}

function recoveryPreview(options, root, dir, pendingBytes, stateBytes) {
  const pending = parse(pendingBytes);
  if (pending.root !== root || pending.version !== options.version || (pending.item || null) !== (options.item || null) ||
      (pending.globalPlan || null) !== (options.globalPlan || null) ||
      json(stable(pending.context)) !== json(stable(options.context || null)))
    throw new Error(`Interrupted operation differs; inspect backups in ${dir}.`);
  for (const w of pending.writes) {
    const now = describe(snapshot(root, w.path));
    if (now !== w.before && now !== w.after) throw new Error(`${w.path} matches neither interrupted state; inspect backups in ${dir}.`);
  }
  verifyProject(pending.project, true, dir);
  verifyUnits(root, pending.units, pending.writes, true);
  const current = stateBytes ? hash(stateBytes) : null;
  if (current !== pending.stateHash && (pending.globalPlan === 'none' || current !== hash(Buffer.from(json(pending.next) + '\n'))))
    throw new Error(`Global state changed during interruption; inspect backups in ${dir}.`);
  return finishPreview({ root, dir, version: pending.version, units: pending.units, writes: pending.writes, next: pending.next,
    stateHash: current, context: pending.context, project: pending.project || null, operation: 'recovery', pendingHash: hash(pendingBytes), blobs: pending.blobs,
    ...(pending.globalPlan === 'none' ? { globalPlan: 'none', observed: observeRoot(root) } : {}) });
}
function verifyProject(project, recovering, dir) {
  if (!project) return;
  if (!path.isAbsolute(project.root) || !Array.isArray(project.writes))
    throw new Error('Invalid project transaction.');
  directory(project.root);
  const seen = new Set();
  for (const w of project.writes) {
    checkKey(w.path);
    if (seen.has(w.path)) throw new Error(`Duplicate project target: ${w.path}`);
    seen.add(w.path);
    if ((w.before !== null && !/^[0-9a-f]{64}$/.test(w.before)) ||
        (w.after !== null && !/^[0-9a-f]{64}$/.test(w.after)) ||
        (w.before !== null && w.backup !== `blobs/${w.before}`) ||
        (w.after === null ? w.bytes !== null : typeof w.bytes !== 'string' || hash(Buffer.from(w.bytes, 'base64')) !== w.after))
      throw new Error(`Invalid project transaction entry: ${w.path}`);
    const s = snapshot(project.root, w.path), now = describe(s);
    if (now !== w.before && !(recovering && now === w.after))
      throw new Error(`${w.path} changed; inspect backups in ${dir}.`);
    if (s.kind === 'file' && cli().guardLinks({ action: 'update', snap: s }).action === 'conflict')
      throw new Error(`Hard-linked target: ${w.path}`);
  }
}
function verifyUnits(root, units, writes, recovering) {
  const byPath = new Map(writes.map((w) => [w.path, w]));
  for (const [key, unit] of Object.entries(units)) {
    const disk = unitContents(root, key, unit.kind);
    const names = new Set([...Object.keys(unit.before), ...Object.keys(disk.files)]);
    for (const name of names) {
      const observed = disk.files[name] ? disk.files[name].sha256 : null;
      const before = unit.before[name] || null;
      const write = byPath.get(target(key, name));
      if (observed !== before && !(recovering && write && observed === write.after))
        throw new Error(`${target(key, name)} changed after review; inspect backups.`);
    }
  }
}
function atomic(dir, key, bytes, mode) {
  checkKey(key);
  const dest = path.join(dir, ...key.split('/'));
  directory(path.dirname(dest), true, dir === path.dirname(dest) && mode === 0o600);
  const tmp = path.join(path.dirname(dest), `.nitm-${crypto.randomBytes(12).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode });
    fs.renameSync(tmp, dest);
  } finally { try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
}
function privateWrite(dir, key, bytes) {
  directory(dir, true, true);
  const parent = path.dirname(path.join(dir, key));
  if (parent !== dir) {
    directory(parent, true, true);
  }
  atomic(dir, key, bytes, 0o600);
}
function apply(options) {
  // Check token before creating even the lock or state directory.
  let plan = options.item ? resolvePreview(options) : preview(options);
  if (!options.expect || options.expect !== plan.token) throw new Error('Review token mismatch; preview again. Nothing was written.');
  if (plan.project && !options.projectStep) throw new Error('Project transaction requires a projectStep callback.');
  directory(plan.dir, true, true);
  let fd;
  try { fd = fs.openSync(path.join(plan.dir, 'lock'), 'wx', 0o600); }
  catch (e) { if (e.code === 'EEXIST') throw lockError(plan.dir); throw e; }
  fs.closeSync(fd);
  let retainLock = false;
  try {
    if (options.contextCheck && json(stable(options.contextCheck())) !== json(stable(plan.context)))
      throw new Error('Review token context changed; preview again. Nothing was written.');
    // Rebuild under the lock, permitting our own lock in the read-only planner.
    const stateNow = readPrivate(plan.dir, 'state.json');
    if ((stateNow ? hash(stateNow) : null) !== plan.stateHash) throw new Error('Global state changed after preview.');
    if (plan.globalPlan === 'none' && json(stable(observeRoot(plan.root))) !== json(stable(plan.observed)))
      throw new Error('Global files changed after preview.');
    verifyUnits(plan.root, plan.units, plan.writes, plan.operation === 'recovery');
    verifyProject(plan.project, plan.operation === 'recovery', plan.dir);
    for (const w of plan.writes) {
      const s = snapshot(plan.root, w.path), now = describe(s);
      if (plan.operation === 'recovery' ? now !== w.before && now !== w.after : now !== w.before)
        throw new Error(`${w.path} changed after preview; inspect backups in ${plan.dir}.`);
      if (s.kind === 'file' && cli().guardLinks({ action: 'update', snap: s }).action === 'conflict') throw new Error(`Hard-linked target: ${w.path}`);
    }
    const pending = plan.operation === 'recovery' ? parse(readPrivate(plan.dir, 'pending.json')) : {
      root: plan.root, version: plan.version, context: plan.context, units: plan.units, writes: plan.writes,
      next: plan.next, stateHash: plan.stateHash, blobs: plan.blobs, item: plan.item || null,
      project: plan.project || null,
      ...(plan.globalPlan === 'none' ? { globalPlan: 'none' } : {}),
    };
    // Backups and staged bytes are durable before pending records any write.
    for (const [h, b] of Object.entries(pending.blobs)) privateWrite(plan.dir, `blobs/${h}`, Buffer.from(b, 'base64'));
    for (const w of pending.writes) {
      const s = snapshot(plan.root, w.path);
      if (s.kind === 'file' && s.sha256 === w.before) privateWrite(plan.dir, `blobs/${s.sha256}`, s.buf);
    }
    if (pending.project) for (const w of pending.project.writes) {
      const s = snapshot(pending.project.root, w.path);
      if (s.kind === 'file' && s.sha256 === w.before) privateWrite(plan.dir, `blobs/${s.sha256}`, s.buf);
      if (w.bytes) privateWrite(plan.dir, `blobs/${w.after}`, Buffer.from(w.bytes, 'base64'));
      if (w.before !== null) {
        const backup = readPrivate(plan.dir, w.backup);
        if (!backup || hash(backup) !== w.before) throw new Error(`Missing project backup for ${w.path}; inspect ${plan.dir}.`);
      }
    }
    if (plan.operation !== 'recovery') privateWrite(plan.dir, 'pending.json', Buffer.from(json(pending) + '\n'));
    for (const w of pending.writes) {
      const s = snapshot(plan.root, w.path), now = describe(s);
      if (now === w.after) continue;
      if (now !== w.before || !cli().sameState(s, snapshot(plan.root, w.path))) throw new Error(`${w.path} changed; inspect backups in ${plan.dir}.`);
      if (w.after === null) fs.unlinkSync(path.join(plan.root, ...w.path.split('/')));
      else atomic(plan.root, w.path, Buffer.from(w.bytes, 'base64'), 0o644);
      if (options.afterWrite) options.afterWrite(w);
    }
    if (pending.globalPlan !== 'none') privateWrite(plan.dir, 'state.json', Buffer.from(json(pending.next) + '\n'));
    if (pending.project) {
      try { options.projectStep(pending.project, { state: plan.dir }); }
      catch (e) {
        retainLock = true;
        throw new Error(`${e.message} Inspect backups in ${plan.dir}; check for a running process and remove the lock manually before a fresh preview.`);
      }
      for (const w of pending.project.writes) {
        if (describe(snapshot(pending.project.root, w.path)) !== w.after)
          throw new Error(`${w.path} was not applied; inspect backups in ${plan.dir}.`);
      }
    }
    fs.unlinkSync(path.join(plan.dir, 'pending.json'));
    return plan;
  } finally {
    if (!retainLock) fs.unlinkSync(path.join(plan.dir, 'lock'));
  }
}

module.exports = { locations, packaged, preview, resolvePreview, apply, pendingProject };
