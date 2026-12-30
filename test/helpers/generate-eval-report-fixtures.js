'use strict';

// Generates the release-test fixtures with the actual suite writer and synthetic
// ledger/audit inputs. No runner, model, credentials, or external effects.
const fs = require('node:fs');
const path = require('node:path');

function generate(live, scratch, out) {
  const { writeSuiteReport, suiteDigest, evidenceDigest } = require(path.join(live, 'report'));
  const { openLedger } = require(path.join(live, 'proxy-ledger'));
  const { cellDigest } = require(path.join(live, 'paid'));
  const { writeEvidence } = require(path.join(live, 'evidence'));
  const { writeAudit, mark } = require(path.join(live, 'review'));
  const caps = { usd: 5, tokens: 100, ms: 60000, calls: 5 };
  const identity = { toolkit: '9'.repeat(64), harness: 'd'.repeat(64), inputs: 'e'.repeat(64), matcher: 'f'.repeat(64) };
  fs.mkdirSync(path.join(out, 'state', 'runs'), { recursive: true });
  fs.mkdirSync(path.join(scratch, 'suites'), { recursive: true });
  for (const [mode, pairs] of Object.entries({ paid: [['case-one', 'opus'], ['case-two', 'haiku']],
    scripted: [['case-one', 'scripted-model'], ['case-three', 'scripted-model']] })) {
    const ledgerFile = path.join(scratch, 'suites', `${mode}.jsonl`);
    const ledger = openLedger(ledgerFile, { caps });
    const expected = pairs.map(([name, tier]) => ({ case: name, tier, repeat: 1,
      digest: cellDigest(identity, mode === 'paid' ? 'anthropic' : 'scripted', tier) }));
    const runs = [];
    try {
      for (const [i, e] of expected.entries()) {
        const run = `${mode}-20260101000000000-00000${i}`;
        runs.push({ run });
        const toolkit = { version: '7.0.0', commit: 'c'.repeat(40), dirty: false, digest: 'b'.repeat(64), engine: 'fixture', tree: 'd'.repeat(40) };
        const folder = path.join(scratch, 'runs', run);
        fs.mkdirSync(path.join(folder, 'private'), { recursive: true });
        const trace = path.join(folder, 'private', 'trace.jsonl');
        fs.writeFileSync(trace, 'trace\n');
        fs.writeFileSync(trace.replace('.jsonl', '.sidecar.json'), '{}\n');
        const manifest = writeEvidence(folder, folder, run, ['private/trace.jsonl', 'private/trace.sidecar.json']);
        let audit = null;
        if (i === 0) {
          const dir = path.join(scratch, 'audit');
          audit = writeAudit(dir, run, [{ question: 'Synthetic approval' }]);
          mark(dir, run, 1, 'right');
        }
        ledger.openRun(run, caps, { real: mode === 'paid', mode, case: e.case, tier: e.tier, repeat: e.repeat,
          digest: e.digest, toolkit, identity });
        const { id } = ledger.reserve(run, { usd: 0.5, tokens: 10 });
        ledger.settle(id, { usd: 0.1, tokens: 5 });
        ledger.finishRun(run, { verdict: 'PASS', tier: e.tier, repeat: 1, ms: 1, evidence: evidenceDigest(trace), trace, manifest, audit });
        fs.cpSync(folder, path.join(out, 'state', 'runs', run), { recursive: true });
      }
    } finally { ledger.close(); }
    writeSuiteReport({ name: mode, mode, digest: suiteDigest(expected), expected, runs, ledger: ledgerFile }, { dir: out });
  }
  fs.cpSync(path.join(scratch, 'audit'), path.join(out, 'state', 'audit'), { recursive: true });
}

module.exports = { generate };
