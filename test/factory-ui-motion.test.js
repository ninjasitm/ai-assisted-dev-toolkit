'use strict';

require('./helpers/tmp-clean.js');
// What the Jobs page treats as a move. The movement itself needs a browser.

const { it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let dir;
let motion;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ui-motion-'));
  fs.cpSync(path.join(__dirname, '..', 'internal', 'factoryui', 'web', 'app'), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  motion = await import(pathToFileURL(path.join(dir, 'motion.js')).href);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const job = (id, stage, extra) => ({ id, stage, feature: `Job ${id}`, ...extra });
const items = (...list) => list.map(([key, section]) => ({ key, section }));
const said = (before_, after_) => motion.sentence(motion.movedJobs(motion.placesOf(before_), motion.placesOf(after_)));

it('counts a job as moved only when its column changes', () => {
  assert.equal(said([job('a', 'spec')], [job('a', 'awaiting-spec')]), '');
  assert.equal(said([job('a', 'awaiting-spec')], [job('a', 'plan')]), 'Job a moved to Plan');
  assert.equal(said([job('a', 'build')], [job('a', 'build', { nextAction: { name: 'review_approach' } })]), 'Job a moved to Plan');
  assert.equal(said([job('a', 'review')], [job('a', 'review', { pending: [{ counted: true, kind: 'approval' }] })]), 'Job a moved to Approve and accept');
  assert.equal(said([], [job('a', 'spec')]), '');
  assert.equal(said([job('a', 'spec')], []), '');
});

it('groups several moves into one short message', () => {
  const at = (stage, n) => Array.from({ length: n }, (_, i) => job(String(i), stage));
  assert.equal(said(at('spec', 2), at('build', 2)), '2 jobs moved: Job 0 to Build, Job 1 to Build');
  assert.equal(said(at('spec', 9), at('build', 9)), '9 jobs moved');
});

it('tells moved, added, removed and reordered cards apart', () => {
  const was = items(['a', 'Spec'], ['b', 'Spec'], ['c', 'Plan']);
  assert.equal(motion.changes(was, was).any, false);
  assert.deepEqual(motion.changes(was, items(['b', 'Spec'], ['a', 'Plan'], ['c', 'Plan'])).moved, ['a']);
  assert.deepEqual(motion.changes(was, items(['a', 'Spec'], ['c', 'Plan'])).removed, ['b']);
  assert.deepEqual(motion.changes(was, [...was, ...items(['d', 'Build'])]).added, ['d']);
  const swapped = motion.changes(was, items(['b', 'Spec'], ['a', 'Spec'], ['c', 'Plan']));
  assert.deepEqual([swapped.reordered, swapped.moved.length, swapped.any], [true, 0, true]);
});
