'use strict';

// Preloaded into the CLI: a verified engine whose installation is one file in HOME, so a test can tell
// whether it was installed. Roadmap and setup checks report nothing to do.
const fs = require('node:fs');
const path = require('node:path');
const engine = require('../../bin/engine.js');
if (process.env.STUB_PANEL_STATE) require('../../bin/factory-panel.js').panelState = () => process.env.STUB_PANEL_STATE;

const sha = 'a'.repeat(64);
const file = path.join(process.env.HOME, '.nitm', 'engines', 'stub');
engine.resolveEngine = () => ({ status: 'verified', target: 'test-test', sha256: sha, sourceRevision: 'b'.repeat(40), manifestSha256: sha, goVersion: 'go',
  ...(process.env.STUB_PANEL_BUILD === 'yes' ? {
    file: __filename, sha256: require('node:crypto').createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
  } : {}) });
engine.identity = (e) => ({ status: e.status, target: e.target, sha256: e.sha256 });
engine.installedPlan = () => ({ file, sha256: sha, action: fs.existsSync(file) ? 'reuse' : 'create' });
engine.inspectInstalled = () => (fs.existsSync(file) ? 'reuse' : 'create');
engine.installVerified = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'engine'); };
// factory auto-pr: consent is a file in HOME, refused while the settings it needs are unfilled.
function autoPR(action, root) {
  const consent = path.join(process.env.HOME, 'consent');
  if (action === 'status') return { autoPR: fs.existsSync(consent) ? 'on' : 'off' };
  if (/\{\{DEFAULT_BRANCH\}\}/.test(fs.readFileSync(path.join(root, 'factory', 'README.md'), 'utf8')))
    return { code: 'settings_incomplete', error: 'Factory settings are incomplete: factory/README.md needs DEFAULT_BRANCH and MERGE_MODE (local or push-mr).' };
  fs.writeFileSync(consent, 'on');
  return { autoPR: 'on', to: 'github.com/acme/app', base: 'main' };
}
engine.runEngine = (_, args) => ({ status: 0, stdout: JSON.stringify(args[1] === 'auto-pr' ? autoPR(args[2], args[4]) : args[0] === 'setup'
  ? { schemaVersion: 1, setup: { status: 'passed', gaps: [], unchecked: [] } }
  : { status: 'consistent', outcome: 'ok', wrote: [], requiredActions: [], findings: [] }) });
