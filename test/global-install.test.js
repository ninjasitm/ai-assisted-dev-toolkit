'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const globalInstall = require('../bin/global');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-global-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, '.config', 'opencode');
  const options = { home, root, xdg: path.join(home, '.config'), version: '6.0.0' };
  const key = 'skills/example';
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
test('project-only apply preserves global files and state', (t) => {
  const { o, state, project, snapshot } = projectOnlyFixture(t), before = snapshot();
  const p = globalInstall.preview(o);
  let ran = false;
  globalInstall.apply({ ...o, expect: p.token, projectStep(plan) {
    ran = true;
    assert.equal(fs.existsSync(path.join(state, 'lock')), true);
    const pending = JSON.parse(fs.readFileSync(path.join(state, 'pending.json')));
    assert.deepEqual(pending.writes, []);
    assert.deepEqual(pending.project.writes, plan.writes);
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
  assert.equal(globalInstall.preview({ ...base, units: {} }).units[f.key].classification, 'removed+unedited');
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
  const next = { ...o, version: '6.1.0', units: f.units({ a: 'three', b: 'four' }) };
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
test('unedited update and removal retain backups and operator files', (t) => {
  const f = fixture(t), o = { ...f.options, units: f.units({ a: 'original', gone: 'original gone' }) };
  f.apply(o);
  f.write('operator', 'untouched');
  f.apply({ ...o, version: '6.1.0', units: f.units({ a: 'updated' }) });
  assert.equal(fs.readFileSync(f.file('a'), 'utf8'), 'updated');
  assert.equal(fs.existsSync(f.file('gone')), false);
  assert.equal(fs.readFileSync(f.file('operator'), 'utf8'), 'untouched');
  const dir = globalInstall.locations(o).state;
  const digest = require('crypto').createHash('sha256').update('original').digest('hex');
  assert.equal(fs.readFileSync(path.join(dir, 'blobs', digest), 'utf8'), 'original');
  f.apply({ ...o, version: '6.2.0', units: {} });
  assert.equal(fs.existsSync(f.file('a')), false);
  assert.equal(fs.readFileSync(f.file('operator'), 'utf8'), 'untouched');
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
