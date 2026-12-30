'use strict';

require('./helpers/tmp-clean.js');
// jobState: the one answer both tools use to "does this session have a job here?".
// What the real engine makes of each is in internal/engine/binding_table_test.go
// (OpenCode) and claude_hooks_test.go (Claude Code).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lib = import('../plugins/nitm-setup/lib/recognition.mjs');
const posix = { skip: process.platform === 'win32' && 'POSIX modes and links' };

async function fixture(t) {
  const { repoOf, recordOf, writeMarker, readMarkers, beginMarker, settleMarker, jobState, markerOf } = await lib;
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-state-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dirs = ['repo', 'other'].map((name) => path.join(base, name));
  for (const dir of dirs) fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  const [repo, other] = dirs.map((dir) => repoOf(dir)), configDir = path.join(base, 'config');
  const name = (id) => markerOf('s', id);
  return {
    base, repo, other, configDir, name,
    record: (id = 's', at = repo) => fs.mkdirSync(recordOf(at, configDir, id), { recursive: true, mode: 0o700 }),
    write: (id, value, session = 's') => writeMarker(repo, configDir, session, name(id), value),
    begin: (id, running = () => false) => beginMarker(repo, configDir, 's', name(id), { number: 3 }, running),
    settle: (id, bound = true) => settleMarker(repo, configDir, 's', name(id), bound),
    markers: () => readMarkers(repo, configDir, 's').map((marker) => marker.name).sort(),
    know: (extra) => { const { state, why } = jobState({ repo, configDir, sessionID: 's', ...extra }); return why ? `${state}: ${why}` : state; },
    pending: path.join(configDir, 'nitm/pending'),
  };
}

const RECEIPT = { receipt: { job: '001-a', incarnation: 'i1' }, number: 3 };
const TABLE = [
  // what there is, what it means, what it means in another repository
  ['nothing', () => ({}), 'none'],
  ['a record', (f) => f.record(), 'job'],
  ['a record of another repository', (f) => f.record('s', f.other), 'none'],
  ['a record of another session', (f) => f.record('t'), 'none'],
  ['a record that is gone but was seen', () => ({ seen: true }), 'job'],
  ['a transition still running', (f) => f.write('a', { number: 0 }), 'unclear: lost'],
  ['a record and a transition nobody saw the end of', (f) => { f.record(); f.write('a', { number: 3, over: true }); }, 'unclear: lost'],
  ['a damaged marker', (f) => f.write('a', 5), 'unclear: lost'],
  ['a marker with half a receipt', (f) => f.write('a', { receipt: { job: '001-a' }, number: 3 }), 'unclear: lost'],
  ['a record and a receipt not told', (f) => { f.record(); f.write('a', RECEIPT); }, 'unclear: untold'],
  ['a receipt not told and a lost transition', (f) => { f.write('a', RECEIPT); f.write('b', { number: 3 }); }, 'unclear: untold'],
  ['a marker of another session', (f) => f.write('a', { number: 3 }, 't'), 'none'],
  ['a journal alone, from a version without markers', (f) => ({ journal: [{ cwd: f.repo.root }] }), 'unclear: untold'],
  ['a journal and its own marker', (f) => { f.write('a', { number: 3 }); return { journal: [{ cwd: f.repo.root, marker: f.name('a') }] }; }, 'unclear: untold'],
  ['a journal of another repository', (f) => ({ journal: [{ cwd: f.other.root }] }), 'none'],
  ['a damaged journal', () => ({ journal: [{}] }), 'unclear: untold'],
  ['markers that cannot be read', (f) => { fs.mkdirSync(path.dirname(f.pending), { recursive: true, mode: 0o700 }); fs.writeFileSync(f.pending, ''); }, 'none'],
  ['a record and markers that cannot be read', (f) => { f.record(); fs.writeFileSync(f.pending, ''); }, 'unclear: unread'],
  ['no repository known, a record in any', (f) => { f.record('s', f.other); return { repo: null }; }, 'job'],
  ['no repository known, a marker in any', (f) => { f.write('a', { number: 3 }); return { repo: null }; }, 'unclear: lost'],
  ['no repository known, nothing', () => ({ repo: null }), 'none'],
];

for (const [name, arrange, want] of TABLE) {
  test(`job state: ${name} is "${want}", also after a restart`, async (t) => {
    const f = await fixture(t);
    const extra = arrange(f) ?? {};
    assert.equal(f.know(extra), want);
    assert.equal(f.know(extra), want, 'looking changes nothing');
  });
}

test('parallel transitions: neither clears the other, and a result that arrives meanwhile is kept', async (t) => {
  const f = await fixture(t);
  f.record();
  f.begin('a');
  f.begin('b', () => true); // a still runs
  f.settle('b');
  assert.deepEqual(f.markers(), [f.name('a')]);
  assert.equal(f.know(), 'unclear: lost');
  f.settle('a');
  assert.equal(f.know(), 'job');

  f.begin('c');
  f.begin('d');
  f.write('c', RECEIPT); // its result came after all, between d's begin and success
  f.settle('d');
  assert.equal(f.know(), 'unclear: untold');
});

test('only success clears an earlier transition, and only one it knew to be over', async (t) => {
  const f = await fixture(t);
  f.begin('a');
  f.begin('b');
  f.settle('b', false);
  assert.deepEqual(f.markers(), [f.name('a')], 'b was refused');
  f.begin('c');
  f.begin('late');
  f.settle('c');
  assert.deepEqual(f.markers(), [f.name('late')], 'begun after c');
});

test('the marker folder must be this user\'s own and no link', posix, async (t) => {
  const f = await fixture(t);
  f.record();
  f.begin('a');
  const top = path.dirname(f.pending);
  fs.chmodSync(top, 0o755);
  assert.equal(f.know(), 'unclear: unread');
  assert.throws(() => f.begin('b'), /private/);
  fs.chmodSync(top, 0o700);
  assert.throws(() => f.write('b', { cwd: 'x'.repeat(70_000) }), /too large/);
  fs.chmodSync(f.pending, 0o755);
  assert.equal(f.know(), 'unclear: unread');
  assert.throws(() => f.begin('b'), /private/);
  fs.chmodSync(f.pending, 0o700);
  fs.renameSync(f.pending, path.join(f.base, 'moved'));
  fs.symlinkSync(path.join(f.base, 'moved'), f.pending);
  assert.throws(() => f.begin('b'), /private/);
  fs.rmSync(f.pending);
  f.begin('a');
  const file = path.join(f.pending, fs.readdirSync(f.pending)[0], fs.readdirSync(path.join(f.pending, fs.readdirSync(f.pending)[0]))[0], f.name('a'));
  fs.rmSync(file);
  fs.symlinkSync(path.join(f.base, 'secret'), file);
  fs.writeFileSync(path.join(f.base, 'secret'), JSON.stringify(RECEIPT));
  assert.equal(f.know(), 'unclear: lost', 'a link is not read');
});
