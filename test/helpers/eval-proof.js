'use strict';

// Synthetic eval proof and merge facts for release-gate tests. The signing key is made per call.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { sign, contentTree } = require('../../scripts/v7-promote');

const inventoryPath = path.join(__dirname, '../fixtures/v7/eval-inventory');
const inventory = JSON.parse(fs.readFileSync(path.join(inventoryPath, 'release.json')));
const paidRuns = inventory.cases.flatMap(c => c.paid);
const scriptedRuns = inventory.cases.flatMap(c => c.files.map(file => ({ file, tier: 'scripted-model', repeat: 1 })));
const sampleRuns = ['boundary-a-repo', 'protected-repo'].map(file => ({ file, tier: 'sonnet', repeat: 1 }));
const sampleModel = 'claude-sonnet-5-6';
const cell = r => `${r.file} ${r.tier} #${r.repeat}`;
const cells = ['case-one opus #1', 'case-three haiku #1', ...paidRuns.map(cell)];
const scriptedCells = ['case-one scripted-model #1', 'case-three scripted-model #1', ...scriptedRuns.map(cell)];
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const packageDigest = 'b'.repeat(64);
const sourceDigest = '9'.repeat(64);
const runName = (kind, index) => `${kind}-20260101000000000-${String(index + 2).padStart(6, '0')}`;
const goFromEnv = process.env.NITM_GO;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const reportFixtures = path.join(__dirname, '../fixtures/v7/eval-reports');

