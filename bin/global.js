'use strict';

// The caller enforces skill integrity and the OpenCode version check, rebuilds
// token context under the lock, and coordinates the project transaction.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createReader, MAX_FILE_BYTES } = require('./doctor-reader.js');
const { ownPaths } = require('./project-path.js');
const { systemPath } = require('./engine.js');
const { isShippedTemplate, crlfDigest, preserveCRLF } = require('./template-origin.js');
const commands = require('./opencode-commands.js');
const inventory = require('./global-inventory.json');
// Lazy lookup also works when the CLI imports this module during its startup.
const cli = () => require('./cli');

const hash = (b) => crypto.createHash('sha256').update(b).digest('hex');
const json = (x) => JSON.stringify(x);
const hashKey = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const JOURNAL_FORMAT = 2; // Do not replay plans made before the package-byte provenance check.
const UPGRADE_BACKUPS = 'upgrade-backups';
function boundedBytes(key, bytes) {
  if (bytes.length > MAX_FILE_BYTES) throw new Error(`${key} exceeds the size limit; nothing can be recovered from an oversized file.`);
  return bytes;
}
const jsonBytes = (key, value) => boundedBytes(key, Buffer.from(json(value) + '\n'));
const valid = (s) => typeof s === 'string' && s.length > 0 && !s.includes('\\') &&
  !s.includes('\0') && !path.posix.isAbsolute(s) && !/^[A-Za-z]:/.test(s) &&
  s.split('/').every((p) => p && p !== '.' && p !== '..');
