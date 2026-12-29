'use strict';

// Preloaded into the CLI: a verified engine whose installation is one file in HOME, so a test can tell
// whether it was installed. Roadmap and setup checks report nothing to do.
const fs = require('node:fs');
const path = require('node:path');
const engine = require('../../bin/engine.js');

const sha = 'a'.repeat(64);
const file = path.join(process.env.HOME, '.nitm', 'engines', 'stub');
engine.resolveEngine = () => ({ status: 'verified', target: 'test-test', sha256: sha, sourceRevision: 'b'.repeat(40), manifestSha256: sha, goVersion: 'go' });
engine.identity = (e) => ({ status: e.status, target: e.target, sha256: e.sha256 });
engine.installedPlan = () => ({ file, sha256: sha, action: fs.existsSync(file) ? 'reuse' : 'create' });
engine.inspectInstalled = () => (fs.existsSync(file) ? 'reuse' : 'create');
engine.installVerified = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'engine'); };
engine.runEngine = (_, args) => ({ status: 0, stdout: JSON.stringify(args[0] === 'setup'
  ? { schemaVersion: 1, setup: { status: 'passed', gaps: [], unchecked: [] } }
  : { status: 'consistent', outcome: 'ok', wrote: [], requiredActions: [], findings: [] }) });
