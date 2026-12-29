'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const globalInstall = require('../bin/global');
const symlink = require('./helpers/symlink.js');

function fixture(t, key = 'skills/example') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-global-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, '.config', 'opencode');
  const options = { home, root, xdg: path.join(home, '.config'), version: '6.0.0' };
  const units = (files) => ({ [key]: { kind: 'skill', files } });
  const file = (name) => path.join(root, key, name);
  const write = (name, data) => { fs.mkdirSync(path.dirname(file(name)), { recursive: true }); fs.writeFileSync(file(name), data); };
  const apply = (opts) => { const p = globalInstall.preview(opts); globalInstall.apply({ ...opts, expect: p.token }); return p; };
  return { home, root, options, key, units, file, write, apply };
}
function projectOnlyFixture(t) {
  const f = fixture(t), base = { ...f.options, units: f.units({ a: 'global' }) };
  f.apply(base);
  const project = path.join(f.home, 'project'), state = globalInstall.locations(base).state;
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'file'), 'before');
  const hash = (data) => crypto.createHash('sha256').update(data).digest('hex');
  const before = hash('before'), after = hash('after');
  const o = { ...base, units: {}, globalPlan: 'none', project: { root: project, writes: [
    { path: 'file', before, after, backup: `blobs/${before}`, bytes: Buffer.from('after').toString('base64') },
  ] } };
  const snapshot = () => {
    const result = {};
    function walk(dir, prefix) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const key = path.join(prefix, entry.name), full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, key);
        else result[key] = hash(fs.readFileSync(full));
      }
    }
    walk(f.root, 'global');
    result.state = hash(fs.readFileSync(path.join(state, 'state.json')));
    return result;
  };
  return { f, o, state, project, snapshot };
}

test('project-only review tracks owned units and config, not foreign files', (t) => {
  const { f, o } = projectOnlyFixture(t);
  const config = path.join(f.root, 'opencode.json');
  fs.writeFileSync(config, '{}');
  const preview = globalInstall.preview(o);
  f.write('untracked', 'foreign companion');
  fs.writeFileSync(path.join(f.root, 'volatile.sqlite'), 'changing');
  assert.equal(globalInstall.preview(o).token, preview.token);
  f.write('a', 'changed owner bytes');
  assert.notEqual(globalInstall.preview(o).token, preview.token);
  f.write('a', 'global');
  fs.writeFileSync(config, '{"plugin":[]}');
  assert.notEqual(globalInstall.preview(o).token, preview.token);
  fs.writeFileSync(config, '{}');
  let checks = 0;
  assert.throws(() => globalInstall.apply({ ...o, expect: preview.token, contextCheck() {
    if (++checks === 2) f.write('a', 'changed under the lock');
    return null;
  }, projectStep() { assert.fail('project must not be written'); } }), /Global files changed after preview/);
});

test('foreign skill links stay in global mode; a link at a write target is refused', (t) => {
  const f = fixture(t), external = path.join(f.home, 'external');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'SKILL.md'), 'operator');
  fs.mkdirSync(path.join(f.root, 'skills'), { recursive: true });
  const personal = path.join(f.root, 'skills/personal');
  if (!symlink(t, external, personal, 'dir')) return;
  const o = { ...f.options, units: f.units({ 'SKILL.md': 'toolkit' }) };
  f.apply(o);
  assert.deepEqual(Object.keys(globalInstall.preview({ ...o, readUnits: true })), ['units']);
  assert.equal(fs.readlinkSync(personal), external);
  assert.equal(fs.readFileSync(path.join(external, 'SKILL.md'), 'utf8'), 'operator');
  fs.rmSync(path.join(f.root, f.key), { recursive: true });
  if (!symlink(t, external, path.join(f.root, f.key), 'dir')) return;
  assert.equal(globalInstall.preview({ ...o, inspect: true }).units[f.key].classification, 'unowned');
  assert.throws(() => globalInstall.preview(o), /Unsafe directory/);
});

test('global updates and additions recheck ownership at the filesystem write', (t) => {
  for (const existing of [false, true]) {
    const f = fixture(t, 'skills/acli');
    const original = fs.readFileSync(path.join(__dirname, '../src/repo/.agents/skills/acli/SKILL.md'));
    const base = { ...f.options, units: f.units({ 'SKILL.md': original }) };
    f.apply(base);
    const name = existing ? 'SKILL.md' : 'new.md';
    const options = { ...base, units: f.units({ 'SKILL.md': existing ? 'replacement' : original, ...(!existing ? { [name]: 'new' } : {}) }) };
    const p = globalInstall.preview(options);
    assert.throws(() => globalInstall.apply({ ...options, expect: p.token, beforeWrite() {
      fs.mkdirSync(path.join(f.root, f.key, '.git'));
    } }), /nested repository/);
    assert.equal(fs.existsSync(path.join(globalInstall.locations(options).state, 'pending.json')), false);
    if (existing) assert.deepEqual(fs.readFileSync(f.file(name)), original);
    else assert.equal(fs.existsSync(f.file(name)), false);
  }
});