function checkKey(s) {
  if (!valid(s)) throw new Error(`Unsafe path: ${s}`);
  return s;
}
function locations({ home = os.homedir(), root, xdg = process.env.XDG_CONFIG_HOME, projectState } = {}) {
  home = systemPath(home);
  const state = path.join(home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit');
  // Config originals may contain API keys; project transactions never store them in the checkout.
  if (projectState) return { root: projectState, state: path.join(`${state}-projects`, hash(projectState)) };
  const config = path.join(home, '.config');
  if (xdg && systemPath(xdg) !== config) throw new Error('XDG_CONFIG_HOME differs from ~/.config; global mode is unavailable.');
  return { root: path.resolve(root || path.join(config, 'opencode')), state };
}

// Check from the filesystem root, including every ancestor of the private folder.
// On Windows the user's folder protections apply; POSIX permission bits are synthetic.
const nonPrivateMode = (mode) => process.platform !== 'win32' && (mode & 0o077);
function directory(dir, create = false, privateDir = false) {
  const absolute = path.resolve(dir);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let st;
    try { st = fs.lstatSync(current); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      if (!create) return false;
      fs.mkdirSync(current, { mode: privateDir ? 0o700 : 0o755 });
      st = fs.lstatSync(current);
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`Unsafe directory: ${current}`);
  }
  if (privateDir && nonPrivateMode(fs.statSync(absolute).mode)) throw new Error(`Private state directory is not owner-only: ${absolute}`);
  return true;
}
function snapshot(root, key) {
  checkKey(key);
  if (!directory(root)) return { kind: 'missing', chain: [] };
  const st = cli().pathState(root, key, createReader(root));
  if (st.kind === 'unsafe') throw new Error(`Unsafe target ${key}: ${st.reason}`);
  return st;
}
function readPrivate(dir, key) {
  if (!directory(dir, false, true)) return null;
  const st = snapshot(dir, key);
  if (st.kind === 'missing') return null;
  if (nonPrivateMode(st.mode) || st.nlink > 1) throw new Error(`Unsafe private state entry: ${key}`);
  return st.buf;
}
function pendingProject(projectState) {
  const dir = locations({ xdg: null, projectState }).state;
  const bytes = readPending(dir);
  return bytes ? decodeJournal(dir, bytes) : null;
}
function readPending(dir) {
  try { return readPrivate(dir, 'pending.json'); }
  catch (e) { throw withManualUndo(e, dir); }
}
function privateTree(dir) {
  if (!directory(dir, false, true)) return;
  function walk(p) {
    for (const name of fs.readdirSync(p)) {
      const full = path.join(p, name), st = fs.lstatSync(full);
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()) ||
          nonPrivateMode(st.mode) || (st.isFile() && st.nlink > 1)) throw new Error(`Unsafe private state entry: ${full}`);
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

// These commands are checked in as pointers to their snippet. A global install has no
// .claude/ beside it, so the snippet is inserted here; the preview token and the managed
// hashes cover the result. Supporting briefs come from the installed autonomous-mode files.
const BRIEFS = '~/.config/opencode/skills/autonomous-mode';
const READ_ONLY_FILE = 'Read only the file; do not load the skill for it.';
const INLINED = {
  implement: `Without project copies under \`.claude/rules-snippets/\`, read \`${BRIEFS}/fit-review.md\` (goal-fit checks) or \`${BRIEFS}/subagent-workflow.md\` (splitting, blockers). ${READ_ONLY_FILE}`,
  specify: `Without project copies under \`.claude/rules-snippets/\`, work from the confirmed request in place of \`outcome-planning.md\`, and read \`${BRIEFS}/fit-review.md\`. ${READ_ONLY_FILE}`,
  tasks: '',
  'review-pr': 'Without a project `review.md`, use the categories and report format below.',
  'review-staged': 'Without a project `review.md`, use the categories and report format below.',
};
// Snippet links become project paths marked optional, and placeholders that are not filled at run time become prose.
function portable(text) {
  return text
    .replace(/\[([^\]]+)\]\(\.\.\/rules-snippets\/([a-z-]+\.md)(#[a-z-]+)?\)/g, (_, label, file, anchor = '') =>
      label === file || `${label}.md` === file ? `\`.claude/rules-snippets/${file}${anchor}\``
        : `${label} (\`.claude/rules-snippets/${file}${anchor}\`)`)
    .replace(/\[[^\]]+\]\((implement|review|review-pr|review-staged)\.md\)/g, '`.claude/prompt-snippets/$1.md`')
    // A global install may have none of the project's own files.
    .replace(/`(?:\.claude\/[^`]+|AGENTS\.md)`/g, '$& (if present)')
    .replace(/\{\{SRC_DIR\}\}/g, '<source-directory>').replace(/\{\{FILE_EXTENSION\}\}/g, '<file-extension>')
    .trimEnd();
}
function inline(source, name, command) {
  const resource = `.claude/prompt-snippets/${name}.md`;
  const snippet = (n) => fs.readFileSync(path.join(source, '.claude', 'prompt-snippets', `${n}.md`), 'utf8');
  const pointer = `Read and follow \`${resource}\` before executing this command.`;
  const text = command.toString('utf8');
  if (!text.includes(pointer)) throw new Error(`Global command has no snippet pointer: ${name}`);
  let body = portable(snippet(name));
  if (name.startsWith('review-')) {
    const review = snippet('review');
    body += '\n\n## Supporting bundled fallback: .claude/prompt-snippets/review.md\n\n' +
      // The large-review dispatch rule sits above the categories.
      portable(review.match(/^> \*\*🛑 Large reviews.*$/m)[0]) + '\n\n' +
      portable(review.slice(review.indexOf('## Review Categories'), review.indexOf('## Review Loop'))).replace(/^## /gm, '### ') +
      '\n\nCritical issues must be fixed and re-reviewed; verify applied fixes.';
  }
  const choice = [`If \`${resource}\` exists in the current project, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback.`,
    INLINED[name], 'Load named skills by skill ID.'].filter(Boolean).join(' ');
  return Buffer.from(text.replace(pointer, () => `## Project input or bundled fallback\n\n${choice}\n\n## Primary bundled fallback\n\n${body}`));
}

// Keys are destination unit paths; skill contents use paths relative to the unit.
function packaged(source = path.join(__dirname, '..', 'src', 'repo'), commandFilter) {
  const units = {};
  const project = commands.entries('project', 'repo', commands.sourceValues('repo', source));
  const entries = commands.entries('global');
  for (const name of inventory.skills.global) {
    units[`skills/${name}`] = { kind: 'skill', files: walkFiles(path.join(source, '.agents', 'skills', name)) };
  }
  for (const [kind, names] of Object.entries(inventory.settings.global)) {
    for (const name of names) {
      const renamed = kind === 'commands' && Object.hasOwn(entries, `nitm:${name}`);
      if (renamed && commandFilter && !commandFilter(name)) continue;
      const key = `${renamed ? 'nitm/commands' : kind}/${name}.md`;
      let bytes = renamed ? Buffer.from(project[`nitm:${name}`].template + '\n') : fs.readFileSync(path.join(source, '.opencode', key));
      if (kind === 'commands' && Object.hasOwn(INLINED, name)) bytes = inline(source, name, bytes);
      units[key] = { kind: 'settings', files: { '': bytes } };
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
// Read-only inspection checks exact managed paths, not the surrounding host tree.
function inspectRoot(root) {
  let reader;
  try { if (directory(root)) reader = createReader(root); } catch (_) { /* an unsafe root is not ours */ }
  const own = reader ? ownPaths(root) : () => false;
  const read = (key) => {
    if (!reader) return { kind: 'missing' };
    if (!own(key)) return { kind: 'unsafe', reason: 'not owned by this install' };
    try { return cli().pathState(root, key, reader); }
    catch (_) { return { kind: 'unsafe', reason: 'cannot read safely' }; }
  };
  const unit = (key, kind, names) => {
    if (kind === 'skill' && reader) {
      const base = own(key) ? reader.stat(key).kind : 'unreadable';
      if (base !== 'dir') return { present: base !== 'missing', blocked: base !== 'missing', files: {} };
    }
    const files = {};
    let blocked = false;
    for (const name of names) {
      const st = read(target(key, name));
      if (st.kind === 'file') files[name] = st;
      else if (st.kind === 'unsafe') blocked = true;
    }
    return { present: blocked || (kind === 'skill' ? Boolean(reader) : Object.hasOwn(files, '')), blocked, files };
  };
  return { read, own, unit };
}
const unitNames = (old, fresh) => [...new Set([...Object.keys(old?.files || {}), ...Object.keys(fresh?.files || {})])];
const incomingUnits = (options) => normalize(options.units || packaged(options.source, options.commandFilter));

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
let renderedTemplates;
function cleanGlobal(unit, name, actual, incoming) {
  if (isShippedTemplate(`global:${target(unit, name)}`, actual, [])) return true;
  const key = target(unit.startsWith('skills/') ? `.agents/${unit}` : `.opencode/${unit}`, name);
  if (isShippedTemplate(key, actual, [incoming]) || isShippedTemplate(key, actual)) return true;
  // Global commands can have an exact, deterministic bundled rendering.
  const shipped = (renderedTemplates ??= packaged())[unit]?.files[name];
  return shipped ? isShippedTemplate(key, actual, [hash(shipped)]) : false;
}
function stateAt(dir) {
  privateTree(dir);
  const bytes = readPrivate(dir, 'state.json');
  const state = parse(bytes, { version: null, units: {} });
  validateState(dir, state);
  return { state, bytes };
}
function legacyState(useExisting = false) {
  const { state } = locations({ xdg: null });
  if (!useExisting && readPrivate(state, 'state.json')) return null;
  const dir = path.join(path.dirname(state), 'nitm-ai-dev-toolkit');
  const bytes = readPrivate(dir, 'state.json');
  if (!bytes) return null;
  if (readPrivate(dir, 'pending.json') || readPrivate(dir, 'lock'))
    throw new Error(`An old global operation is unfinished. Recover it with toolkit 6 first; old state stays at ${dir}.`);
  const data = parse(bytes);
  if (!data || typeof data.version !== 'string' || !data.units || typeof data.units !== 'object' || Array.isArray(data.units))
    throw new Error(`Invalid version 6 state at ${dir}. Nothing was changed.`);
  return { dir, version: data.version, hash: hash(bytes), units: data.units };
}
function completedGlobalUpgrade(cwd) {
  const { state } = locations({ xdg: null });
  return parse(readPrivate(state, 'state.json'))?.globalOnlyUpgrade === cwd;
}
function adoptLegacy(expected) {
  const found = legacyState(true);
  if (!found || found.hash !== expected.hash) throw new Error('Version 6 global state changed; preview again.');
  const { earlier: { versions, files: catalogue } } = require('./template-origin.js');
  if (found.version !== '6.0.0' || !versions.includes(found.version))
    throw new Error('No verified catalogue for this earlier global installation. Nothing was changed.');
  const units = {};
  for (const [key, old] of Object.entries(found.units)) {
    if (!/^(skills|commands|agents|rules)\/[a-z0-9.-]+$/.test(key) || !valid(key) || !old?.files) continue;
    const kind = key.startsWith('skills/') ? 'skill' : 'settings';
    if (kind !== old.kind) continue;
    const files = Object.fromEntries(Object.entries(old.files)
      .filter(([name]) => (kind === 'skill' ? valid(name) : name === '') && Object.hasOwn(catalogue, `global:${target(key, name)}`)));
    if (Object.keys(files).length) units[key] = { kind, files };
  }
  return { version: found.version, units };
}
function validateState(dir, state) {
  if (!state || !state.units || typeof state.units !== 'object' || Array.isArray(state.units)) throw new Error('Invalid global state; inspect backups.');
  for (const [key, unit] of Object.entries(state.units)) {
    checkKey(key);
    if (!unit || !['skill', 'settings'].includes(unit.kind) || !unit.files || typeof unit.files !== 'object' || Array.isArray(unit.files))
      throw new Error('Invalid global unit state; inspect backups.');
    for (const [name, h] of Object.entries(unit.files)) {
      if (unit.kind === 'skill') checkKey(name);
      else if (name !== '') throw new Error('Invalid settings baseline.');
      blobAt(dir, h);
    }
  }
}
function blobAt(dir, h) {
  if (!hashKey(h)) throw new Error(`Invalid recovery hash; inspect backups in ${dir}.`);
  const found = readPrivate(dir, `blobs/${h}`);
  if (!found || hash(found) !== h) throw new Error(`Missing or damaged blob ${h}; inspect backups in ${dir}.`);
  return found;
}
function lockError(dir) {
  const error = new Error(`Global lock exists at ${path.join(dir, 'lock')}. Check for a running toolkit process; if none is running, inspect recovery state and remove the stale lock manually.`);
  try {
    const bytes = readPending(dir);
    const project = bytes && decodeJournal(dir, bytes).project;
    if (project) checkHolding(project);
  } catch (e) {
    if (e.undoExplained) return withUndoMessage(error, e.message);
    error.message += ` ${e.message}`;
  }
  return error;
}
function checkLock(dir) {
  if (readPrivate(dir, 'lock')) throw lockError(dir);
}

function commandConfig(root, options, units, writes, inspection) {
  if (options.units) return null;
  const owned = commands.entries('global');
  const incoming = Object.fromEntries(Object.entries(owned).filter(([name]) =>
    !options.commandFilter || options.commandFilter(name.slice(5))));
  const exists = !inspection && directory(root);
  const reader = exists && createReader(root);
  const edit = commands.planConfig('global', inspection?.read || ((key) => cli().pathState(root, key, reader)),
    incoming, { owned, root, own: inspection?.own || (exists ? ownPaths(root) : undefined), fallback: options.commandConfigFallback });
  if (!edit) return null;
  const current = edit.problem ? {} : commands.values(edit.snap.buf?.toString('utf8') ?? '{}');
  const notices = commands.notice(edit);
  for (const [name, value] of Object.entries(owned)) {
    const before = Object.hasOwn(current, name) ? { '': current[name] === null ? null : hash(current[name]) } : {};
    const desired = Object.hasOwn(incoming, name) ? { '': hash(JSON.stringify(value)) } : {};
    const review = Boolean(edit.problem || edit.kept.includes(name));
    const classification = review ? 'unowned' : !Object.keys(desired).length ?
      (Object.keys(before).length ? 'removed+unedited' : 'removed+missing') :
      Object.keys(before).length ? 'unedited' : 'new';
    units[`commands/${name}`] = { kind: 'command', classification, review, before, incoming: desired, config: edit.key };
  }
  if (edit.write) writes.push({
    path: edit.key, before: edit.snap.sha256 || null, after: hash(edit.write),
    beforeMode: edit.snap.mode ?? null, bytes: edit.write.toString('base64'), commands: edit.changes,
  });
  return { key: edit.key, notices, observed: Object.fromEntries(Object.entries(edit.states).map(([key, state]) => [
    key, commandState(state),
  ])) };
}

const commandState = (state) => state.kind === 'file' ? [state.kind, state.sha256, state.mode, state.nlink] :
  [state.kind, state.reason ?? null];

function verifyCommandConfig(root, config, writes, recovering) {
  if (!config) return;
  const reader = directory(root) && createReader(root);
  for (const [key, expected] of Object.entries(config.observed)) {
    const state = cli().pathState(root, key, reader);
    if (json(commandState(state)) === json(expected)) continue;
    if (recovering && state.nlink === 1 && writes.some((w) => w.path === key && w.after === state.sha256)) continue;
    throw new Error(`${key} changed after review; inspect backups.`);
  }
}

// A preview is read-only. Its token covers caller context, all observed target
// bytes, incoming bytes, state bytes, the implementation, and exact operations.
function previewPlan(options) {
  const { root, state: dir } = locations(options);
  const version = options.version;
  if (!version) throw new Error('A toolkit version is required.');
  const incoming = options.globalPlan === 'none' && options.projectState ? {} : incomingUnits(options);
  const { state: saved, bytes } = stateAt(dir);
  if (!options.inspect) checkLock(dir);
  const pendingBytes = readPending(dir);
  if (pendingBytes && !options.inspect) return recoveryPreview(options, root, dir, pendingBytes, bytes);
  const state = options.legacy && !bytes ? adoptLegacy(options.legacy) : saved;
  if (!options.inspect && !options.readUnits && options.globalPlan !== 'none' && state.version &&
      cli().compareVersions(version, state.version) < 0) throw new Error('Global downgrade refused.');
  verifyProject(options.project, false, dir);
  if (options.globalPlan === 'none') {
    if (options.readUnits) return { units: {} };
    return finishPreview({ root, dir, version, units: {}, writes: [], next: state,
      stateHash: bytes ? hash(bytes) : null, context: options.context || null,
      project: options.project || null, globalPlan: 'none',
      observed: options.projectState ? null : observeGlobal(root, state.units, incoming), operation: 'update' });
  }
  const units = {}, writes = [], next = JSON.parse(json(state));
  next.version = version;
  if (options.legacy && options.context?.migration && !options.context.migration.project)
    next.globalOnlyUpgrade = options.context.checkout;
  // Availability reads can ignore linked units without ignoring a transaction.
  const inspection = (options.inspect || options.readUnits) && inspectRoot(root);
  for (const key of [...new Set([...Object.keys(state.units), ...Object.keys(incoming)])].sort()) {
    checkKey(key);
    const old = state.units[key], fresh = incoming[key];
    const kind = (fresh || old).kind;
    if (!['skill', 'settings'].includes(kind) || (old && fresh && old.kind !== fresh.kind)) throw new Error(`Invalid unit kind: ${key}`);
    const disk = inspection ? inspection.unit(key, kind, unitNames(old, fresh)) : unitContents(root, key, kind);
    const before = Object.fromEntries(Object.entries(disk.files).map(([name, st]) => [name, st.sha256]));
    const prior = old ? old.files : {};
    const after = fresh ? baseline(fresh.files) : {};
    const endings = Object.fromEntries(Object.entries(disk.files).map(([name, file]) => [name, crlfDigest(file.buf)]));
    const edited = old && (Object.entries(prior).some(([name, h]) =>
      (before[name] !== h && endings[name] !== h) || !cleanGlobal(key, name, h, after[name])) ||
      (options.legacy && !fresh && Object.keys(before).some((name) => !Object.hasOwn(prior, name))));
    const changed = json(stable(prior)) !== json(stable(after));
    const collision = old && fresh && Object.keys(after).some((name) => !Object.hasOwn(prior, name) && Object.hasOwn(before, name));
    let classification;
    if (disk.blocked || (!old && disk.present)) classification = 'unowned';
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
    if (options.legacy && fresh && !['new', 'missing', 'unedited', 'unowned'].includes(classification))
      next.units[key] = { kind, version, files: after }; // Preserve the customized bytes, not the old baseline.
    if (['removed+missing', 'removed+unedited', 'removed+edited'].includes(classification)) delete next.units[key];
    if (['new', 'missing', 'unedited'].includes(classification)) {
      next.units[key] = { kind, version, files: after };
      for (const name of new Set([...Object.keys(prior), ...Object.keys(after)])) {
        const content = preserveCRLF(fresh.files[name], endings[name]);
        const desired = content ? hash(content) : null;
        if ((before[name] || null) === desired) continue;
        writes.push({ path: target(key, name), before: before[name] || null, after: desired,
          beforeMode: disk.files[name]?.mode ?? null,
          bytes: content ? content.toString('base64') : null });
      }
    }
    if (classification === 'removed+unedited') {
      for (const name of Object.keys(prior)) writes.push({ path: target(key, name), before: before[name], beforeMode: disk.files[name]?.mode ?? null, after: null, bytes: null });
    }
  }
  const config = commandConfig(root, options, units, writes, inspection);
  if (options.readUnits) return { units };
  return finishPreview({ root, dir, version, units, writes, next, config, stateHash: bytes ? hash(bytes) : null,
    context: options.context || null, project: options.project || null, incoming, operation: 'update' });
}
function observeGlobal(root, old, incoming) {
  const { read, unit } = inspectRoot(root);
  const units = Object.fromEntries([...new Set([...Object.keys(old), ...Object.keys(incoming)])].map((key) => {
    const { present, blocked, files } = unit(key, (incoming[key] || old[key]).kind, unitNames(old[key], incoming[key]));
    return [key, [present, blocked, Object.fromEntries(Object.entries(files).map(([name, st]) => [name, commandState(st)]))]];
  }));
  const configs = Object.fromEntries(commands.GLOBAL_CONFIGS.map((key) => [key, commandState(read(key))]));
  return { units, configs };
}
function finishPreview(plan) {
  plan.stateMode = plan.stateHash ? snapshot(plan.dir, 'state.json').mode : null;
  const blobs = { ...(plan.blobs || {}) };
  for (const unit of Object.values(plan.incoming || {})) for (const b of Object.values(unit.files)) blobs[hash(b)] = b.toString('base64');
  delete plan.incoming;
  plan.blobs = blobs;
  plan.logic = hash(Buffer.concat([__filename, './opencode-commands.js', './template-origin.js', './v7-setup.js']
    .map((file) => fs.readFileSync(path.resolve(__dirname, file)))));
  plan.token = digest(plan);
  return plan;
}

function resolvePlan(options) {
  const { root, state: dir } = locations(options);
  const incoming = normalize(options.units || packaged(options.source));
  const { state, bytes } = stateAt(dir);
  checkLock(dir);
  const pending = readPending(dir);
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

function newJournalFor(plan) {
  const withoutBytes = ({ bytes, ...w }) => w;
  const journal = {
    format: JOURNAL_FORMAT, root: plan.root, version: plan.version, context: plan.context, units: plan.units,
    writes: plan.writes.map(withoutBytes), next: plan.next, stateHash: plan.stateHash, stateMode: plan.stateMode, item: plan.item || null,
    ...(plan.config ? { config: plan.config } : {}),
    project: plan.project ? { root: plan.project.root, writes: plan.project.writes.map(withoutBytes), held: null,
      ...(plan.project.config ? { config: plan.project.config } : {}),
      ...(plan.project.guards ? { guards: plan.project.guards } : {}),
      ...(plan.project.review ? { review: plan.project.review } : {}) } : null,
    ...(plan.globalPlan === 'none' ? { globalPlan: 'none' } : {}),
  };
  // Reserve enough room to record even the longest holding path before
  // moving a project file. mkdtemp supplies six characters after removing-.
  if (journal.project) {
    let largest = null;
    for (const w of journal.project.writes) {
      if (w.after !== null) continue;
      const possible = `.nitm/removing-XXXXXX/${w.path}`;
      if (!largest || Buffer.byteLength(json(possible)) > Buffer.byteLength(json(largest))) largest = possible;
    }
    if (largest) encodeJournal({ ...journal, project: { ...journal.project, held: largest } });
  }
  return encodeJournal(journal);
}
function encodeJournal(journal) {
  return jsonBytes('pending.json', { ...journal, digest: digest(journal) });
}
function decodeJournal(dir, bytes) {
  const invalid = () => withManualUndo(new Error(`Damaged or unsupported pending.json in ${dir}. Use manual recovery.`), dir);
  let pending;
  try { pending = JSON.parse(bytes); } catch (_) { throw invalid(); }
  if (!pending || pending.format !== JOURNAL_FORMAT || !Array.isArray(pending.writes) ||
      (pending.project !== null && (!pending.project || typeof pending.project.root !== 'string' ||
        !path.isAbsolute(pending.project.root) || !Array.isArray(pending.project.writes)))) throw invalid();
  const { digest: checksum, ...journal } = pending;
  try { if (checksum === digest(journal)) return journal; } catch (_) { /* damaged */ }
  throw invalid();
}
function recoveryWrites(dir, pending) {
  const hydrate = (writes) => writes.map((w) => {
    if (w.before !== null) blobAt(dir, w.before);
    return { ...w, bytes: w.after === null ? null : blobAt(dir, w.after).toString('base64') };
  });
  if (pending.globalPlan !== 'none') validateState(dir, pending.next);
  return { writes: hydrate(pending.writes),
    project: pending.project ? { ...pending.project, writes: hydrate(pending.project.writes) } : null };
}
function heldPath(project, key) {
  const original = typeof key === 'string' && /^\.nitm\/removing-[A-Za-z0-9]{6}\/([\s\S]+)$/.exec(key);
  if (!original || !valid(key) || !project.writes.some((w) => w.after === null && w.path === original[1]))
    throw new Error('Invalid holding path; inspect backups and recover manually.');
  return path.join(project.root, key);
}
function checkHolding(project) {
  if (project.held === null) return;
  const file = heldPath(project, project.held);
  try {
    if (!directory(path.dirname(file))) return;
    fs.lstatSync(file);
  } catch (error) { if (error.code === 'ENOENT') return; }
  throw new Error(`Held file or unreadable holding path: ${file}. Restore or move it to safety, then run a fresh preview.`);
}
function recoveryPreview(options, root, dir, pendingBytes, stateBytes) {
  const pending = decodeJournal(dir, pendingBytes);
  try { return resumePlan(options, root, dir, pending, pendingBytes, stateBytes); }
  catch (error) { throw withUndo(error, dir, pending); }
}
function resumePlan(options, root, dir, pending, pendingBytes, stateBytes) {
  if (pending.project) checkHolding(pending.project);
  if (options.readUnits || pending.root !== root || pending.version !== options.version || (pending.item || null) !== (options.item || null) ||
      (pending.globalPlan || null) !== (options.globalPlan || null) ||
      json(stable(pending.context)) !== json(stable(options.context || null)))
    throw new Error(`Interrupted operation differs; use the original toolkit version and options, or inspect backups in ${dir} for manual recovery.`);
  for (const w of pending.writes) {
    const now = describe(snapshot(root, w.path));
    if (now !== w.before && now !== w.after) throw new Error(`${w.path} matches neither interrupted state; inspect backups in ${dir}.`);
  }
  const recovered = recoveryWrites(dir, pending);
  verifyProject(recovered.project, true, dir);
  verifyOwnedWrites(root, pending.writes);
  verifyUnits(root, pending.units, pending.writes, true);
  verifyCommandConfig(root, pending.config, pending.writes, true);
  const current = stateBytes ? hash(stateBytes) : null;
  if (current !== pending.stateHash && (pending.globalPlan === 'none' || current !== hash(Buffer.from(json(pending.next) + '\n'))))
    throw new Error(`Global state changed during interruption; inspect backups in ${dir}.`);
  return finishPreview({ root, dir, version: pending.version, units: pending.units, next: pending.next, ...recovered,
    stateHash: current, context: pending.context, operation: 'recovery', pendingHash: hash(pendingBytes),
    ...(pending.config ? { config: pending.config } : {}),
    ...(options.recoveryJobs ? { recoveryJobs: options.recoveryJobs } : {}),
    ...(pending.globalPlan === 'none' ? { globalPlan: 'none',
      observed: options.projectState ? null : observeGlobal(root, pending.next.units, incomingUnits(options)) } : {}) });
}
function verifyOwnedWrites(root, writes) {
  if (!directory(root)) return;
  const own = ownPaths(root);
  for (const w of writes) {
    if (!own(w.path)) throw new Error(`${w.path} is in a nested repository, mount, or otherwise not owned by this install; it was kept.`);
  }
}
function verifyProject(project, recovering, dir) {
  if (!project) return;
  if (!path.isAbsolute(project.root) || !Array.isArray(project.writes))
    throw new Error('Invalid project transaction.');
  directory(project.root);
  verifyCommandConfig(project.root, project.config, project.writes, recovering);
  const own = ownPaths(project.root);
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
    if (process.platform !== 'win32' && w.beforeMode != null && now === w.before && s.mode !== w.beforeMode)
      throw new Error(`${w.path} mode changed; preview again.`);
    if (!own(w.path)) throw new Error(`${w.path} is in a nested repository, mount, or otherwise not owned by this project; it was kept.`);
    if (s.kind === 'file' && cli().guardLinks({ action: 'update', snap: s }).action === 'conflict')
      throw new Error(`Hard-linked target: ${w.path}`);
  }
}
function verifyUnits(root, units, writes, recovering) {
  const byPath = new Map(writes.map((w) => [w.path, w]));
  for (const [key, unit] of Object.entries(units)) {
    if (unit.kind === 'command') continue; // The config container holds the guarded bytes.
    const disk = unitContents(root, key, unit.kind);
    const names = new Set([...Object.keys(unit.before), ...Object.keys(disk.files)]);
    for (const name of names) {
      const observed = disk.files[name] ? disk.files[name].sha256 : null;
      const before = unit.before[name] || null;
      const write = byPath.get(target(key, name));
      if (observed !== before && !(recovering && write && observed === write.after))
        throw new Error(`${target(key, name)} changed after review; inspect backups.`);
      if (process.platform !== 'win32' && write?.beforeMode != null && observed === before && disk.files[name]?.mode !== write.beforeMode)
        throw new Error(`${target(key, name)} mode changed; preview again.`);
    }
  }
}
function atomic(dir, key, bytes, mode, beforeRename) {
  checkKey(key);
  const dest = path.join(dir, ...key.split('/'));
  directory(path.dirname(dest), true);
  const tmp = path.join(path.dirname(dest), `.nitm-${crypto.randomBytes(12).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode });
    fs.chmodSync(tmp, mode);
    if (beforeRename) beforeRename();
    fs.renameSync(tmp, dest);
  } finally { try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
}
function privateWrite(dir, key, bytes) {
  boundedBytes(key, bytes);
  directory(dir, true, true);
  const parent = path.dirname(path.join(dir, key));
  if (parent !== dir) {
    directory(parent, true, true);
  }
  atomic(dir, key, bytes, 0o600);
}
function stagedBlobs(plan) {
  const staged = new Map();
  function add(h, base64) {
    const bytes = boundedBytes(`blobs/${h}`, Buffer.from(base64, 'base64'));
    if (hash(bytes) !== h) throw new Error(`Staged blob ${h} does not match the review.`);
    staged.set(h, bytes);
  }
  for (const [h, bytes] of Object.entries(plan.blobs)) add(h, bytes);
  for (const w of [...plan.writes, ...(plan.project?.writes || [])]) if (w.after !== null) add(w.after, w.bytes);
  return staged;
}
function pruneBlobs(dir) {
  // Only under the installer lock, after the journal has gone. If the
  // remaining references can't be read confidently, leave every blob alone.
  try {
    if (readPending(dir) || !directory(path.join(dir, 'blobs'), false, true)) return;
    const state = parse(readPrivate(dir, 'state.json'), { units: {} });
    validateState(dir, state);
    const live = new Set(Object.values(state.units).flatMap((unit) => Object.values(unit.files)));
    for (const h of fs.readdirSync(path.join(dir, 'blobs'))) {
      if (!hashKey(h) || live.has(h)) continue;
      try {
        const key = `blobs/${h}`;
        const before = snapshot(dir, key);
        if (before.kind !== 'file' || before.nlink !== 1 || nonPrivateMode(before.mode) || before.sha256 !== h) continue;
        if (cli().sameState(before, snapshot(dir, key))) fs.unlinkSync(path.join(dir, key));
      } catch (_) { /* an unsafe or concurrently changed entry stays */ }
    }
  } catch (_) { /* a closed transaction is still complete */ }
}
const undoConfigCommand = 'npx nitm-ai-assisted-dev-toolkit undo-config <backup-directory>';
const restoreInstructions = `With no installer running, use restore.json: for entries with "commands", run \`${undoConfigCommand}\` to preview, then repeat it with --expect <token>; do not copy over an edited config. For other files and state.json, leave entries already matching "before" alone. For entries matching "after", copy the saved project/, global/, or state.json bytes to the recorded destination; remove an addition only if "before" is null. For every restored or already matching file, restore its recorded beforeMode (ignored on Windows). Stop if anything matches neither hash. Originals of files replaced by a later review or skill shortening are in the project's .nitm/backups/.`;
function receiptBackup(dir, id) {
  if (!hashKey(id)) throw new Error('Invalid review backup ID.');
  return path.join(dir, UPGRADE_BACKUPS, `review-${id}`);
}
function backupDetails(dir, pending) {
  const entries = { project: pending.project?.writes || [], global: pending.writes };
  const roots = { project: pending.project?.root || null, global: pending.root };
  const records = Object.fromEntries(Object.entries(entries).map(([scope, writes]) =>
    [scope, writes.map(({ path, before, after, beforeMode, commands }) => ({
      path, before, after, beforeMode: beforeMode ?? null, ...(commands ? { commands } : {}),
    }))]));
  const state = pending.globalPlan === 'none' ? null : {
    path: path.join(dir, 'state.json'), before: pending.stateHash, beforeMode: pending.stateMode ?? null, after: hash(jsonBytes('state.json', pending.next)),
  };
  // The receipt names this folder, so its own after hash cannot name the folder.
  const backupId = pending.project?.review?.backupId;
  const index = jsonBytes('restore.json', { roots, files: records, state, ...(backupId ? { backupId } : {}),
    ...(Object.values(entries).some((writes) => writes.some((w) => w.commands)) ? { undoConfig: undoConfigCommand } : {}) });
  return { entries, state, index, backupId, folder: backupId ? receiptBackup(dir, backupId) : path.join(dir, UPGRADE_BACKUPS, hash(index)) };
}
function withUndoMessage(error, message) {
  return Object.assign(new Error(`${error.message}\n${message}`, { cause: error }), { undoExplained: true });
}
function withManualUndo(error, dir) {
  return withUndoMessage(error, [
    `Upgrade backups: ${path.join(dir, UPGRADE_BACKUPS)}`,
    'With no installer running, find this upgrade’s backup. The SHA-256 of restore.json must match restore.sha256 or, when that file is absent, the folder name. Each non-null "before" hash must match its saved original in project/, global/, or state.json. If you cannot identify a complete matching backup, stop.',
    'Check the destinations and current hashes using restore.json (null means missing). For entries with "commands" use undo-config; do not copy over an edited config. For other files matching neither hash, copy them aside and verify the copies before undoing those edits. Leave "before" matches alone; otherwise copy back the saved original, or remove the file if "before" is null.',
    'Restore each recorded beforeMode (ignored on Windows); originals of files replaced by a later review or skill shortening are in the project’s .nitm/backups/.',
    `Verify the rollback, then move ${path.join(dir, 'pending.json')} aside to an unused name. Clear only a stale installer lock and run a fresh preview.`,
  ].join('\n'));
}
function withUndo(error, dir, pending) {
  if (error.undoExplained || !retainBackup(pending)) return error;
  const backup = backupDetails(dir, pending).folder;
  return withUndoMessage(error, `Restorable backup: ${backup}\nTo undo the interrupted ${pending.context?.migration ? 'upgrade' : 'operation'}, first verify no installer is running. For any file without "commands" matching neither recorded hash, copy that file aside to a new safe path before restoring. Verify that copy before choosing whether to undo that edit in place. ${restoreInstructions} Move any reported held file to safety. After verifying the rollback, move ${path.join(dir, 'pending.json')} aside and clear only the stale installer lock.`);
}
// Also covers refusals before a planner decodes its journal (locks, state and caller preflight).
function explainPendingRefusal(error, dir = locations({ xdg: null }).state) {
  if (error.undoExplained) return error;
  try {
    const bytes = readPending(dir);
    if (bytes) return withUndo(error, dir, decodeJournal(dir, bytes));
  } catch (journalError) {
    if (journalError.undoExplained) return withUndoMessage(error, journalError.message);
  }
  return error;
}
function reviewedOperation(operation) {
  return (options) => {
    try { return operation(options); }
    catch (error) { throw explainPendingRefusal(error, locations({ ...options, xdg: null }).state); }
  };
}
const retainBackup = (pending) => pending.context?.migration ||
  [...pending.writes, ...(pending.project?.writes || [])].some((w) => w.commands);

function retainUpgradeBackup(dir, pending, beforeState) {
  const { entries, state, index, backupId, folder } = backupDetails(dir, pending);
  const keep = (key, bytes) => {
    const old = readPrivate(folder, key);
    if (!old) privateWrite(folder, key, bytes);
    else if (!old.equals(bytes)) throw new Error(`Backup ${key} changed; inspect ${folder}.`);
  };
  for (const [scope, writes] of Object.entries(entries)) for (const w of writes) {
    checkKey(w.path);
    if (w.before !== null) keep(`${scope}/${w.path}`, blobAt(dir, w.before));
  }
  if (state?.before) {
    if (beforeState && hash(beforeState) === state.before) keep('state.json', beforeState);
    else {
      const saved = readPrivate(folder, 'state.json');
      if (!saved || hash(saved) !== state.before) throw new Error(`Missing or damaged original state backup in ${folder}.`);
    }
  }
  keep('restore.json', index);
  if (backupId) keep('restore.sha256', Buffer.from(`${hash(index)}\n`));
  return folder;
}

function undoConfig(backup, cwd, expect) {
  const home = locations({ xdg: null });
  const project = locations({ projectState: fs.realpathSync(cwd) });
  backup = path.resolve(backup);
  const state = path.dirname(path.dirname(backup));
  if (![home.state, project.state].includes(state) || path.basename(path.dirname(backup)) !== UPGRADE_BACKUPS)
    throw new Error('Provide a toolkit backup for this checkout or home.');
  checkLock(state);
  const index = readPrivate(backup, 'restore.json');
  const checksum = path.basename(backup).startsWith('review-')
    ? readPrivate(backup, 'restore.sha256')?.toString('utf8').trim() : path.basename(backup);
  if (!index || hash(index) !== checksum) throw new Error('The backup restore index is missing or damaged.');
  const { roots, files, backupId } = JSON.parse(index);
  if (path.basename(backup).startsWith('review-') && receiptBackup(state, backupId) !== backup)
    throw new Error('The backup restore index does not belong to this folder.');
  const writes = [], kept = [];
  for (const scope of ['project', 'global']) for (const w of files[scope]) {
    if (!w.commands) continue;
    const root = scope === 'project' ? project.root : home.root;
    const allowed = scope === 'project' ? commands.PROJECT_CONFIGS : commands.GLOBAL_CONFIGS;
    if ((scope === 'global' && state !== home.state) || roots[scope] !== root ||
        !allowed.includes(w.path) || !ownPaths(root)(w.path)) throw new Error(`Unsafe config backup target: ${w.path}`);
    const snap = snapshot(root, w.path), now = describe(snap);
    if (snap.nlink > 1) throw new Error(`Hard-linked config: ${w.path}`);
    let original = null;
    if (w.before !== null) {
      original = readPrivate(backup, `${scope}/${w.path}`);
      if (!original || hash(original) !== w.before) throw new Error(`Missing or damaged config backup: ${w.path}`);
    }
    if (now === w.before || now === null) continue;
    if (!commands.configWritable(snap, path.join(root, w.path))) {
      kept.push(`${scope} ${w.path}: kept; config is read-only or not writable`);
      continue;
    }
    let bytes = original;
    if (now !== w.after) {
      if (!Object.keys(w.commands).length) continue;
      const text = snap.buf.toString('utf8');
      if (!Buffer.from(text).equals(snap.buf)) throw new Error(`Config is no longer UTF-8: ${w.path}`);
      const result = commands.undoEdit(text, w.commands);
      kept.push(...result.kept.map((name) => `${scope} ${w.path}: kept ${name}`));
      if (result.text === text) continue;
      bytes = Buffer.from(result.text);
    }
    if (bytes && bytes.length > MAX_FILE_BYTES) {
      kept.push(`${scope} ${w.path}: kept; undo would exceed the config size limit`);
      continue;
    }
    writes.push({ scope, root, path: w.path, snap, bytes, mode: now === w.after ? w.beforeMode : snap.mode });
  }
  const token = digest({ backup, kept, writes: writes.map((w) => [w.root, w.path, w.snap.sha256,
    w.snap.mode, w.bytes && hash(w.bytes), w.mode]) });
  const plan = { token, kept, writes: writes.map((w) => `${w.scope} ${w.path}: ${w.bytes ? 'restore' : 'remove'}`) };
  if (expect === undefined) return plan;
  if (token !== expect) throw new Error('Undo Review token mismatch; preview again. Nothing was written.');
  const lock = path.join(state, 'lock');
  fs.closeSync(fs.openSync(lock, 'wx', 0o600));
  try {
    const assertSafe = (w) => {
      if (!ownPaths(w.root)(w.path) || !cli().sameState(w.snap, snapshot(w.root, w.path)))
        throw new Error(`${w.path} changed after review; preview again.`);
      if (!commands.configWritable(w.snap, path.join(w.root, w.path)))
        throw new Error(`${w.path} is read-only or not writable; it was kept.`);
    };
    writes.forEach(assertSafe);
    for (const w of writes) {
      if (w.bytes) atomic(w.root, w.path, w.bytes, w.mode ?? w.snap.mode, () => assertSafe(w));
      else {
        assertSafe(w);
        fs.unlinkSync(path.join(w.root, w.path));
      }
    }
  } finally { fs.unlinkSync(lock); }
  return plan;
}
// Whether applying this plan would write anything.
function changesAnything(plan) {
  return plan.operation === 'recovery' || Boolean(plan.context?.migration) || Boolean(plan.writes.length) ||
    Boolean(plan.project?.writes.length) ||
    (plan.globalPlan !== 'none' && hash(jsonBytes('state.json', plan.next)) !== plan.stateHash);
}
function applyPlan(options) {
  if (options.inspect || options.readUnits) throw new Error('Global inspection cannot be applied.');
  // Check token before creating even the lock or state directory.
  const plan = options.item ? resolvePlan(options) : previewPlan(options);
  if (!options.expect || options.expect !== plan.token) throw new Error('Review token mismatch; preview again. Nothing was written.');
  if (plan.project && !options.projectStep) throw new Error('Project transaction requires a projectStep callback.');
  if (options.contextCheck && json(stable(options.contextCheck())) !== json(stable(plan.context)))
    throw new Error('Review token context changed; preview again. Nothing was written.');
  const recovering = plan.operation === 'recovery';
  const nextState = plan.globalPlan === 'none' ? null : jsonBytes('state.json', plan.next);
  if (!changesAnything(plan)) {
    if (options.beforeWrite) options.beforeWrite();
    return plan;
  }
  const newJournal = recovering ? null : newJournalFor(plan);
  const staged = recovering ? null : stagedBlobs(plan);
  directory(plan.dir, true, true);
  let fd;
  try { fd = fs.openSync(path.join(plan.dir, 'lock'), 'wx', 0o600); }
  catch (e) { if (e.code === 'EEXIST') throw lockError(plan.dir); throw e; }
  fs.closeSync(fd);
  let retainLock = false;
  let prune = false;
  let started = recovering;
  let pending;
  try {
    if (options.contextCheck && json(stable(options.contextCheck())) !== json(stable(plan.context)))
      throw new Error('Review token context changed; preview again. Nothing was written.');
    // Rebuild under the lock, permitting our own lock in the read-only planner.
    const stateNow = readPrivate(plan.dir, 'state.json');
    if ((stateNow ? hash(stateNow) : null) !== plan.stateHash) throw new Error('Global state changed after preview.');
    if (process.platform !== 'win32' && stateNow && snapshot(plan.dir, 'state.json').mode !== plan.stateMode)
      throw new Error('Global state mode changed after preview.');
    if (plan.observed && digest(observeGlobal(plan.root, plan.next.units, incomingUnits(options))) !== digest(plan.observed))
      throw new Error('Global files changed after preview.');
    verifyUnits(plan.root, plan.units, plan.writes, plan.operation === 'recovery');
    verifyCommandConfig(plan.root, plan.config, plan.writes, recovering);
    verifyProject(plan.project, plan.operation === 'recovery', plan.dir);
    for (const w of plan.writes) {
      const s = snapshot(plan.root, w.path), now = describe(s);
      if (plan.operation === 'recovery' ? now !== w.before && now !== w.after : now !== w.before)
        throw new Error(`${w.path} changed after preview; inspect backups in ${plan.dir}.`);
      if (s.kind === 'file' && cli().guardLinks({ action: 'update', snap: s }).action === 'conflict') throw new Error(`Hard-linked target: ${w.path}`);
    }
    const existing = readPending(plan.dir);
    if (recovering ? !existing || hash(existing) !== plan.pendingHash : Boolean(existing))
      throw new Error('Interrupted transaction changed after review; preview again.');
    pending = decodeJournal(plan.dir, recovering ? existing : newJournal);
    if (pending.project) checkHolding(pending.project);
    if (staged) {
      // Backups and reviewed bytes are durable before pending records a write.
      for (const [root, writes] of [[plan.root, plan.writes], ...(plan.project ? [[plan.project.root, plan.project.writes]] : [])]) {
        for (const w of writes) {
          if (w.before === null) continue;
          const snap = snapshot(root, w.path);
          if (snap.kind !== 'file' || snap.sha256 !== w.before) throw new Error(`${w.path} changed before backup; preview again.`);
          if (process.platform !== 'win32' && w.beforeMode != null && snap.mode !== w.beforeMode)
            throw new Error(`${w.path} mode changed before backup; preview again.`);
          staged.set(w.before, snap.buf);
        }
      }
      prune = true;
      for (const [h, bytes] of staged) {
        const prior = readPrivate(plan.dir, `blobs/${h}`);
        if (!prior) privateWrite(plan.dir, `blobs/${h}`, bytes);
        else if (hash(prior) !== h) throw new Error(`Damaged blob ${h}; inspect backups in ${plan.dir}.`);
      }
    }
    const { project, writes } = recoveryWrites(plan.dir, pending);
    if (options.beforeWrite) options.beforeWrite();
    verifyOwnedWrites(plan.root, writes);
    verifyProject(project, recovering, plan.dir);
    if (retainBackup(pending)) plan.retainedBackup = retainUpgradeBackup(plan.dir, pending, stateNow);
    if (newJournal) {
      privateWrite(plan.dir, 'pending.json', newJournal);
      started = true;
    }
    for (const w of writes) {
      const s = snapshot(plan.root, w.path), now = describe(s);
      if (now === w.after) continue;
      if (process.platform !== 'win32' && w.beforeMode != null && now === w.before && s.mode !== w.beforeMode)
        throw new Error(`${w.path} mode changed; preview again.`);
      const assertSafe = () => {
        if (directory(plan.root) && !ownPaths(plan.root)(w.path))
          throw new Error(`${w.path} is in a nested repository, mount, or otherwise not owned by this install; it was kept.`);
        const actual = snapshot(plan.root, w.path);
        if (now !== w.before || !cli().sameState(s, actual) || (actual.kind === 'file' && actual.nlink > 1))
          throw new Error(`${w.path} changed; inspect backups in ${plan.dir}.`);
        if (w.commands && !commands.configWritable(actual, path.join(plan.root, w.path)))
          throw new Error(`${w.path} is read-only or not writable; it was kept.`);
      };
      assertSafe();
      if (w.after === null) fs.unlinkSync(path.join(plan.root, ...w.path.split('/')));
      else atomic(plan.root, w.path, Buffer.from(w.bytes, 'base64'), w.commands ? w.beforeMode ?? 0o644 : 0o644, assertSafe);
      if (options.afterWrite) options.afterWrite(w);
    }
    if (nextState) privateWrite(plan.dir, 'state.json', nextState);
    if (project) {
      const recordHold = (held) => {
        heldPath(project, held);
        pending.project.held = held;
        privateWrite(plan.dir, 'pending.json', encodeJournal(pending));
      };
      try { options.projectStep(project, { state: plan.dir, readBlob: (h) => blobAt(plan.dir, h), recordHold }); }
      catch (e) {
        retainLock = true;
        const held = e.held && valid(e.held) ? ` Held file: ${path.join(project.root, e.held)}.` : '';
        throw new Error(`${e.message}${held} Inspect backups in ${plan.dir}; check for a running process and remove the lock manually before a fresh preview.`, { cause: e });
      }
      for (const w of project.writes) {
        if (describe(snapshot(project.root, w.path)) !== w.after)
          throw new Error(`${w.path} was not applied; inspect backups in ${plan.dir}.`);
      }
    }
    prune = true;
    fs.unlinkSync(path.join(plan.dir, 'pending.json'));
    return plan;
  } catch (error) {
    throw started && pending ? withUndo(error, plan.dir, pending) : error;
  } finally {
    if (!retainLock) {
      if (prune) pruneBlobs(plan.dir);
      fs.unlinkSync(path.join(plan.dir, 'lock'));
    }
  }
}

module.exports = { changesAnything, locations, packaged, commandState, undoConfigCommand, receiptBackup, preview: reviewedOperation(previewPlan), resolvePreview: reviewedOperation(resolvePlan),
  apply: reviewedOperation(applyPlan), pendingProject, legacyState, completedGlobalUpgrade, restoreInstructions, explainPendingRefusal, undoConfig };
