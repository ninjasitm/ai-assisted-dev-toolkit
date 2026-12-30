'use strict';

require('./helpers/tmp-clean.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

for (const layout of ['repo', 'monorepo']) {
  const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'src', layout, name), 'utf8');
  const bootstrap = () => read('.claude/prompt-snippets/bootstrap.md').split(/\n\s*\n/);

  test(`${layout}: ask before keeping old Factory or retiring v7 files, with the app trade-off`, () => {
    const gate = bootstrap().find((block) => /\bFactory app\b/i.test(block) && /\bretir/i.test(block));
    assert.ok(gate, 'bootstrap must explain the Factory app trade-off at the Factory retirement decision');
    assert.ok(/(?:\bask\b[^.!?]*\bbefore\b|\bbefore\b[^.!?]*\bask\b)/is.test(gate),
      'ask before deciding, not after');
    assert.ok(/\bkeep(?:ing)?\b[^.!?]*\b(?:old(?:er)?|legacy|project-owned)\b/is.test(gate),
      'keeping the old Factory workflow also needs a decision');
    assert.ok(/\bretir\w*\b[^.!?]*\bv7\b[^.!?]*\bFactory\b/is.test(gate),
      'retiring v7 Factory files also needs a decision');
    assert.ok(/\bjobs\b[^.!?]*(?:don.t|won.t|aren.t|do not|will not|never|not)[^.!?]*\b(?:appear|show up|visible|listed)\b/is.test(gate),
      'tell the user old jobs do not appear in the Factory app');
    assert.ok(/(?:can.t|cannot|can not|won.t|not possible to)[^.!?]*\banswer/is.test(gate),
      'tell the user old jobs cannot be answered there');
  });

  test(`${layout}: recommend switching to v7 without losing project settings, rules or old jobs`, () => {
    const switchAdvice = bootstrap().find((block) => /\brecommend\w*\b[^.!?]*\bv7\b/is.test(block) &&
      /\bFactory\b/i.test(block));
    assert.ok(switchAdvice, 'bootstrap must recommend switching to the v7 Factory workflow');
    for (const [pattern, message] of [
      [/\b(?:keep|preserv|retain|carry)\w*\b[^.!?]*\bsettings\b/is, 'keep the project settings'],
      [/\b(?:keep|preserv|retain|carry)\w*\b[^.!?]*\brules\b/is, 'keep the project’s own rules'],
      [/\b(?:back[ -]?up|backups?)\b/i, 'back up the replaced files'],
      [/\b(?:old|older|legacy|existing)\b[^.!?]*\bjobs\b[^.!?]*\b(?:untouched|intact|unchanged|alone)\b/is, 'leave old jobs untouched'],
      [/\b(?:whole|entire|complete)\s+(?:Factory\s+)?skill\b/i, 'replace the whole skill together'],
      [/\b(?:never|no|not|without|avoid)\b[^.!?]*\bmix/i, 'do not mix old and v7 skill files'],
    ]) assert.ok(pattern.test(switchAdvice), message);
  });

  test(`${layout}: Factory README distinguishes the job copy, private record and feature docs`, () => {
    const readme = read('factory/README.md');
    const storage = readme.split(/\n\s*\n/).find((block) =>
      block.includes('factory/jobs/<id>/') && block.includes('<user config>/nitm/factory/<project key>/'));
    assert.ok(storage, 'document the main checkout and private state paths together');
    for (const [pattern, message] of [
      [/\bmain checkout\b/i, 'the copy is in the main checkout'],
      [/\bignored\b/i, 'the copy is ignored by Git'],
      [/\b(?:readable copy|read-only copy|mirror)\b/i, 'the checkout contains a readable copy'],
      [/\breports\b/i, 'the checkout also contains job reports'],
      [/factory\/archive\//, 'closed jobs go to the archive'],
      [/\bclosed\b/i, 'the archive is for closed jobs'],
      [/\bauthoritative\b/i, 'the private record is authoritative'],
      [/\boutside (?:the )?(?:repo|repository)\b/i, 'authoritative state is outside the repository'],
      [/\bfeature folders?\b/i, 'specs and plans live in feature folders'],
      [/\b(?:specs?|specifications?)\b/i, 'name specs'],
      [/\bplans?\b/i, 'name plans'],
    ]) assert.ok(pattern.test(storage), message);
  });
}