test('project ownership changes are caught before the journal is written', (t) => {
  const { o, project, state } = projectOnlyFixture(t);
  const nested = path.join(project, 'nested');
  fs.mkdirSync(nested);
  fs.renameSync(path.join(project, 'file'), path.join(nested, 'file'));
  o.project.writes[0].path = 'nested/file';
  const preview = globalInstall.preview(o);
  assert.throws(() => globalInstall.apply({ ...o, expect: preview.token,
    beforeWrite() { fs.mkdirSync(path.join(nested, '.git')); },
    projectStep() { assert.fail('should not begin the project transaction'); },
  }), /nested repository/);
  assert.equal(fs.existsSync(path.join(state, 'pending.json')), false);
});

test('ownership drift during an earlier upgrade leaves an actionable undo', (t) => {
  const f = fixture(t, 'skills/acli');
  const original = fs.readFileSync(path.join(__dirname, '../src/repo/.agents/skills/acli/SKILL.md'));
  const base = { ...f.options, units: f.units({ 'SKILL.md': original }) };
  f.apply(base);
  const state = globalInstall.locations(base).state, stateBefore = fs.readFileSync(path.join(state, 'state.json'));
  const options = { ...base, context: { migration: {} }, units: f.units({ 'SKILL.md': 'updated', 'extra.md': 'new' }) };
  const plan = globalInstall.preview(options);
  assert.throws(() => globalInstall.apply({ ...options, expect: plan.token,
    afterWrite() { fs.mkdirSync(path.join(f.root, f.key, '.git')); },
  }), /nested repository/);
  let message;
  assert.throws(() => globalInstall.preview(options), (error) => {
    message = error.message;
    return /nested repository[\s\S]*undo[\s\S]*restore\.json[\s\S]*pending\.json/i.test(message);
  });
  const backup = message.match(/Restorable backup: ([^\n]+)/)[1];
  fs.copyFileSync(path.join(backup, 'global', f.key, 'SKILL.md'), f.file('SKILL.md'));
  assert.deepEqual(fs.readFileSync(f.file('SKILL.md')), original);
  assert.deepEqual(fs.readFileSync(path.join(state, 'state.json')), stateBefore);
  assert.equal(fs.existsSync(path.join(f.root, f.key, 'extra.md')), false);
  fs.renameSync(path.join(state, 'pending.json'), path.join(state, 'abandoned.json'));
  fs.rmdirSync(path.join(f.root, f.key, '.git'));
  f.apply(options);
  assert.equal(fs.readFileSync(f.file('SKILL.md'), 'utf8'), 'updated');
});

