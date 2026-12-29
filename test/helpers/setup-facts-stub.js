'use strict';

module.exports = function facts(root) {
  return {
    schema: 1, definitions: 'a'.repeat(64), root, package: '7.0.0', installed: '7.0.0',
    type: 'repo', mode: 'project',
    selection: { state: 'ok', harnesses: ['codex'], exclude: [], only: [] },
    files: { missing: [], undecided: [], placeholders: [], wrappers: [], stale: [], customized: [], unchecked: [], dangling: [] },
    guides: { deploy: false, design: [] },
    notRelevant: [], skills: [], commands: [],
    factory: { requested: false, engine: 'unchecked' }, hooks: { requested: false, opencode: null },
    global: null, inputs: { files: [], dirs: [] },
  };
};