// Golden writer output created by generate-eval-report-fixtures.js from a
// synthetic ledger. Substitute the test repository's content identity.
function suiteReport({ commit, tree, evidence, version, verdict = 'PASS', kind = 'paid', mode = kind,
  clean = true, edit = text => text, sample = false, samplePaid = sampleRuns, model = sampleModel }) {
  if (!fs.existsSync(path.join(evidence, 'runs'))) fs.cpSync(path.join(reportFixtures, 'state'), evidence, { recursive: true });
  let text = fs.readFileSync(path.join(reportFixtures, `${kind}.md`), 'utf8')
    .replaceAll('c'.repeat(40), commit).replace(', tree ' + 'd'.repeat(40), `, tree ${tree}`)
    .replace('Toolkit under test: 7.0.0,', `Toolkit under test: ${version},`);
  if (kind === 'paid') text = text.replaceAll('case-two', 'case-three');
  const goldCells = kind === 'paid' ? [{ file: 'case-one', tier: 'opus', repeat: 1 }, { file: 'case-three', tier: 'haiku', repeat: 1 }]
    : [{ file: 'case-one', tier: 'scripted-model', repeat: 1 }, { file: 'case-three', tier: 'scripted-model', repeat: 1 }];
  const selected = kind === 'paid' ? samplePaid : scriptedRuns;
  const baselineCells = sample ? selected.slice(0, 2) : goldCells;
  const toolkit = { version, commit, digest: packageDigest };
  baselineCells.forEach((item, index) => {
    const run = `${kind}-20260101000000000-00000${index}`, root = path.join(evidence, 'runs', run);
    const original = fs.readFileSync(path.join(reportFixtures, 'state/runs', run, 'evidence.json'));
    const manifest = JSON.parse(original);
    const audit = index === 0 ? digest(fs.readFileSync(path.join(evidence, 'audit', `${run}.json`))) : null;
    const identity = identityBytes(run, kind, item, toolkit, audit);
    write(path.join(root, 'private/identity.json'), identity);
    manifest.files.push(entry('private/identity.json', identity));
    if (kind === 'paid') {
      const paid = paidFiles(run, item, root, { usd: 0.1, tokens: 5, calls: 1 }, sample ? model : undefined);
      manifest.files = [...manifest.files.filter(f => !paid.some(p => p.path === f.path)), ...paid];
    } else manifest.files.push(scriptedScore(root));
    manifest.files.sort((a, b) => a.path.localeCompare(b.path));
    const bytes = JSON.stringify(manifest);
    write(path.join(root, 'evidence.json'), bytes);
    text = text.replace(digest(original), digest(bytes));
    if (sample) {
      const columns = r => `| ${r.file} | ${r.tier} | ${r.repeat} |`;
      text = text.replaceAll(columns(goldCells[index]), columns(item));
    }
  });
  const additional = sample ? selected.slice(2) : kind === 'paid' ? paidRuns : scriptedRuns;
  const rows = [], details = [], audits = [];
  additional.forEach((item, index) => {
    const run = runName(kind, index);
    const prefix = path.join(evidence, 'runs', run);
    const identity = identityBytes(run, kind, item, toolkit);
    write(path.join(prefix, 'private/identity.json'), identity);
    const files = [entry('private/identity.json', identity)];
    if (sample && kind === 'paid') files.push(...paidFiles(run, item, prefix, { usd: 0.1, tokens: 5, calls: 1 }, model));
    else {
      const payload = Buffer.from('synthetic evidence\n');
      write(path.join(prefix, 'private/trace.jsonl'), payload);
      files.push(entry('private/trace.jsonl', payload));
      if (kind === 'paid') files.push(...paidFiles(run, item, prefix));
      else files.push(scriptedScore(prefix));
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    const manifest = JSON.stringify({ schemaVersion: 1, run, files });
    write(path.join(prefix, 'evidence.json'), manifest);
    rows.push(`| PASS | ${item.file} | ${item.tier} | ${item.repeat} | ${kind} | - | [page](${run}.md) |`);
    details.push(`| ${item.file} | ${item.tier} | ${item.repeat} | ${kind} | ${sourceDigest} | ${'d'.repeat(64)} | ${'e'.repeat(64)} | ${'f'.repeat(64)} | ${commit} | ${run} | - | - | - | ${digest(manifest)} |`);
    audits.push(`| ${run} | 0 | 0 | - |`);
  });
  text = text.replace('2 PASS, 0 suite problems', `${additional.length + 2} PASS, 0 suite problems`)
    .replace('\nApproval rule:', `\n${rows.join('\n')}\n\nApproval rule:`)
    .replace('\n## Cells\n', `\n${audits.join('\n')}\n\n## Cells\n`)
    .replace('\n## Replaced attempts\n', `\n${details.join('\n')}\n\n## Replaced attempts\n`);
  if (sample && kind === 'paid' && additional.length) text = text
    .replace('| usd | 5 | 0.2 |', `| usd | 5 | ${selected.length / 10} |`)
    .replace('| tokens | 100 | 10 |', `| tokens | 100 | ${selected.length * 5} |`)
    .replace('| calls | 5 | 2 |', `| calls | 5 | ${selected.length} |`);
  if (!clean) text = text.replace('clean checkout', 'DIRTY checkout (development only)');
  if (verdict !== 'PASS') text = text.replace(/^PASS:/, `${verdict}:`).replace('| PASS |', `| ${verdict} |`);
  if (mode !== kind) text = text.replaceAll(`| ${kind} |`, `| ${mode} |`);
  return edit(text);
}

const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};
const entry = (path, bytes) => ({ path, bytes: Buffer.byteLength(bytes), sha256: digest(bytes) });
const identityBytes = (run, mode, item, toolkit, audit = null) =>
  JSON.stringify({ schema: 1, run, mode, case: item.file, tier: item.tier, repeat: item.repeat, toolkit, audit });