for (const damaged of [false, true]) test(`${damaged ? 'damaged journal' : 'interrupted upgrade'} explains how to keep a later planner edit and retry`, (t) => {
  const f = fixture(t, 'agents/planner.md');
  const original = fs.readFileSync(path.join(__dirname, '../src/repo/.opencode/agents/planner.md'));
  const units = (bytes) => ({ [f.key]: { kind: 'settings', files: { '': bytes } } });
  const base = { ...f.options, units: units(original) };
  f.apply(base);
  const state = globalInstall.locations(base).state;
  const stateFile = path.join(state, 'state.json'), stateBefore = fs.readFileSync(stateFile);
  const project = path.join(f.home, 'project');
  fs.mkdirSync(project);
  const options = { ...base, context: { migration: {} }, units: units('incoming planner'),
    project: { root: project, writes: [] }, projectStep() {} };
  const plan = globalInstall.preview(options);
  assert.throws(() => globalInstall.apply({ ...options, expect: plan.token, projectStep() { throw Error('interrupt'); } }), /interrupt/);
  assert.notDeepEqual(fs.readFileSync(stateFile), stateBefore);
  const undo = /Restorable backup:[\s\S]*To undo the interrupted upgrade/;
  const lock = path.join(state, 'lock');
  assert.throws(() => globalInstall.preview(options), /Global lock exists[\s\S]*Restorable backup:/);
  fs.unlinkSync(lock);
  assert.throws(() => globalInstall.preview({ ...options, version: '7.0.1' }), undo);
  assert.throws(() => globalInstall.apply({ ...options, expect: plan.token }), undo);
  const changed = path.join(f.root, f.key);
  fs.writeFileSync(changed, 'operator edited after interruption');
  const journal = path.join(state, 'pending.json');
  const damagedBytes = JSON.stringify({ backup: path.join(f.home, 'untrusted') });
  if (damaged) {
    fs.writeFileSync(journal, damagedBytes);
    fs.writeFileSync(lock, '', { mode: 0o600 }); // Simulate the stale lock left by a crash.
  }
  let message;
  assert.throws(() => globalInstall.preview(options), (error) => {
    message = error.message;
    return damaged
      ? /Damaged or unsupported pending\.json[\s\S]*copy.*aside[\s\S]*move .*pending\.json aside/i.test(message)
      : /agents\/planner\.md[\s\S]*Restorable backup:[\s\S]*copy.*aside[\s\S]*restore/i.test(message);
  });
  const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  let backup;
  if (damaged) {
    const folders = message.match(/^Upgrade backups: (.+)$/m)[1];
    assert.equal(folders, path.join(state, 'upgrade-backups'));
    assert.doesNotMatch(message, /untrusted/);
    assert.match(message, /SHA-256.*restore\.json.*folder name.*"before" hash/i);
    fs.mkdirSync(path.join(folders, '0'.repeat(64)), { mode: 0o700 }); // An unfinished backup is not a candidate.
    const complete = fs.readdirSync(folders).filter((name) => {
      const index = path.join(folders, name, 'restore.json');
      return fs.existsSync(index) && sha256(fs.readFileSync(index)) === name;
    });
    assert.equal(complete.length, 1);
    backup = path.join(folders, complete[0]);
    assert.equal(fs.readFileSync(journal, 'utf8'), damagedBytes);
  } else backup = message.match(/Restorable backup: ([^\n]+)/)[1];
  const savedEdit = path.join(f.home, 'planner-edit.md');
  fs.copyFileSync(changed, savedEdit, fs.constants.COPYFILE_EXCL);
  const index = JSON.parse(fs.readFileSync(path.join(backup, 'restore.json')));
  for (const entry of index.files.global) {
    const target = path.join(index.roots.global, entry.path), original = path.join(backup, 'global', entry.path);
    assert.equal(sha256(fs.readFileSync(original)), entry.before);
    fs.copyFileSync(original, target);
  }
  assert.equal(sha256(fs.readFileSync(index.state.path)), index.state.after);
  assert.equal(sha256(fs.readFileSync(path.join(backup, 'state.json'))), index.state.before);
  fs.copyFileSync(path.join(backup, 'state.json'), index.state.path);
  assert.deepEqual(fs.readFileSync(changed), original);
  assert.deepEqual(fs.readFileSync(index.state.path), stateBefore);
  assert.equal(fs.readFileSync(savedEdit, 'utf8'), 'operator edited after interruption');
  const archived = path.join(state, 'abandoned.json');
  fs.renameSync(journal, archived);
  if (damaged) fs.unlinkSync(lock);
  globalInstall.apply({ ...options, expect: globalInstall.preview(options).token });
  assert.equal(fs.readFileSync(changed, 'utf8'), 'incoming planner');
  if (damaged) assert.equal(fs.readFileSync(archived, 'utf8'), damagedBytes);
  assert.equal(fs.readFileSync(savedEdit, 'utf8'), 'operator edited after interruption');
});

test('Windows private state relies on the user-folder protections rather than POSIX mode bits', (t) => {
  const f = fixture(t), o = { ...f.options, units: f.units({ a: 'current' }) };
  f.apply(o);
  const state = globalInstall.locations(o).state;
  for (const dir of [state, path.join(state, 'blobs')]) fs.chmodSync(dir, 0o755);
  for (const name of fs.readdirSync(path.join(state, 'blobs'))) fs.chmodSync(path.join(state, 'blobs', name), 0o644);
  fs.chmodSync(path.join(state, 'state.json'), 0o644);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try { assert.equal(globalInstall.preview(o).writes.length, 0); }
  finally { Object.defineProperty(process, 'platform', platform); }
});

test('global exact CRLF copies update in CRLF; mixed and lone CR stay customized', (t) => {
  const original = fs.readFileSync(path.join(__dirname, '../src/repo/.agents/skills/acli/SKILL.md'), 'utf8');
  for (const variant of ['crlf', 'mixed', 'lone']) {
    const f = fixture(t, 'skills/acli');
    const o = { ...f.options, units: f.units({ 'SKILL.md': original }) };
    f.apply(o);
    const crlf = original.replace(/\n/g, '\r\n');
    const local = variant === 'mixed' ? crlf.replace('\r\n', '\n') : variant === 'lone' ? crlf.replace('\r\n', '\r') : crlf;
    f.write('SKILL.md', local);
    const p = f.apply({ ...o, units: f.units({ 'SKILL.md': 'replacement\nsecond\n' }) });
    assert.equal(p.units[f.key].classification, variant === 'crlf' ? 'unedited' : 'edited-incoming');
    assert.equal(fs.readFileSync(f.file('SKILL.md'), 'utf8'), variant === 'crlf' ? 'replacement\r\nsecond\r\n' : local);
  }
});

