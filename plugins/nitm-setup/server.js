'use strict';

// OpenCode V2 server entry: the setup skill and project-opted-in runtime.
// CommonJS without dependencies: OpenCode reads `id` and `setup` from the default export.

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { hooksEnabled, claim } = require('../../bin/runtime-v7/hooks-config.cjs');

const FILE = path.join(__dirname, 'skills', 'nitm-project-setup', 'SKILL.md');

function skill() {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(fs.readFileSync(FILE, 'utf8'));
  if (!match) throw new Error(`Missing frontmatter in ${FILE}`);
  // One-line scalars only; surrounding quotes are dropped.
  const field = (name) => new RegExp(`^${name}: *(.+?) *$`, 'm').exec(match[1])[1].replace(/^(["'])(.*)\1$/, '$2');
  return { id: field('name'), name: field('name'), description: field('description'), path: FILE, content: match[2] };
}

module.exports = {
  id: 'nitm-setup',
  async setup(ctx) {
    const entry = skill();
    await ctx.skill.transform((editor) => { editor.add(entry); });
    const directory = ctx.location?.directory;
    if (!hooksEnabled(directory)) return;
    const release = claim(directory, 'server');
    if (!release) return;
    try {
      const runtime = await import(pathToFileURL(path.join(__dirname, '../../bin/runtime-v7/server.js')).href);
      const dispose = await runtime.default.setup(ctx);
      return async () => { try { await dispose?.(); } finally { release(); } };
    } catch (error) {
      release();
      throw error;
    }
  },
};
