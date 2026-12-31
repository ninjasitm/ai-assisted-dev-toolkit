require('./helpers/tmp-clean.js');
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// https://opencode.ai/v2/docs/migrate-v1: skills.paths -> skills, plugin -> plugins.
// https://opencode.ai/v2/docs/skills#sources: local sources are directories,
// not Markdown globs; discovery finds nested SKILL.md files within each source.
// Correct the old .agents/skills/**/*.md and .claude/skills/**/*.md accordingly.
const preservedSettings = {
  $schema: 'https://opencode.ai/config.json',
  instructions: [
    'AGENTS.md',
    '.opencode/rules/*.md',
    '.agents/skills/orient-to-recent-work/SKILL.md',
  ],
  lsp: true,
};
const skills = ['.agents/skills', '.claude/skills'];
// The templates register no plugins (DCP removed in v7); user plugins are preserved at install.
const plugins = [];

for (const [name, file, template] of [
  ['root', '.opencode/opencode.jsonc', false],
  ['repo', 'src/repo/.opencode/opencode.jsonc', true],
  ['monorepo', 'src/monorepo/.opencode/opencode.jsonc', true],
]) {
  test(`${name}: native V2 config preserves unrelated settings and plugin policy`, () => {
    // Strip only whole-line comments used by these bounded JSONC fixtures.
    const source = readFileSync(path.join(__dirname, '..', file), 'utf8');
    const config = JSON.parse(source.replace(/^\s*\/\/.*$/gm, ''));
    if (template) {
      assert.match(source, /\/\/ "opentmux": V1-only/);
      assert.doesNotMatch(source, /ponytail.*omitted|local V2 plugin owns/);
      // The OpenCode Ponytail plugin is installed globally by the operator, never registered here.
      assert.doesNotMatch(source, /ponytail/i);
      assert.equal(config.plugins.some((plugin) => plugin.includes('ponytail')), false,
        'template must not register the Ponytail OpenCode plugin');
    }

    assert.doesNotMatch(source, /dcp|dynamic.context/i, 'DCP must not be registered or recommended');
    assert.ok(Array.isArray(config.skills), 'skills must use the native V2 array');
    assert.equal(Object.hasOwn(config, 'plugin'), false, 'legacy plugin key must be absent');
    if (!template) {
      // The root uses its own published setup plugin, at a pinned version, and registers nothing else.
      assert.equal(config.plugins.length, 1, 'root must register only its own setup plugin');
      assert.match(config.plugins[0], /^nitm-ai-assisted-dev-toolkit@\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
    }
    const { commands, ...otherSettings } = config;
    assert.ok(commands && typeof commands === 'object');
    assert.deepEqual(otherSettings, {
      ...preservedSettings,
      skills,
      plugins: template ? plugins : config.plugins,
    });
  });
}

for (const root of ['.opencode', 'src/repo/.opencode', 'src/monorepo/.opencode']) {
  for (const extension of ['js', 'mjs', 'ts']) {
    const file = path.join(__dirname, '..', root, 'plugins', `ponytail.${extension}`);
    test(`${root}: local ponytail plugin ${extension} copy is absent`, () => {
      assert.equal(existsSync(file), false, `${file} should be absent`);
    });
  }
}