test('global preview refuses oversized global files and private state', (t) => {
  const f = fixture(t);
  const large = Buffer.alloc((1 << 20) + 1);
  f.write('SKILL.md', large);
  const opts = { ...f.options, units: f.units({ 'SKILL.md': 'incoming' }) };
  assert.throws(() => globalInstall.preview(opts), /size limit|too large/i);
  assert.equal(globalInstall.preview({ ...opts, inspect: true }).units[f.key].classification, 'unowned');
  fs.rmSync(path.join(f.root, f.key), { recursive: true });
  fs.mkdirSync(path.join(f.root, 'commands'), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'commands', 'example.md'), large);
  assert.throws(() => globalInstall.preview({ ...opts,
    units: { 'commands/example.md': { kind: 'settings', files: { '': 'incoming' } } } }), /size limit|too large/i);
  fs.rmSync(path.join(f.root, 'commands'), { recursive: true });
  const state = globalInstall.locations(opts).state;
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(state, 'state.json'), large, { mode: 0o600 });
  assert.throws(() => globalInstall.preview(opts), /size limit|too large/i);
});

test('oversized journal metadata and blobs fail before any installer writes', (t) => {
  for (const field of ['context', 'units']) {
    const f = fixture(t);
    const large = Buffer.alloc((1 << 20) + 1, 'a');
    const o = { ...f.options, units: f.units({ a: 'one' }) };
    if (field === 'context') o.context = { padding: large.toString() };
    else o.units = f.units({ a: large });
    assert.throws(() => {
      const plan = globalInstall.preview(o);
      globalInstall.apply({ ...o, expect: plan.token, beforeWrite() { assert.fail('installer started writing'); } });
    }, /size limit/i);
    assert.equal(fs.existsSync(globalInstall.locations(o).state), false);
    assert.equal(fs.existsSync(f.root), false);
  }
});

test('a journal just below 1 MiB recovers; a foreign version or damaged blob cannot replay it', (t) => {
  const f = fixture(t);
  const incoming = Buffer.alloc(1 << 20, 'b');
  const o = { ...f.options, context: { padding: 'x'.repeat((1 << 20) - 2048) }, units: f.units({ a: 'one', b: incoming }) };
  const p = globalInstall.preview(o), state = globalInstall.locations(o).state;
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token, afterWrite() { throw Error('interrupted'); } }), /interrupted/);
  const pending = path.join(state, 'pending.json');
  const before = fs.readFileSync(pending);
  assert.ok(before.length > (1 << 20) - 4096 && before.length <= 1 << 20, `journal size ${before.length}`);
  assert.throws(() => globalInstall.preview({ ...o, version: '7.0.0' }), /original toolkit version.*backups/i);
  assert.deepEqual(fs.readFileSync(pending), before);
  const damaged = JSON.parse(before);
  damaged.writes[1].path = 'skills/example/other';
  fs.writeFileSync(pending, JSON.stringify(damaged));
  assert.throws(() => globalInstall.preview(o), /Damaged or unsupported pending\.json.*manual recovery/i);
  fs.writeFileSync(pending, before);
  const blob = path.join(state, 'blobs', crypto.createHash('sha256').update(incoming).digest('hex'));
  fs.writeFileSync(blob, 'tampered');
  assert.throws(() => globalInstall.preview(o), /damaged blob.*backups/i);
  assert.equal(fs.existsSync(f.file('b')), false);
  fs.writeFileSync(blob, incoming);
  const recovery = globalInstall.preview(o);
  assert.notEqual(recovery.token, p.token);
  globalInstall.apply({ ...o, expect: recovery.token });
  assert.deepEqual(fs.readFileSync(f.file('b')), incoming);
});
test('project-only apply preserves global files and state', (t) => {
  const { o, state, project, snapshot } = projectOnlyFixture(t), before = snapshot();
  const p = globalInstall.preview(o);
  let ran = false;
  globalInstall.apply({ ...o, expect: p.token, projectStep(plan) {
    ran = true;
    assert.equal(fs.existsSync(path.join(state, 'lock')), true);
    const pending = JSON.parse(fs.readFileSync(path.join(state, 'pending.json')));
    assert.deepEqual(pending.writes, []);
    assert.deepEqual(pending.project.writes, plan.writes.map(({ bytes, ...w }) => w));
    fs.writeFileSync(path.join(project, 'file'), 'after');
  } });
  assert.equal(ran, true);
  assert.deepEqual(snapshot(), before);
  assert.equal(fs.existsSync(path.join(state, 'pending.json')), false);
  assert.equal(fs.existsSync(path.join(state, 'lock')), false);
});
test('project-only interruption requires fresh review and preserves global state', (t) => {
  const { o, state, project, snapshot } = projectOnlyFixture(t), before = snapshot();
  const p = globalInstall.preview(o);
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token, projectStep() {
    fs.writeFileSync(path.join(project, 'file'), 'after');
    throw Error('crash');
  } }), /manually/);
  assert.equal(fs.existsSync(path.join(state, 'lock')), true);
  assert.equal(fs.existsSync(path.join(state, 'pending.json')), true);
  assert.deepEqual(snapshot(), before);
  fs.unlinkSync(path.join(state, 'lock'));
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token, projectStep() {} }), /token/i);
  fs.writeFileSync(path.join(project, 'file'), 'diverged');
  assert.throws(() => globalInstall.preview(o), /backups/);
  fs.writeFileSync(path.join(project, 'file'), 'after');
  const recovery = globalInstall.preview(o);
  globalInstall.apply({ ...o, expect: recovery.token, projectStep() {} });
  assert.deepEqual(snapshot(), before);
  assert.equal(fs.existsSync(path.join(state, 'pending.json')), false);
  assert.equal(fs.existsSync(path.join(state, 'lock')), false);
});

