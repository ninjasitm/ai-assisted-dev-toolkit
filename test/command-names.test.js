'use strict';

require('./helpers/tmp-clean.js');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const names = 'bootstrap bootstrap-patch bootstrap-upgrade constitution create-skill specify plan tasks assign-tasks implement implement-feature implement-fixes playwright-test review review-pr review-staged commit-push release-notes factory autonomously'.split(' ');

function checkLinks(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  for (const [, target] of text.matchAll(/\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    if (/^(?:[a-z]+:|\/|#)/i.test(target)) continue;
    const relative = target.split(/[?#]/)[0];
    assert.ok(fs.existsSync(path.resolve(path.dirname(file), relative)), `${file}: broken link ${target}`);
  }
}

function noColons(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    assert.ok(!entry.name.includes(':'), `${dir}: invalid file name ${entry.name}`);
    if (entry.isDirectory()) noColons(path.join(dir, entry.name));
  }
}

for (const layout of ['repo', 'monorepo']) {
  test(`${layout}: namespaced commands exist in every harness`, () => {
    const base = path.join(root, 'src', layout);
    const config = JSON.parse(fs.readFileSync(path.join(base, '.opencode/opencode.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
    for (const name of names) {
      const claude = path.join(base, '.claude/commands/nitm', `${name}.md`);
      const cursor = path.join(base, '.cursor/commands', `nitm-${name}.md`);
      const copilot = path.join(base, '.github/prompts', `nitm-${name}.prompt.md`);
      const codex = path.join(base, '.codex/skills', `nitm-${name}`, 'SKILL.md');
      for (const file of [claude, cursor, copilot, codex]) {
        assert.ok(fs.existsSync(file), `missing ${file}`);
        checkLinks(file);
      }
      assert.match(fs.readFileSync(copilot, 'utf8'), new RegExp(`^name:\\s*["']?nitm:${name}["']?\\s*$`, 'm'));
      const skill = fs.readFileSync(codex, 'utf8');
      assert.match(skill, new RegExp(`^name:\\s*nitm-${name}\\s*$`, 'm'));
      assert.match(skill, /^description:\s*\S/m);
      assert.ok(skill.includes(`.claude/prompt-snippets/${name}.md`));
      assert.match(fs.readFileSync(path.join(path.dirname(codex), 'agents/openai.yaml'), 'utf8'), /policy:\s*\n\s+allow_implicit_invocation:\s*false/);
      const command = config.commands[`nitm:${name}`];
      assert.ok(command && typeof command.description === 'string' && command.description.trim());
      assert.ok(command.template.includes(`.claude/prompt-snippets/${name}.md`));
      assert.ok(command.template.includes('$ARGUMENTS'));
      for (const old of [`.claude/commands/${name}.md`, `.cursor/commands/${name}.md`, `.github/prompts/${name}.prompt.md`, `.opencode/commands/${name}.md`]) {
        assert.equal(fs.existsSync(path.join(base, old)), false, `old command remains: ${old}`);
      }
      assert.equal(fs.existsSync(path.join(base, '.codex/skills', name)), false);
      assert.equal(Object.hasOwn(config.commands, name), false);
    }
    noColons(base);
  });
}
