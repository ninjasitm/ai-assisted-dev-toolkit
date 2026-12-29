'use strict';

require('./helpers/tmp-clean.js');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const script = path.join(root, 'scripts/check-command-parity.js');
const paths = ['.claude/commands', '.cursor/commands', '.github/prompts', '.codex/skills', '.opencode/commands', '.opencode/opencode.jsonc'];

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-command-parity-'));
  for (const layout of ['repo', 'monorepo']) for (const item of paths) {
    const to = path.join(dir, 'src', layout, item);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(path.join(root, 'src', layout, item), to, { recursive: true });
  }
  return dir;
}

function run(dir) {
  return spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
}

for (const layout of ['repo', 'monorepo']) {
  for (const [tool, file, extra] of [
    ['Claude', '.claude/commands/nitm/plan.md', '.claude/commands/nitm/extra.md'],
    ['Cursor', '.cursor/commands/nitm-plan.md', '.cursor/commands/nitm-extra.md'],
    ['Copilot', '.github/prompts/nitm-plan.prompt.md', '.github/prompts/nitm-extra.prompt.md'],
    ['Codex', '.codex/skills/nitm-plan', '.codex/skills/nitm-extra'],
    ['OpenCode file', '.opencode/commands/ponytail.md', '.opencode/commands/extra.md'],
  ]) {
    for (const kind of ['missing', 'extra']) test(`${layout} ${tool}: ${kind} command fails parity`, () => {
      const dir = fixture();
      try {
        assert.equal(run(dir).status, 0);
        const base = path.join(dir, 'src', layout);
        if (kind === 'missing') fs.rmSync(path.join(base, file), { recursive: true });
        else fs.cpSync(path.join(base, file), path.join(base, extra), { recursive: true });
        assert.notEqual(run(dir).status, 0);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }
  for (const kind of ['missing', 'extra', 'arguments']) test(`${layout} OpenCode: ${kind} entry fails parity`, () => {
    const dir = fixture();
    try {
      const file = path.join(dir, 'src', layout, '.opencode/opencode.jsonc');
      const config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, ''));
      if (kind === 'missing') delete config.commands['nitm:plan'];
      else if (kind === 'extra') config.commands['nitm:extra'] = config.commands['nitm:plan'];
      else config.commands['nitm:plan'].template = config.commands['nitm:plan'].template.replace('$ARGUMENTS', '');
      fs.writeFileSync(file, JSON.stringify(config));
      assert.notEqual(run(dir).status, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