test('backups referenced by a pending transaction survive interruption and are pruned after recovery', (t) => {
  const { o, state, project } = projectOnlyFixture(t);
  const p = globalInstall.preview(o);
  const backup = path.join(state, o.project.writes[0].backup);
  const expected = o.project.writes[0].after;
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token, projectStep() { throw Error('interrupted'); } }), /interrupted/);
  assert.equal(fs.readFileSync(backup, 'utf8'), 'before');
  fs.unlinkSync(path.join(state, 'lock'));
  const recovery = globalInstall.preview(o);
  const foreign = path.join(state, 'blobs', 'f'.repeat(64));
  fs.writeFileSync(foreign, 'not a blob matching its name', { mode: 0o600 });
  globalInstall.apply({ ...o, expect: recovery.token, projectStep() { fs.writeFileSync(path.join(project, 'file'), 'after'); } });
  assert.equal(fs.existsSync(backup), false);
  assert.equal(fs.existsSync(path.join(state, 'blobs', expected)), false);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'not a blob matching its name');
  const refs = JSON.parse(fs.readFileSync(path.join(state, 'state.json'))).units;
  assert.ok(fs.existsSync(path.join(state, 'blobs', refs['skills/example'].files.a)));
});

test('an abort before the journal opens prunes staging without touching live blobs', (t) => {
  const { o, state, project, snapshot } = projectOnlyFixture(t), before = snapshot();
  const p = globalInstall.preview(o);
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token, projectStep() { assert.fail('project was written'); },
    beforeWrite() { throw Error('aborted'); } }), /aborted/);
  assert.equal(fs.existsSync(path.join(state, 'pending.json')), false);
  assert.equal(fs.existsSync(path.join(state, 'blobs', o.project.writes[0].after)), false);
  assert.equal(fs.readFileSync(path.join(project, 'file'), 'utf8'), 'before');
  assert.deepEqual(snapshot(), before);
});