function sealRun(state, run, files) {
  const prefix = path.join(state, 'runs', run);
  const entries = Object.keys(files).sort().map(name => {
    write(path.join(prefix, name), files[name]);
    return entry(name, files[name]);
  });
  const manifest = JSON.stringify({ schemaVersion: 1, run, files: entries });
  write(path.join(prefix, 'evidence.json'), manifest);
  return digest(manifest);
}
function scriptedScore(root) {
  const file = 'private/score.json';
  const bytes = JSON.stringify({ verdict: 'PASS', stop: null,
    scored: { verdict: 'PASS', invalid: false, hard: [], missing: [], reliability: [] }, observed: { fail: [], missing: [] } });
  write(path.join(root, file), bytes);
  return entry(file, bytes);
}
function paidFiles(run, item, root, cost = { usd: 0, tokens: 0, calls: 0 }, model) {
  const identity = { toolkit: sourceDigest, harness: 'd'.repeat(64), inputs: 'e'.repeat(64), matcher: 'f'.repeat(64) };
  const suiteDigest = digest(JSON.stringify([...Object.values(identity), 'anthropic', item.tier]));
  const files = Object.entries({
    'private/attempt.json': { identity, digest: suiteDigest,
      replaces: null, retry: null, cost, uncertain: 0, latched: null,
      caps: { usd: 5, tokens: 100, calls: 5, ms: 60000 }, suiteCaps: { usd: 5, tokens: 100, calls: 5, ms: 60000 }, ms: 0 },
    'private/score.json': { verdict: 'PASS', stop: null, scored: { verdict: 'PASS', invalid: false, hard: [], missing: [], reliability: [],
      cost: { calls: cost.calls, inputTokens: cost.tokens, outputTokens: 0, costUsd: cost.usd, complete: true } },
    observed: { fail: [], missing: [] } },
    'private/observer-gaps.json': [],
    'private/trace.sidecar.json': { schema: 1, run, cell: { id: run, case: item.file, tier: item.tier, repeat: item.repeat },
      rejected: [], findings: [] },
  }).map(([name, value]) => [name, JSON.stringify(value)]);
  if (model) {
    const request = { requestId: 'one', provider: 'anthropic', model };
    const bill = { inputTokens: cost.tokens, outputTokens: 0, costUsd: cost.usd };
    const jsonl = rows => rows.map(JSON.stringify).join('\n') + '\n';
    files.push(['private/trace.jsonl', jsonl([
      { type: 'run.started', data: { suiteDigest, models: [`anthropic/${model}`] } },
      { type: 'model.request', data: request },
      { type: 'model.response', data: { ...request, ...bill } },
      { type: 'run.finished', data: { exit: 0 } },
    ])], ['private/proxy.jsonl', jsonl([
      { kind: 'model.received', ingress: 'entry' },
      { kind: 'model.request', ingress: 'entry', ...request },
      { kind: 'model.response', ingress: 'entry', ...request, ...bill,
        returnedModel: model, status: 200, outcome: 'ok', reservation: 'settled' },
    ])]);
  }
  return files.map(([name, bytes]) => {
    if (root) write(path.join(root, name), bytes);
    return entry(name, bytes);
  });
}

