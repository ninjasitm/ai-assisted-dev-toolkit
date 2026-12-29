'use strict';

require('./helpers/tmp-clean.js');
// Every file and section pointer in the bootstrap guides must resolve in both layouts. Text only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
// Files the CLI, engine or bootstrap creates in a target project, so no template carries them
// (DESIGN.md and docs/roadmap-notes.md only on the user's yes; the toolkit never ships them).
const GENERATED = new Set(['docs/roadmap.md', 'docs/roadmap-notes.md', '.nitm/BOOTSTRAP.md', '.nitm/UPGRADE-REVIEW.md', 'SKILL.md', 'DESIGN.md']);

for (const layout of ['repo', 'monorepo']) {
  const base = path.join(ROOT, 'src', layout);
  const dir = path.join(base, '.claude', 'prompt-snippets');
  const guides = fs.readdirSync(dir).filter((f) => /^bootstrap.*\.md$/.test(f));
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  test(`${layout}: bootstrap fills tracker values in newly installed assign-tasks files on upgrades`, () => {
    assert.match(read('bootstrap.md'), /On upgrade,[^\n]*kept assign-tasks[^\n]*\{\{ISSUE_TRACKER\}\}[^\n]*new[^\n]*assign-tasks/i);
  });

  test(`${layout}: Claude points to installed skills instead of a static catalogue`, () => {
    const entry = fs.readFileSync(path.join(base, 'CLAUDE.md'), 'utf8');
    assert.match(entry, /installed skill.*\.agents\/skills\/<name>\/SKILL\.md/i);
    assert.doesNotMatch(entry, /\b(?:acli|bkt-cli|design-system|glab-cli|linear-cli)\b/);
  });
  const locate = (ref) => [path.join(dir, ref), path.join(base, ref)].find((p) => fs.existsSync(p));
  // A heading, or a numbered `Step N` list item, that the pointer names.
  const hasSection = (file, title) => {
    const text = read(file === '.nitm/BOOTSTRAP.md' ? 'bootstrap.md' : file);
    const step = /^step (\d+)$/i.exec(title);
    if (step) return new RegExp(`^(#{1,6} Step ${step[1]}:|${step[1]}\\.\\s)`, 'm').test(text);
    return text.split('\n').some((line) => /^\s*#{1,6} /.test(line) && line.includes(title));
  };

  test(`${layout}: every file named by a bootstrap guide exists`, () => {
    for (const guide of guides) {
      for (const [, ref] of read(guide).matchAll(/`([\w./-]+\.md)`/g)) {
        if (!GENERATED.has(ref)) assert.ok(locate(ref), `${guide}: ${ref}`);
      }
    }
  });

  test(`${layout}: every section pointer in a bootstrap guide resolves`, () => {
    const file = '`([\\w./-]+\\.md)`';
    // [pattern, (match) => [target file, section title]]
    const forms = [
      [`${file} § "([^"]+)"`, (m) => [m[1], m[2]]],
      [`"([^"]+)" section of ${file}`, (m) => [m[2], m[1]]],
      [`\`## ([^\`]+)\` (?:section once )?from ${file}`, (m) => [m[2], m[1]]],
      [`\\b[Tt]he ([^\`".,:;()]+?) sections? of ${file}`, (m) => [m[2], m[1]]],
      [`${file} ([Ss]tep \\d+)`, (m) => [m[1], m[2]]],
    ];
    let found = 0;
    for (const guide of guides) {
      const text = read(guide);
      // No "section of `file`" may slip past the forms below.
      const all = text.match(new RegExp(`sections? of ${file}`, 'g')) || [];
      const known = text.match(new RegExp(`(?:\\b[Tt]he [^\`".,:;()]+?|"[^"]+") sections? of ${file}`, 'g')) || [];
      assert.equal(known.length, all.length, `${guide}: unrecognised section pointer`);
      for (const [pattern, target] of forms) {
        for (const match of text.matchAll(new RegExp(pattern, 'g'))) {
          const [to, title] = target(match);
          assert.ok(hasSection(to, title), `${guide} -> ${to}: ${title}`);
          found += 1;
        }
      }
      // Pointers within one file.
      for (const [, step] of text.matchAll(/\b(?<!\.md` )[Ss]tep (\d+)\b/g)) {
        const here = hasSection(guide, `Step ${step}`);
        const named = guides.some((other) => other !== guide && text.includes(`\`${other}\``) && hasSection(other, `Step ${step}`));
        assert.ok(here || named, `${guide}: step ${step}`);
      }
    }
    assert.ok(found >= 6, `section pointers were recognised (${found})`);
  });

  test(`${layout}: the routing table names every detail file, and every row says what to do`, () => {
    const core = read('bootstrap.md');
    const rows = core.split('## Routing\n')[1].split('\n## ')[0].split('\n').filter((l) => l.startsWith('|')).slice(2);
    for (const row of rows) {
      const [, situation, files, then] = row.split('|').map((c) => c.trim());
      assert.ok(situation && files && then, row);
    }
    const listed = rows.join('\n');
    // The upgrade-only guides are routed from bootstrap-upgrade.md and bootstrap.md, not from every run's table.
    for (const guide of guides.filter((g) => !['bootstrap.md', 'bootstrap-upgrade.md', 'bootstrap-skill-compression.md', 'bootstrap-upgrade-review.md'].includes(g))) {
      assert.ok(listed.includes(`\`${guide}\``), `routing table: ${guide}`);
    }
  });

  test(`${layout}: source verification stands alone from patch routing, so bootstrap recovery is not circular`, () => {
    const patch = read('bootstrap-patch.md');
    const source = patch.slice(patch.indexOf('#### Source verification'), patch.indexOf('#### Patch invocation'));
    assert.ok(source.includes('Source identity gate') && source.includes('Source version gate'));
    assert.doesNotMatch(source, /read and follow `bootstrap\.md`/);
    assert.match(source, /with no `\.toolkit-version` \(only from `bootstrap\.md`\), skip the two comparisons with it/);
    assert.match(read('bootstrap.md'), /marker missing or older than 7\.0\.0:\*\* no v7 CLI has finished here/);
  });
}