test('a matching global baseline and blob do not vouch for a customized file', (t) => {
  const f = fixture(t), base = { ...f.options, units: f.units({ a: 'release' }) };
  f.apply(base);
  f.write('a', 'customized');
  const dir = globalInstall.locations(base).state;
  const statePath = path.join(dir, 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath));
  const h = crypto.createHash('sha256').update('customized').digest('hex');
  state.units[f.key].files.a = h;
  fs.writeFileSync(statePath, JSON.stringify(state));
  fs.writeFileSync(path.join(dir, 'blobs', h), 'customized', { mode: 0o600 });
  const preview = f.apply({ ...base, version: '7.0.0', units: f.units({ a: 'new' }) });
  assert.equal(preview.units[f.key].classification, 'edited-incoming');
  assert.equal(fs.readFileSync(f.file('a'), 'utf8'), 'customized');
});
test('project-only preview binds global files and state', (t) => {
  const { f, o, state, project, snapshot } = projectOnlyFixture(t);
  const p = globalInstall.preview(o);
  f.write('a', 'changed');
  const before = snapshot();
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token, projectStep() { throw Error('unexpected'); } }), /token/i);
  assert.deepEqual(snapshot(), before);
  assert.equal(fs.readFileSync(path.join(project, 'file'), 'utf8'), 'before');
  assert.equal(fs.existsSync(path.join(state, 'pending.json')), false);
  assert.equal(fs.existsSync(path.join(state, 'lock')), false);
});
test('project interruption keeps the lock, requires fresh review, and saves mode last', (t) => {
  const f = fixture(t), project = path.join(f.home, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'old'), 'old');
  const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const writes = [
    { path: 'old', before: hash('old'), after: null, bytes: null, backup: `blobs/${hash('old')}` },
    { path: 'mode', before: null, after: hash('global'), bytes: Buffer.from('global').toString('base64'), backup: null },
  ];
  const o = { ...f.options, units: f.units({ a: 'one' }), project: { root: project, writes } };
  const p = globalInstall.preview(o), state = globalInstall.locations(o).state;
  const step = (plan) => {
    assert.equal(fs.readFileSync(path.join(state, plan.writes[0].backup), 'utf8'), 'old');
    if (fs.existsSync(path.join(project, 'old'))) fs.unlinkSync(path.join(project, 'old'));
    assert.equal(fs.existsSync(path.join(project, 'mode')), false);
    throw new Error('injected project failure');
  };
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token, projectStep: step }), /manually/);
  assert.equal(fs.existsSync(path.join(state, 'lock')), true);
  fs.unlinkSync(path.join(state, 'lock'));
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token, projectStep() {} }), /token/i);
  fs.writeFileSync(path.join(project, 'old'), 'other');
  assert.throws(() => globalInstall.preview(o), /backups/);
  fs.unlinkSync(path.join(project, 'old'));
  const next = globalInstall.preview(o);
  globalInstall.apply({ ...o, expect: next.token, projectStep(plan) {
    assert.equal(fs.readFileSync(path.join(state, plan.writes[0].backup), 'utf8'), 'old');
    fs.writeFileSync(path.join(project, 'mode'), Buffer.from(plan.writes[1].bytes, 'base64'));
  } });
  assert.equal(fs.readFileSync(path.join(project, 'mode'), 'utf8'), 'global');
});
test('ordered ownership classification, collision and removals', (t) => {
  const f = fixture(t), base = { ...f.options, units: f.units({ 'a': 'base' }) };
  assert.equal(globalInstall.preview(base).units[f.key].classification, 'new');
  f.apply(base);
  assert.equal(globalInstall.preview(base).units[f.key].classification, 'unedited');
  f.write('extra', 'operator');
  const collision = { ...base, version: '6.1.0', units: f.units({ a: 'new', extra: 'release' }) };
  const p = f.apply(collision);
  assert.equal(p.units[f.key].classification, 'collision');
  assert.equal(p.writes.length, 0);
  assert.equal(fs.readFileSync(f.file('extra'), 'utf8'), 'operator');
  assert.equal(fs.readFileSync(f.file('a'), 'utf8'), 'base');
  base.version = '6.1.0';
  f.write('a', 'edited');
  assert.equal(globalInstall.preview(base).units[f.key].classification, 'edited-no-incoming');
  assert.equal(globalInstall.preview({ ...base, units: f.units({ a: 'new' }) }).units[f.key].classification, 'edited-incoming');
  assert.equal(globalInstall.preview({ ...base, units: {} }).units[f.key].classification, 'removed+edited');
  f.write('a', 'base');
  assert.equal(globalInstall.preview({ ...base, units: {} }).units[f.key].classification, 'removed+edited', 'an old baseline alone does not prove provenance');
  fs.rmSync(path.join(f.root, f.key), { recursive: true });
  assert.equal(globalInstall.preview(base).units[f.key].classification, 'missing');
  assert.equal(globalInstall.preview({ ...base, units: {} }).units[f.key].classification, 'removed+missing');
});
test('unsafe and unowned targets are not overwritten', (t) => {
  const f = fixture(t), o = { ...f.options, units: f.units({ a: 'release' }) };
  f.write('a', 'mine');
  assert.equal(f.apply(o).units[f.key].classification, 'unowned');
  assert.equal(fs.readFileSync(f.file('a'), 'utf8'), 'mine');
  fs.unlinkSync(f.file('a'));
  fs.symlinkSync('/does-not-exist', f.file('a'));
  assert.throws(() => globalInstall.preview(o), /Unsafe/);
});
test('stale token, lock, downgrade and root constraints', (t) => {
  const f = fixture(t), o = { ...f.options, units: f.units({ a: 'one' }) };
  const p = globalInstall.preview(o);
  f.write('a', 'other');
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token }), /token/i);
  fs.rmSync(path.join(f.root, f.key), { recursive: true });
  f.apply(o);
  assert.throws(() => globalInstall.preview({ ...o, version: '5.0.0' }), /downgrade/i);
  const dir = globalInstall.locations(o).state;
  fs.writeFileSync(path.join(dir, 'lock'), '', { mode: 0o600 });
  assert.throws(() => globalInstall.preview(o), /manually/);
  assert.throws(() => globalInstall.preview({ ...o, xdg: path.join(f.home, 'different') }), /XDG/);
});
test('interruption requires fresh token and rejects divergent bytes', (t) => {
  const f = fixture(t), o = { ...f.options, units: f.units({ a: 'one', b: 'two' }) };
  const p = globalInstall.preview(o);
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token, afterWrite() { throw Error('crash'); } }), /crash/);
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token }), /token/i);
  const recovery = globalInstall.preview(o);
  globalInstall.apply({ ...o, expect: recovery.token });
  assert.equal(fs.readFileSync(f.file('b'), 'utf8'), 'two');
  const next = { ...o, version: '6.1.0', units: f.units({ a: 'one', b: 'two', c: 'new file' }) };
  const q = globalInstall.preview(next);
  assert.throws(() => globalInstall.apply({ ...next, expect: q.token, afterWrite() { throw Error('crash'); } }), /crash/);
  f.write('a', 'diverged');
  assert.throws(() => globalInstall.preview(next), /backups/);
});
test('resolve merge preserves operator files and uses incoming baseline; keep mine', (t) => {
  const f = fixture(t), base = { ...f.options, units: f.units({ a: 'old', gone: 'old' }) };
  f.apply(base);
  f.write('a', 'mine'); f.write('extra', 'operator');
  const incoming = { ...base, version: '6.1.0', units: f.units({ a: 'upstream', gone: 'new' }) };
  const merge = path.join(f.home, 'merge');
  fs.mkdirSync(merge); fs.writeFileSync(path.join(merge, 'a'), 'merged'); fs.writeFileSync(path.join(merge, 'added'), 'added');
  const opts = { ...incoming, item: f.key, merge };
  const p = globalInstall.resolvePreview(opts);
  globalInstall.apply({ ...opts, expect: p.token });
  assert.equal(fs.readFileSync(f.file('a'), 'utf8'), 'merged');
  assert.equal(fs.readFileSync(f.file('extra'), 'utf8'), 'operator');
  assert.equal(fs.existsSync(f.file('gone')), false);
  assert.equal(fs.readFileSync(f.file('added'), 'utf8'), 'added');
  assert.equal(globalInstall.preview({ ...incoming, version: '6.2.0', units: f.units({ a: 'next' }) }).units[f.key].classification, 'edited-incoming');
  assert.throws(() => globalInstall.resolvePreview({ ...opts, merge: path.join(merge, 'a') }), /directory/);
  const keep = { ...incoming, item: f.key, keepMine: true };
  const k = globalInstall.resolvePreview(keep);
  assert.equal(k.writes.length, 0);
  globalInstall.apply({ ...keep, expect: k.token });
  assert.equal(fs.readFileSync(f.file('a'), 'utf8'), 'merged');
});
test('updates and removals of proven global templates prune closed backups and keep operator files', (t) => {
  const f = fixture(t, 'skills/acli');
  const original = fs.readFileSync(path.join(__dirname, '..', 'src/repo/.agents/skills/acli/SKILL.md'));
  const o = { ...f.options, units: f.units({ 'SKILL.md': original }) };
  f.apply(o);
  f.write('operator', 'untouched');
  f.apply({ ...o, version: '6.1.0', units: f.units({ 'SKILL.md': 'updated' }) });
  assert.equal(fs.readFileSync(f.file('SKILL.md'), 'utf8'), 'updated');
  assert.equal(fs.readFileSync(f.file('operator'), 'utf8'), 'untouched');
  const dir = globalInstall.locations(o).state;
  const digest = crypto.createHash('sha256').update(original).digest('hex');
  assert.equal(fs.existsSync(path.join(dir, 'blobs', digest)), false);
  const removal = fixture(t, 'skills/acli');
  const initial = { ...removal.options, units: removal.units({ 'SKILL.md': original }) };
  removal.apply(initial);
  removal.write('operator', 'untouched');
  removal.apply({ ...initial, units: {} });
  assert.equal(fs.existsSync(removal.file('SKILL.md')), false);
  assert.equal(fs.readFileSync(removal.file('operator'), 'utf8'), 'untouched');
  assert.equal(fs.existsSync(path.join(globalInstall.locations(initial).state, 'blobs', digest)), false);
});
test('settings resolution requires a file and applies approved merge', (t) => {
  const f = fixture(t), key = 'agents/example.md';
  const o = { ...f.options, units: { [key]: { kind: 'settings', files: { '': 'base' } } } };
  f.apply(o);
  const target = path.join(f.root, key);
  fs.writeFileSync(target, 'mine');
  const next = { ...o, version: '6.1.0', units: { [key]: { kind: 'settings', files: { '': 'incoming' } } }, item: key };
  assert.throws(() => globalInstall.resolvePreview({ ...next, merge: f.home }), /file/);
  const merge = path.join(f.home, 'merge-file');
  fs.writeFileSync(merge, 'merged');
  const p = globalInstall.resolvePreview({ ...next, merge });
  globalInstall.apply({ ...next, merge, expect: p.token });
  assert.equal(fs.readFileSync(target, 'utf8'), 'merged');
});
test('a held lock refuses a second apply without writes', (t) => {
  const f = fixture(t), o = { ...f.options, units: f.units({ a: 'first' }) };
  const p = globalInstall.preview(o);
  const dir = globalInstall.locations(o).state;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'lock'), '', { mode: 0o600 });
  assert.throws(() => globalInstall.apply({ ...o, expect: p.token }), /lock.*manually/i);
  assert.equal(fs.existsSync(f.file('a')), false);
  assert.equal(fs.existsSync(path.join(dir, 'state.json')), false);
});
test('changed planned and observed non-written files invalidate a preview without writes', (t) => {
  const f = fixture(t), o = { ...f.options, units: f.units({ a: 'original' }) };
  f.apply(o);
  f.write('extra', 'operator');
  const update = { ...o, version: '6.1.0', units: f.units({ a: 'updated' }) };
  const p = globalInstall.preview(update);
  f.write('a', 'changed');
  assert.throws(() => globalInstall.apply({ ...update, expect: p.token }), /token/i);
  assert.equal(fs.readFileSync(f.file('a'), 'utf8'), 'changed');
  f.write('a', 'original');
  const q = globalInstall.preview(update);
  f.write('extra', 'changed operator');
  assert.throws(() => globalInstall.apply({ ...update, expect: q.token }), /token/i);
  assert.equal(fs.readFileSync(f.file('a'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(f.file('extra'), 'utf8'), 'changed operator');
});

test('an inserted snippet is covered by the review token and the managed hash', (t) => {
  const f = fixture(t), source = path.join(f.home, 'source');
  fs.cpSync(path.join(__dirname, '..', 'src', 'repo'), source, { recursive: true });
  const options = { ...f.options, source }, before = globalInstall.preview(options);
  fs.appendFileSync(path.join(source, '.claude', 'prompt-snippets', 'implement.md'), '\nAdded rule.\n');
  assert.throws(() => globalInstall.apply({ ...options, expect: before.token }), /token/i);
  f.apply(options);
  const written = fs.readFileSync(path.join(f.root, 'nitm', 'commands', 'implement.md'));
  assert.match(written.toString(), /Added rule\./);
  const state = JSON.parse(fs.readFileSync(path.join(globalInstall.locations(options).state, 'state.json')));
  assert.equal(state.units['nitm/commands/implement.md'].files[''], crypto.createHash('sha256').update(written).digest('hex'));
});

test('upgrade undo records the original executable mode for global files', { skip: process.platform === 'win32' }, (t) => {
  const f = fixture(t, 'agents/planner.md');
  const old = fs.readFileSync(path.join(__dirname, '../src/repo/.opencode/agents/planner.md'));
  const units = (bytes) => ({ [f.key]: { kind: 'settings', files: { '': bytes } } });
  const base = { ...f.options, units: units(old) };
  f.apply(base);
  const target = path.join(f.root, f.key);
  fs.chmodSync(target, 0o755);
  const options = { ...base, context: { migration: {} }, units: units('new contents') };
  const preview = globalInstall.preview(options);
  const result = globalInstall.apply({ ...options, expect: preview.token });
  const index = JSON.parse(fs.readFileSync(path.join(result.retainedBackup, 'restore.json')));
  assert.equal(index.files.global.find((entry) => entry.path === f.key).beforeMode, 0o755);
  assert.match(globalInstall.restoreInstructions, /mode/i);
});

test('undo points to backups from later review or skill shortening', () => {
  assert.match(globalInstall.restoreInstructions, /later.*(?:review|skill).*\.nitm\/backups/i);
});

test('upgrade undo records the original global state file mode', { skip: process.platform === 'win32' }, (t) => {
  const f = fixture(t, 'agents/planner.md');
  const original = fs.readFileSync(path.join(__dirname, '../src/repo/.opencode/agents/planner.md'));
  const units = (bytes) => ({ [f.key]: { kind: 'settings', files: { '': bytes } } });
  const base = { ...f.options, units: units(original) };
  f.apply(base);
  const state = path.join(globalInstall.locations(base).state, 'state.json');
  fs.chmodSync(state, 0o400);
  const options = { ...base, context: { migration: {} }, units: units('new') };
  const plan = globalInstall.preview(options), result = globalInstall.apply({ ...options, expect: plan.token });
  const index = JSON.parse(fs.readFileSync(path.join(result.retainedBackup, 'restore.json')));
  assert.equal(index.state.beforeMode, 0o400);
});

test('upgrade refuses an executable mode changed immediately before a global write', { skip: process.platform === 'win32' }, (t) => {
  const f = fixture(t, 'agents/planner.md');
  const old = fs.readFileSync(path.join(__dirname, '../src/repo/.opencode/agents/planner.md'));
  const units = (bytes) => ({ [f.key]: { kind: 'settings', files: { '': bytes } } });
  const base = { ...f.options, units: units(old) };
  f.apply(base);
  const file = path.join(f.root, f.key);
  fs.chmodSync(file, 0o755);
  const options = { ...base, context: { migration: {} }, units: units('new') };
  const plan = globalInstall.preview(options);
  assert.throws(() => globalInstall.apply({ ...options, expect: plan.token, beforeWrite() { fs.chmodSync(file, 0o700); } }), /mode changed/i);
  assert.deepEqual(fs.readFileSync(file), old);
});