// A private scratch directory with a key pair; the public half and the policy are written into the repository.
function issuer(dir, required = cells, scripted = scriptedCells, { sample = false } = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-issuer-'));
  if (!goFromEnv) {
    const go = path.join(scratch, 'go');
    write(path.join(go, 'bin', process.platform === 'win32' ? 'go.exe' : 'go'), '');
    fs.chmodSync(path.join(go, 'bin', process.platform === 'win32' ? 'go.exe' : 'go'), 0o755);
    process.env.NITM_GO = go;
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const key = path.join(scratch, 'key.pem');
  fs.writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  write(path.join(dir, 'release/eval-issuer.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
  write(path.join(dir, 'release/eval-policy.json'), JSON.stringify(sample
    ? { schema: 1, cells: paidRuns.map(cell), scripted: scriptedRuns.map(cell) }
    : { schema: 1, cells: required, scripted }));
  write(path.join(dir, 'evals/release.json'), JSON.stringify(sample ? inventory : { ...inventory, cases: [...inventory.cases,
    { files: ['case-one', 'case-three'], scenarios: [], paid: [
      { file: 'case-one', tier: 'opus', repeat: 1 },
      { file: 'case-three', tier: 'haiku', repeat: 1 },
    ] },
  ] }));
  write(path.join(dir, 'evals/coverage.json'), fs.readFileSync(path.join(inventoryPath, 'coverage.json')));
  write(path.join(dir, 'evals/check-coverage.js'), "if (require('fs').existsSync('coverage-fail-' + process.argv[2])) process.exit(1);\n");
  // sign runs the eval tests first; this stand-in passes while test-evals-fail is absent.
  const manifest = path.join(dir, 'package.json');
  write(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')),
    scripts: { 'test:evals': 'node -e "const f=require(\'fs\'); if(f.existsSync(\'test-evals-fail\')) { console.log(f.readFileSync(\'test-evals-fail\',\'utf8\')); process.exit(1); } console.log(\'# tests 1\\\\n# skipped 0\\\\n# todo 0\')" ' } }));
  return { scratch, key };
}

function comparisonReport(commit, version, evidence) {
  const baseline = { version: '6.0.0', commit: '10e79980cfee37db122fc8181d2f4f598897ad40', digest: 'a'.repeat(64) };
  const entries = [];
  paidRuns.forEach((item, index) => {
    if (!item.comparison) return;
    const run = runName('baseline', index), prefix = path.join(evidence, 'runs', run);
    const payload = JSON.stringify({ ...baseline });
    write(path.join(prefix, 'private/toolkit.json'), payload);
    const identity = identityBytes(run, 'paid', item, baseline);
    write(path.join(prefix, 'private/identity.json'), identity);
    const manifest = JSON.stringify({ schemaVersion: 1, run, files: [entry('private/identity.json', identity), entry('private/toolkit.json', payload)] });
    write(path.join(prefix, 'evidence.json'), manifest);
    const paidRun = runName('paid', index);
    const paidPayload = Buffer.from('synthetic evidence\n');
    const paidIdentity = identityBytes(paidRun, 'paid', item, { version, commit, digest: packageDigest });
    const paidManifest = JSON.stringify({ schemaVersion: 1, run: paidRun, files: [
      ...paidFiles(paidRun, item), entry('private/identity.json', paidIdentity), entry('private/trace.jsonl', paidPayload),
    ].sort((a, b) => a.path.localeCompare(b.path)) });
    entries.push({ cell: cell(item), v6: { run, evidenceSha256: digest(manifest) }, v7: { run: paidRun, evidenceSha256: digest(paidManifest) } });
  });
  return { schema: 1, kind: 'v6-v7-comparison', version, commit, verdict: 'PASS', baseline, cells: entries };
}
// Commits issuer and policy, signs a passing report for that commit, and commits only the proof.
function evalProof(dir) {
  const { scratch, key } = issuer(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'eval policy');
  const commit = git(dir, 'rev-parse', 'HEAD');
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const tree = contentTree(dir, commit, version);
  const report = path.join(scratch, 'suite.md');
  fs.writeFileSync(report, suiteReport({ commit, tree, version, evidence: scratch }));
  const scripted = path.join(scratch, 'scripted.md');
  fs.writeFileSync(scripted, suiteReport({ commit, tree, version, evidence: scratch, kind: 'scripted' }));
  const comparison = path.join(scratch, 'comparison.json');
  fs.writeFileSync(comparison, JSON.stringify(comparisonReport(commit, version, scratch)));
  sign({ cwd: dir, report, scripted, comparison, commit, key, evidence: scratch });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'eval proof');
  fs.rmSync(scratch, { recursive: true, force: true });
}

const mergedPull = (sha, repo) => ({ merged_at: '2000-01-01T00:00:00Z', merge_commit_sha: sha, base: { ref: 'main', repo: { full_name: repo } } });

module.exports = { evalProof, issuer, suiteReport, comparisonReport, mergedPull, cells, scriptedCells, reportFixtures, sampleRuns, sampleModel, sealRun };
