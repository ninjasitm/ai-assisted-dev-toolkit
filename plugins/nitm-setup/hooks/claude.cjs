'use strict';

// Entry of the Claude Code hooks: `event` answers one hook event, `watch` waits in
// the background for an answer from the Factory app. Off unless the project says
// "hooks": true in .nitm/toolkit.json; nothing else is loaded until that is known,
// because Claude Code starts this for every matching tool call.

const { hooksState } = require('../lib/runtime-v7/hooks-config.cjs');

const directory = process.env.CLAUDE_PROJECT_DIR || process.cwd();
if (hooksState(directory).enabled) import('../lib/claude.mjs').then(({ main }) => main(process.argv[2]));
