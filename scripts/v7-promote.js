#!/usr/bin/env node
'use strict';

// Promotion gate: decides whether the retained candidate tarball may be published.
// No network, no model call and no build. The workflow collects GitHub and npm facts and passes
// them in as JSON files. The record is an attestation committed by a maintainer;
// this checks that it matches the retained bytes, not that the live checks happened.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');

// One live check per thing the OpenCode plugin does.
const triggers = ['gate.refused', 'reminder.added', 'answer.delivered', 'session.completed', 'session.failed', 'decision.required', 'shell.env', 'skill.invoked', 'context.usage'];
const supported = { 'linux-amd64': { harness: 'opencode', harnessVersion: '2.6.7' } };
const events = ['workflow_run', 'workflow_dispatch'];
// Lowering these approved minimums requires the user's decision.
const minimumRuns = { cells: 49, scripted: 59, comparison: 24 };
const baselineCommit = '10e79980cfee37db122fc8181d2f4f598897ad40';
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[A-Za-z][0-9A-Za-z-]*(\.\d+)*)?$/;
const rebuild = 'Build a new candidate and write a new record.';

function need(ok, message) {
  if (!ok) throw new Error(message);
}
const hex = (value, length) => typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);
function keys(value, expected, name) {
  need(value && typeof value === 'object' && !Array.isArray(value) &&
    JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort()),
  `${name} must have exactly these fields: ${expected.join(', ')}`);
}

// JSON.parse silently keeps the last duplicate key, so a reviewer could read a different value.
function strictJson(text) {
  const value = JSON.parse(text);
  const stack = [];
  const tokens = text.match(/"(?:\\.|[^"\\])*"|[{}[\]:]/g) || [];
  tokens.forEach((token, i) => {
    if (token === '{' || token === '[') stack.push(new Set());
    else if (token === '}' || token === ']') stack.pop();
    else if (token[0] === '"' && tokens[i + 1] === ':') {
      const key = JSON.parse(token);
      need(!stack.at(-1).has(key), `Duplicate key in record: ${key}`);
      stack.at(-1).add(key);
    }
  });
  return value;
}

function parseRecord(text) {
  const record = strictJson(text);
  keys(record, ['schema', 'version', 'candidateRevision', 'candidateRunId', 'tarballSha256', 'targets'], 'Record');
  need(record.schema === 1, 'Record schema must be 1');
  need(versionPattern.test(record.version), 'Record version is not a release version');
  need(hex(record.candidateRevision, 40), 'candidateRevision must be a 40-character commit');
  need(Number.isSafeInteger(record.candidateRunId) && record.candidateRunId > 0, 'candidateRunId must be a positive integer');
  need(hex(record.tarballSha256, 64), 'tarballSha256 must be 64 hex characters');
  const names = Object.keys(record.targets || {});
  need(names.length > 0, 'Record needs at least one supported target');
  for (const name of names) {
    need(Object.hasOwn(supported, name), `Unsupported target: ${name}`);
    const target = record.targets[name];
    keys(target, ['harness', 'harnessVersion', 'executableSha256', 'verdicts'], name);
    need(target.harness === supported[name].harness && target.harnessVersion === supported[name].harnessVersion,
      `Unsupported harness for ${name}`);
    need(hex(target.executableSha256, 64), `${name} executableSha256 must be 64 hex characters`);
    keys(target.verdicts, triggers, `${name} verdicts`);
    for (const trigger of triggers) {
      const result = target.verdicts[trigger];
      keys(result, ['verdict', 'evidenceSha256', 'reviewedBy'], `${name} ${trigger}`);
      need(result.verdict === 'PASS', `${name} ${trigger} is not PASS`);
      need(hex(result.evidenceSha256, 64), `${name} ${trigger} needs an evidence digest`);
      need(typeof result.reviewedBy === 'string' && result.reviewedBy.trim(), `${name} ${trigger} needs a reviewer`);
    }
  }
  return record;
}

// ---- Local eval proof: every eval runs locally, paid or free; CI only checks the signed result. ----

const issuerPath = 'release/eval-issuer.pem';
const policyPath = 'release/eval-policy.json';
const proofPath = version => `release/qualification/${version}.evals.json`;
const proofFields = ['schema', 'version', 'verdict', 'commit', 'tree', 'reportSha256', 'cells', 'scriptedSha256', 'scripted', 'audit', 'comparisonSha256', 'comparison'];
const sampleFields = ['basis', 'acceptance', 'paidSampleRuns', 'reviewTimeoutRetries', 'earlierPaidAttempts'];
const sampleBasis = '7.0.0-paid-sample';
const sampleAcceptance = 'The owner approved on December 30, 2026: the full paid suite and the paid comparison with version 6 were not run. No paid evidence shows that version 7 does at least as well as version 6, and the owner accepts that. Both are deferred to 7.1.';
const sampleCells = ['boundary-a-repo sonnet #1', 'protected-repo sonnet #1'];
const sampleModel = 'claude-sonnet-5-6';
const isSampleShape = proof => sampleFields.some(field => Object.hasOwn(proof, field));
const signedBytes = proof => Buffer.from(JSON.stringify([...proofFields, ...(isSampleShape(proof) ? sampleFields : [])].map(field => proof[field])));
const sampleSummary = proof => `Basis: ${proof.basis} (scripted evals and a paid sample, not the full paid proof).\n${proof.acceptance}\nPaid sample runs:\n${proof.paidSampleRuns.map(({ cell, run, model }) => `${cell}: ${run} (${model})`).join('\n')}\nReview timeout retries:\n${proof.reviewTimeoutRetries.map(({ cell, previous, rerun }) => `${cell}: ${previous} -> ${rerun}`).join('\n')}\nEarlier paid attempts:\n${proof.earlierPaidAttempts.map(item => `${item.run}: ${item.commit} ${item.case} ${item.outcome} USD ${item.cost.usd} tokens ${item.cost.tokens} calls ${item.cost.calls}`).join('\n')}`;
const gitIn = (cwd, env) => (...args) =>
  execFileSync('git', args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const versionAt = (git, rev) => {
  const { version } = JSON.parse(git('show', `${rev}:package.json`));
  need(versionPattern.test(version), 'package.json version is not a release version');
  return version;
};
const fileAt = (git, rev, file, missing) => {
  try {
    return git('show', `${rev}:${file}`);
  } catch {
    throw new Error(`${missing}: ${file} is not committed`);
  }
};

// The content the evals measured: the whole tree except the two files that are written about it afterwards.
function contentTree(cwd, rev, version) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-tree-'));
  try {
    const git = gitIn(cwd, { GIT_INDEX_FILE: path.join(scratch, 'index') });
    git('read-tree', rev);
    git('update-index', '--force-remove', '--', proofPath(version), `release/qualification/${version}.json`);
    return git('write-tree').trim();
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function checkProof({ cwd = process.cwd(), rev = 'HEAD' } = {}) {
  const git = gitIn(cwd);
  const version = versionAt(git, rev);
  const proof = strictJson(fileAt(git, rev, proofPath(version), 'No eval proof'));
  need(Object.hasOwn(proof, 'audit'), 'No approval audit result in the proof. Sign again with audited reports.');
  keys(proof, [...proofFields, ...(isSampleShape(proof) ? sampleFields : []), 'signature'], 'Eval proof');
  const issuer = fileAt(git, rev, issuerPath, 'No eval issuer key');
  if (process.env.NITM_REQUIRE_EVAL_ISSUER === '1') checkIssuer(issuer, process.env.EVAL_ISSUER_SHA256);
  need(typeof proof.signature === 'string' &&
    crypto.verify(null, signedBytes(proof), issuer, Buffer.from(proof.signature, 'base64')),
  'Eval proof signature does not verify');
  need(proof.schema === 1 && proof.version === version, 'Eval proof is for another version');
  need(proof.verdict === 'PASS', 'Eval proof is not PASS');
  need(proof.tree === contentTree(cwd, rev, version), 'Eval proof is for other content. Run the evals on this content.');
  keys(proof.audit, ['paid', 'scripted'], 'Approval audit');
  need(hex(proof.audit.paid, 64) && hex(proof.audit.scripted, 64), 'Invalid approval audit result. Sign again with audited reports.');
  if (isSampleShape(proof)) {
    need(version === '7.0.0' && proof.basis === sampleBasis && proof.acceptance === sampleAcceptance &&
      proof.comparisonSha256 === null && Array.isArray(proof.comparison) && !proof.comparison.length &&
      Array.isArray(proof.cells) && Array.isArray(proof.paidSampleRuns) &&
      Array.isArray(proof.reviewTimeoutRetries) && Array.isArray(proof.earlierPaidAttempts), 'Invalid paid sample proof.');
    for (const item of proof.paidSampleRuns) {
      keys(item, ['cell', 'run', 'model'], 'Paid sample run');
      need(typeof item.cell === 'string' && runId.test(item.run) && typeof item.model === 'string', 'Invalid paid sample run.');
    }
    need(JSON.stringify(proof.paidSampleRuns.map(item => item.cell).sort()) === JSON.stringify([...proof.cells].sort()) &&
      new Set(proof.paidSampleRuns.map(item => item.run)).size === proof.paidSampleRuns.length &&
      sampleCells.every(cell => proof.paidSampleRuns.some(item => item.cell === cell && item.model === sampleModel)),
    'Invalid paid sample runs.');
    for (const item of proof.reviewTimeoutRetries) {
      keys(item, ['cell', 'previous', 'rerun'], 'Review timeout retry');
      need(proof.cells.includes(item.cell) && runId.test(item.previous) && runId.test(item.rerun), 'Invalid review timeout retry.');
    }
    for (const item of proof.earlierPaidAttempts) {
      keys(item, ['run', 'commit', 'case', 'outcome', 'cost'], 'Earlier paid attempt');
      keys(item.cost, amounts, 'Earlier paid attempt cost');
      need(runId.test(item.run) && hex(item.commit, 40) && word.test(item.case) &&
        ['PASS', 'FAIL', 'NOT_RUN'].includes(item.outcome) && amounts.every(k => amount(item.cost[k])) &&
        Number.isSafeInteger(item.cost.tokens) && Number.isSafeInteger(item.cost.calls), 'Invalid earlier paid attempt.');
    }
  } else need(hex(proof.comparisonSha256, 64), 'Missing comparison report digest. Sign again.');
  requireCells(git, rev, proof);
  return proof;
}

function checkIssuer(issuer, expected) {
  need(hex(expected, 64), 'EVAL_ISSUER_SHA256 is missing or invalid; set the repository variable to the approved issuer fingerprint.');
  need(sha256(issuer) === expected, 'Eval issuer fingerprint does not match EVAL_ISSUER_SHA256.');
}

function checkEvalTests(output) {
  const skipped = output.split(/\r?\n/).filter(line => /^\s*(?:not )?ok \d+ - .*#\s*(?:SKIP|TODO)\b/i.test(line));
  need(!skipped.length, `Eval tests skipped or todo:\n${skipped.join('\n')}`);
  need(/^\s*# tests [1-9]\d*\s*$/m.test(output) && /^\s*# skipped 0\s*$/m.test(output) && /^\s*# todo 0\s*$/m.test(output) &&
    !/^\s*# (?:skipped|todo) [1-9]\d*\s*$/m.test(output),
    'Eval test output is incomplete or reports skipped or todo tests.');
}

function requiredRuns(git, rev) {
  let release, coverage;
  try {
    release = strictJson(fileAt(git, rev, 'evals/release.json', 'No release inventory'));
    coverage = strictJson(fileAt(git, rev, 'evals/coverage.json', 'No coverage inventory'));
  } catch (error) { throw new Error(`Invalid or missing eval inventory: ${error.message}`); }
  const counts = [2, 2, 4, 4, 12, 5, 13, 4, 6, 5, 10, 8, 6, 7, 8, 5];
  const ids = counts.flatMap((count, i) => Array.from({ length: count }, (_, j) => `${String(i + 1).padStart(2, '0')}.${j + 1}`));
  need(Array.isArray(coverage) && coverage.length === 101 && coverage.every((row, i) => row?.id === ids[i]),
    'Coverage inventory must contain all 101 scenarios in order.');
  need(coverage.every(row => row.lane !== 'gap' && typeof row.lane === 'string' && row.scenario && row.test && row.title && row.assertion),
    'Coverage inventory has a gap or malformed row.');
  need(release && release.scriptedRunsPerFile === 1 && Array.isArray(release.cases) && release.cases.length,
    'Malformed eval release inventory.');
  const cells = [], scripted = [], comparison = [], files = new Set(), scenarioFiles = new Map();
  for (const item of release.cases) {
    need(item && Array.isArray(item.files) && item.files.length && Array.isArray(item.paid) && Array.isArray(item.scenarios),
      'Malformed eval release case.');
    for (const file of item.files) {
      need(typeof file === 'string' && /^[\w.-]+$/.test(file) && !files.has(file), 'Invalid or duplicate eval file.');
      files.add(file); scripted.push(`${file} scripted-model #1`);
    }
    for (const id of item.scenarios) {
      need(ids.includes(id) && !scenarioFiles.has(id), 'Invalid or duplicate release scenario.');
      scenarioFiles.set(id, item.files);
    }
    for (const run of item.paid) {
      need(run && item.files.includes(run.file) && ['haiku', 'sonnet', 'opus'].includes(run.tier) &&
        Number.isSafeInteger(run.repeat) && run.repeat > 0 && (run.comparison === undefined || typeof run.comparison === 'boolean'),
      'Malformed paid eval run.');
      const cell = `${run.file} ${run.tier} #${run.repeat}`;
      need(!cells.includes(cell), 'Duplicate paid eval run.');
      cells.push(cell);
      if (run.comparison) comparison.push(cell);
    }
  }
  for (const row of coverage) {
    const expected = scenarioFiles.get(row.id);
    need(expected ? row.lane === 'case-contract' && JSON.stringify(row.cases) === JSON.stringify(expected)
      : row.lane === 'deterministic' && row.cases === undefined, `Coverage mapping differs for ${row.id}.`);
  }
  need(cells.length >= minimumRuns.cells && scripted.length >= minimumRuns.scripted && comparison.length >= minimumRuns.comparison,
    'Eval release inventory is below the approved minimum (49 paid, 59 scripted, 24 comparison runs).');
  return { cells: cells.sort(), scripted: scripted.sort(), comparison: comparison.sort() };
}

function requireCells(git, rev, proof) {
  const policy = strictJson(fileAt(git, rev, policyPath, 'No eval policy'));
  const required = requiredRuns(git, rev);
  need(policy.schema === 1, 'Eval policy schema must be 1');
  for (const [list, kind] of [['cells', 'paid'], ['scripted', 'scripted']]) {
    need(Array.isArray(policy[list]) && policy[list].length > 0, `Eval policy names no required ${kind} runs. Add the required runs to the policy.`);
    const omitted = required[list].filter(cell => !policy[list].includes(cell));
    need(!omitted.length, `Eval policy lacks required ${kind} runs: ${omitted.join(', ')}.`);
    need(Array.isArray(proof[list]), `No ${kind} results. Regenerate the ${kind} report and sign again.`);
    const missing = (list === 'cells' && isSampleShape(proof) ? sampleCells : policy[list]).filter(cell => !proof[list].includes(cell));
    need(missing.length === 0, `Eval proof lacks required ${kind} runs: ${missing.join(', ')}. Complete the missing runs and regenerate the report.`);
  }
  need(Array.isArray(proof.comparison) && proof.comparison.every(cell => typeof cell === 'string') &&
    JSON.stringify([...proof.comparison].sort()) === JSON.stringify(isSampleShape(proof) ? [] : required.comparison),
  'Comparison report must name exactly the required comparison runs.');
  if (isSampleShape(proof)) need(!required.cells.every(cell => proof.cells.includes(cell)), 'Paid sample must not contain the full paid suite.');
}

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const runId = /^[a-z][a-z-]*-[0-9]{17}-[0-9a-f]{6}$/;
const word = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const count = /^(0|[1-9][0-9]*)$/;

function section(text, name) {
  const sections = text.split(/^## /m).slice(1).map(part => part.trimEnd().split('\n')).filter(([title]) => title === name);
  need(sections.length === 1, `Missing or duplicate ${name} section. Regenerate the suite report.`);
  return sections[0].slice(1).filter(Boolean);
}

function table(lines, title, header) {
  const row = line => line.startsWith('|') && line.endsWith('|') ? line.slice(1, -1).split('|').map(value => value.trim()) : [];
  need(row(lines[0] || '').join('|') === header && row(lines[1] || '').join('|') === header.split('|').map(() => '---').join('|'),
    `Invalid ${title} table. Regenerate the suite report.`);
  return lines.slice(2).map(line => {
    const values = row(line);
    need(values.length === header.split('|').length && values.every(Boolean), `Invalid ${title} row. Regenerate the suite report.`);
    return values;
  });
}

// Refuse links at every level below the provided root, not just at the last component.
function evidenceFile(root, rel, optional = false) {
  const parts = rel.split('/');
  need(parts.every(part => part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f]/.test(part)), 'Unsafe evidence path. Restore the original evidence.');
  let file = root;
  for (const [i, part] of parts.entries()) {
    file = path.join(file, part);
    let st;
    try { st = fs.lstatSync(file); } catch (error) {
      if (error.code === 'ENOENT' && optional) return null;
      throw new Error(`Cannot read evidence ${rel}. Restore the original evidence.`);
    }
    need(i === parts.length - 1 ? st.isFile() : st.isDirectory(), `Unsafe evidence path ${rel}. Restore the original evidence without links.`);
  }
  return fs.readFileSync(file);
}

function checkEvidence(root, run, digest) {
  const prefix = `runs/${run}/`;
  const bytes = evidenceFile(root, `${prefix}evidence.json`);
  need(sha256(bytes) === digest, `Evidence manifest digest changed for ${run}. Restore the original evidence.`);
  const manifest = strictJson(bytes.toString('utf8'));
  keys(manifest, ['schemaVersion', 'run', 'files'], 'Evidence manifest (restore the original evidence)');
  need(manifest.schemaVersion === 1 && manifest.run === run && Array.isArray(manifest.files) && manifest.files.length,
    `Invalid evidence manifest for ${run}. Restore the original evidence.`);
  let previous = '';
  const files = new Map();
  for (const entry of manifest.files) {
    keys(entry, ['path', 'bytes', 'sha256'], 'Evidence entry (restore the original evidence)');
    need(typeof entry.path === 'string' && entry.path !== 'evidence.json' && Buffer.compare(Buffer.from(previous), Buffer.from(entry.path)) < 0 &&
      Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 && hex(entry.sha256, 64), `Invalid evidence entry for ${run}. Restore the original evidence.`);
    previous = entry.path;
    const bytes = evidenceFile(root, `${prefix}${entry.path}`);
    need(bytes.length === entry.bytes && sha256(bytes) === entry.sha256, `Evidence file changed for ${run}: ${entry.path}. Restore the original evidence.`);
    files.set(entry.path, bytes);
  }
  return files;
}

function checkIdentity(run, cell, mode, version, commit, toolkitDigest, files) {
  need(files.has('private/identity.json'), `Missing sealed identity for ${run}.`);
  const identity = strictJson(files.get('private/identity.json').toString('utf8'));
  const match = /^([\w.-]+) ([\w.-]+) #([1-9]\d*)$/.exec(cell);
  need(match && identity && typeof identity === 'object' && identity.schema === 1 && identity.run === run && identity.mode === mode &&
    !Object.hasOwn(identity, 'fake') && identity.case === match[1] && identity.tier === match[2] &&
    identity.repeat === Number(match[3]) && identity.toolkit?.version === version &&
    identity.toolkit.commit === commit && identity.toolkit.digest === toolkitDigest,
  `Sealed identity does not match ${mode} provenance for ${cell} (${run}).`);
}

function checkAudit(root, run, granted, right, digest, identity) {
  const refuse = `Incomplete or invalid approval audit for ${run}. Have the second reviewer finish the audit and regenerate the suite report.`;
  need(count.test(granted) && Number.isSafeInteger(Number(granted)) && granted === right, refuse);
  const audit = evidenceFile(root, `audit/${run}.json`, true);
  const marks = evidenceFile(root, `audit/${run}.marks.json`, true);
  if (granted === '0') {
    need(identity.audit === null && digest === '-' && !audit && !marks, refuse);
    return;
  }
  need(hex(digest, 64) && audit && marks, refuse);
  const auditHash = sha256(audit);
  need(identity.audit === auditHash, refuse);
  need(sha256(`${auditHash}\n${sha256(marks)}\n`) === digest, `Approval audit digest changed for ${run}. Restore the original audit and marks.`);
  const saved = strictJson(audit.toString('utf8'));
  const marked = strictJson(marks.toString('utf8'));
  need(saved?.schema === 1 && saved.run === run && Array.isArray(saved.approvals) && saved.approvals.length === Number(granted) &&
    marked?.audit === auditHash && marked.marks && Object.keys(marked.marks).length === Number(right) &&
    saved.approvals.every((_, i) => marked.marks[i + 1] === 'right'), refuse);
}

const identityFields = ['toolkit', 'harness', 'inputs', 'matcher'];
const amounts = ['usd', 'tokens', 'calls'];
const amount = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const reportAmount = s => /^(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(s) && amount(Number(s));
const closeAmount = (a, b) => Math.abs(a - b) <= 1e-10 * Math.max(1, Math.abs(a), Math.abs(b));

function attempt(bytes, run) {
  const a = strictJson(bytes);
  keys(a, ['identity', 'digest', 'replaces', 'retry', 'cost', 'uncertain', 'latched', 'caps', 'suiteCaps', 'ms'], 'Sealed attempt');
  keys(a.identity, identityFields, 'Attempt identity');
  keys(a.cost, amounts, 'Attempt cost');
  need(Object.values(a.identity).every(v => hex(v, 64)) && hex(a.digest, 64) &&
    Object.values(a.cost).every(amount) && Number.isSafeInteger(a.cost.tokens) && Number.isSafeInteger(a.cost.calls) &&
    a.uncertain === 0 && a.latched === null && amount(a.ms) &&
    [...amounts, 'ms'].every(k => amount(a.caps?.[k])) &&
    amounts.every(k => amount(a.suiteCaps?.[k]) && a.cost[k] <= a.caps[k]) &&
    a.ms <= a.caps.ms, `Invalid, over-cap or uncertain sealed attempt for ${run}.`);
  return a;
}

function cleanPass({ score, gaps, sidecar }, cell) {
  need(score.verdict === 'PASS' && score.scored?.verdict === 'PASS' && score.scored.invalid === false &&
    Array.isArray(score.scored.hard) && !score.scored.hard.length && Array.isArray(score.observed?.fail) && !score.observed.fail.length &&
    Array.isArray(score.observed.missing) && !score.observed.missing.length, `Sealed score is not a clean PASS for ${cell}.`);
  need(!gaps.length, `Sealed observer gaps are not empty for ${cell}.`);
  need(!sidecar.rejected.length, `Trace sidecar has rejected events for ${cell}.`);
  need(!sidecar.findings.length, `Trace sidecar has findings for ${cell}.`);
}

// Checks that the sealed trace, proxy traffic, costs and score agree on one pinned model, and returns it.
// `prior` is a timed-out attempt that is being retried; `kind` only names the evidence in refusals.
function checkTraffic(record, cell, { kind, prior = false, expectedModel }) {
  const { attempt: saved, provider } = record;
  const { scored } = record.score;
  const lines = name => record.read(name).split('\n').filter(Boolean).map(strictJson);
  const trace = lines('trace.jsonl');
  const modelName = trace[0]?.data?.models?.[0];
  const pinned = typeof modelName === 'string' && modelName.startsWith('anthropic/') ? modelName.slice('anthropic/'.length) : '';
  // Canonical OpenRouter aliases must track evals/live/paid.js.
  const aliases = {
    'anthropic/claude-haiku-5.5': 'anthropic/claude-haiku-5.5-20261007',
    'anthropic/claude-sonnet-5.6': 'anthropic/claude-sonnet-5.6-20261221',
    'anthropic/claude-opus-5.6': 'anthropic/claude-opus-5.6-20261221',
  };
  need(trace[0]?.type === 'run.started' && trace[0].data?.suiteDigest === saved.digest &&
    Array.isArray(trace[0].data.models) && trace[0].data.models.length === 1 &&
    (provider === 'anthropic' ? /^[A-Za-z0-9._-]+$/.test(pinned) : /^anthropic\/[A-Za-z0-9._-]+$/.test(pinned)) &&
    (!expectedModel || pinned === expectedModel) &&
    trace.at(-1)?.type === 'run.finished' && trace.at(-1).data?.exit === (prior ? 1 : 0) &&
    trace.every(e => !(prior && e.type === 'tests.finished' && e.data?.outcome === 'fail') &&
      !(prior && e.type === 'check.verdict' && ['CHANGES', 'ESCALATE'].includes(e.data?.verdict))),
  `Failed check or incomplete trace in ${kind} evidence for ${cell}${expectedModel ? ` (expected model ${expectedModel})` : ''}.`);
  const requests = new Map(), responses = new Map(), arrivals = new Set();
  let nanoUsd = 0, inputTokens = 0, outputTokens = 0, usd = 0;
  for (const e of lines('proxy.jsonl')) {
    if (e.kind === 'model.received') {
      need(e.ingress && !arrivals.has(e.ingress), `Invalid proxy arrival for ${cell}.`);
      arrivals.add(e.ingress);
    } else if (e.kind === 'model.request') {
      need(e.provider === 'anthropic' && e.model === pinned && e.requestId && arrivals.delete(e.ingress) && !requests.has(e.requestId), `Invalid proxy request for ${cell}.`);
      requests.set(e.requestId, e.ingress);
    } else if (e.kind === 'model.response') {
      need(requests.has(e.requestId) && requests.get(e.requestId) === e.ingress && !responses.has(e.requestId) &&
        e.provider === 'anthropic' && e.model === pinned &&
        (e.returnedModel === pinned || (provider === 'openrouter' && aliases[pinned] && e.returnedModel === aliases[pinned])) &&
        e.status === 200 && e.outcome === 'ok' && e.reservation === 'settled' &&
        [e.inputTokens, e.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0) && amount(e.costUsd),
      `Unsettled proxy response for ${cell}.`);
      responses.set(e.requestId, e);
      nanoUsd += Math.ceil(e.costUsd * 1e9 - 1e-6);
      inputTokens += e.inputTokens; outputTokens += e.outputTokens; usd += e.costUsd;
    } else need(false, `Unsafe proxy event for ${cell}.`);
  }
  need(!arrivals.size && requests.size > 0 && requests.size === responses.size && requests.size === saved.cost.calls &&
    inputTokens + outputTokens === saved.cost.tokens && nanoUsd === Math.round(saved.cost.usd * 1e9) &&
    scored.cost?.calls === responses.size && scored.cost.inputTokens === inputTokens &&
    scored.cost.outputTokens === outputTokens && amount(scored.cost.costUsd) && closeAmount(scored.cost.costUsd, usd) &&
    (prior || scored.cost.complete === true), `Proxy costs do not match in ${kind} evidence for ${cell}.`);
  const seenRequests = new Set(), seenResponses = new Set();
  for (const event of trace) {
    if (!['model.request', 'model.response'].includes(event.type)) continue;
    const d = event.data, reply = responses.get(d?.requestId);
    need(reply && d.provider === 'anthropic' && d.model === pinned, `Trace model differs in ${kind} evidence for ${cell}.`);
    if (event.type === 'model.request') {
      need(!seenRequests.has(d.requestId), `Duplicate trace request in ${kind} evidence for ${cell}.`);
      seenRequests.add(d.requestId);
    } else {
      need(seenRequests.has(d.requestId) && !seenResponses.has(d.requestId) &&
        d.inputTokens === reply.inputTokens && d.outputTokens === reply.outputTokens && d.costUsd === reply.costUsd,
      `Trace billing differs in ${kind} evidence for ${cell}.`);
      seenResponses.add(d.requestId);
    }
  }
  need(seenRequests.size === requests.size && seenResponses.size === responses.size, `Missing trace model traffic in ${kind} evidence for ${cell}.`);
  return pinned;
}

function checkTimeout(previous, next, cell, oldRecord, freshRecord) {
  const old = oldRecord.attempt, fresh = freshRecord.attempt;
  need(old.retry === null && identityFields.every(k => old.identity[k] === fresh.identity[k]) &&
    old.digest === fresh.digest, `Retry identity or history changed for ${cell}.`);
  const score = oldRecord.score, gaps = oldRecord.gaps;
  need(JSON.stringify(gaps) === '["review_timeout"]' && score.verdict === 'NOT_RUN' && score.stop === 'review_timeout' &&
    score.scored?.verdict === 'NOT_RUN' && score.scored.invalid === false &&
    Array.isArray(score.scored.hard) && !score.scored.hard.length &&
    Array.isArray(score.scored.missing) && score.scored.missing.some(x => x?.code === 'driver_error') &&
    score.scored.missing.every(x => x && (x.code === 'driver_error' || /^missing_required:[A-Za-z0-9._-]+$/.test(x.code))) &&
    Array.isArray(score.scored.reliability) && score.scored.reliability.every(x => x && x.code === 'final:state') &&
    Array.isArray(score.observed?.fail) && !score.observed.fail.length &&
    Array.isArray(score.observed.missing) && score.observed.missing.every(x => ['not-finished', 'not-waiting'].includes(x)),
  `Retry score or observer gaps are unsafe for ${cell}.`);
  const pinned = checkTraffic(oldRecord, cell, { kind: 'retry', prior: true });
  checkTraffic(freshRecord, cell, { kind: 'retry', expectedModel: pinned });
  return old.cost;
}

function suiteRuns(file, mode, version, commit, tree, state, log = () => {}, sample = false) {
  let report;
  try { report = fs.readFileSync(file); } catch { throw new Error(`Cannot read the ${mode} report. Keep the suite report and try again.`); }
  const text = report.toString('utf8').replace(/\r\n/g, '\n');
  need(!/^Rehearsal /m.test(text), `The ${mode} report is a rehearsal. Run the release evals, not a rehearsal.`);
  const problems = section(text, 'Suite problems');
  if (problems.join('\n') !== '- none') {
    const problem = problems.join('; ') || 'no problem list';
    const action = /\bUNAUDITED\b/.test(problem) ? 'Have the second reviewer finish the audit and regenerate the report.' :
      /\bwrong_approval\b/.test(problem) ? 'Fix the wrong approval before evaluating again.' : 'Resolve every suite problem and regenerate the report.';
    throw new Error(`The ${mode} report lists ${problem}. ${action}`);
  }
  const kits = text.split('\n').filter(line => line.startsWith('Toolkit under test:'));
  need(kits.length === 1 && kits[0].startsWith(`Toolkit under test: ${version}, commit ${commit}, clean checkout,`),
    `The ${mode} report is for another commit or version, or for uncommitted files. Run the evals on the intended clean commit.`);
  need(kits[0].endsWith(`, tree ${tree}.`), `The ${mode} report has a missing or different Git tree. Run the evals on this content and regenerate the report.`);
  const packageDigest = /, package digest ([a-f0-9]{64}),/.exec(kits[0])?.[1];
  need(packageDigest, `Missing ${mode} toolkit package digest.`);
  need(/^Evidence digest [0-9a-f]{64}\.$/m.test(text), `Missing suite digest. Regenerate the ${mode} report.`);
  const runLines = section(text, 'Runs');
  need(runLines.pop()?.startsWith('Approval rule: '), 'Missing approval rule. Regenerate the suite report.');
  const runs = table(runLines, 'Runs', 'Verdict|Case|Tier|Repeat|Mode|First divergence|Page');
  const cells = table(section(text, 'Cells'), 'Cells', 'Case|Tier|Repeat|Mode|Toolkit|Harness|Inputs|Matcher|Commit|Run|Replaces|Fix|Reviewed by|Evidence SHA-256');
  const cellId = ([name, tier, repeat]) => `${name} ${tier} #${repeat}`;
  const pending = new Map();
  for (const [verdict, name, tier, repeat, kind, , page] of runs) {
    const cell = cellId([name, tier, repeat]);
    need(verdict === 'PASS' && kind === mode, `${mode} case ${cell} is not a ${mode} PASS (${verdict}, ${kind}). Resolve the run before signing.`);
    need(word.test(name) && word.test(tier) && /^[1-9][0-9]*$/.test(repeat) && !pending.has(cell), `Invalid or duplicate run for ${cell}. Regenerate the suite report.`);
    pending.set(cell, page);
  }
  const seen = new Map();
  const rows = new Map();
  const details = new Map();
  const earlierPaidAttempts = [];
  const paidRecord = (run, row, files) => {
    const read = name => {
      const bytes = files.get(`private/${name}`);
      need(bytes, `Missing sealed ${name} for ${run}.`);
      return bytes.toString('utf8');
    };
    const saved = attempt(read('attempt.json'), run), score = strictJson(read('score.json'));
    const provider = ['anthropic', 'openrouter'].find(p =>
      sha256(JSON.stringify([...identityFields.map(k => saved.identity[k]), p, row[1]])) === saved.digest);
    need(provider, `Invalid attempt digest for ${run}.`);
    const gaps = strictJson(read('observer-gaps.json')), sidecar = strictJson(read('trace.sidecar.json'));
    need(Array.isArray(gaps), `Invalid observer gaps for ${run}.`);
    need(sidecar.schema === 1 && sidecar.run === run && sidecar.cell?.id === run &&
      sidecar.cell.case === row[0] && sidecar.cell.tier === row[1] && sidecar.cell.repeat === Number(row[2]) &&
      Array.isArray(sidecar.rejected) && Array.isArray(sidecar.findings), `Invalid trace sidecar for ${run}.`);
    const record = { attempt: saved, score, gaps, sidecar, read, provider };
    seen.get(run).record = record;
    return record;
  };
  const recordRun = (run, digest) => {
    need(runId.test(run) && !seen.has(run) && hex(digest, 64), `Missing or invalid evidence for run ${run}. Regenerate the suite report.`);
    const files = checkEvidence(state, run, digest);
    seen.set(run, { files });
    return files;
  };
  for (const row of cells) {
    const [, , , kind, toolkit, harness, inputs, matcher, revision, run, replaces, , , digest] = row;
    const cell = cellId(row);
    need(pending.get(cell) === `[page](${run}.md)` && kind === mode && revision === commit &&
      [toolkit, harness, inputs, matcher].every(value => hex(value, 64)), `Cell details do not match the ${mode} run for ${cell}. Regenerate the report for the evaluated commit.`);
    pending.delete(cell);
    const files = recordRun(run, digest);
    checkIdentity(run, cell, mode, version, commit, packageDigest, files);
    if (mode === 'scripted') {
      const score = files.get('private/score.json');
      let verdict;
      try { verdict = score && strictJson(score.toString('utf8'))?.verdict; } catch {}
      need(verdict === 'PASS',
        `Sealed score verdict is not PASS for ${cell} (${run}).`);
    }
    need(mode !== 'paid' || files.has('private/attempt.json'),
      `Missing sealed attempt.json for ${cell} (${run}).`);
    if (files.has('private/attempt.json')) {
      const record = mode === 'paid' ? paidRecord(run, row, files) : null;
      const saved = record ? record.attempt : strictJson(files.get('private/attempt.json').toString('utf8'));
      need(saved && saved.replaces === (replaces === '-' ? null : replaces) &&
        (saved.retry === null || (record && saved.retry === 'review_timeout' && replaces !== '-')),
      `Sealed attempt history conflicts for ${cell}.`);
      if (record) {
        cleanPass(record, cell);
        need(identityFields.every((k, i) => saved.identity[k] === row[i + 4]),
          `Sealed attempt identity conflicts for ${cell}.`);
        if (sample) {
          need(!sampleCells.some(required => {
            const [name, tier] = required.split(' ');
            return row[0] === name && row[1] === tier && cell !== required;
          }), `Unexpected repeat of sample sonnet cell ${cell}.`);
          const model = checkTraffic(record, cell, { kind: 'sample',
            expectedModel: sampleCells.includes(cell) ? sampleModel : undefined });
          details.set(cell, { run, evidenceSha256: digest, model });
        }
      }
    }
    rows.set(cell, row);
    if (!details.has(cell)) details.set(cell, { run, evidenceSha256: digest });
  }
  need(!pending.size && cells.length > 0, `Missing ${mode} cell results. Complete the missing runs and regenerate the report.`);
  const replaced = section(text, 'Replaced attempts');
  const history = new Map();
  const timeout = [];
  if (replaced.join('\n') !== '- none') for (const line of replaced) {
    const match = /^- (.+): (PASS|NOT_RUN), run ([a-z0-9-]+), inputs ([a-f0-9]{64}), matcher ([a-f0-9]{64}), evidence ([a-f0-9]{64})$/.exec(line);
    need(match && rows.has(match[1]) && rows.get(match[1])[10] !== '-',
      `Failed or missing replaced-attempt evidence. Resolve the suite history and regenerate the ${mode} report.`);
    const files = recordRun(match[3], match[6]);
    checkIdentity(match[3], match[1], mode, version, commit, packageDigest, files);
    if (mode === 'paid') {
      const record = paidRecord(match[3], rows.get(match[1]), files);
      need(record.score.verdict === match[2], 'Replaced attempt verdict does not match sealed score.');
      need(record.attempt.identity.inputs === match[4] && record.attempt.identity.matcher === match[5],
        `Replaced attempt identity conflicts for ${match[1]}.`);
      need([null, 'review_timeout'].includes(record.attempt.retry) &&
        (record.attempt.retry === null || record.attempt.replaces !== null), `Sealed attempt history conflicts for ${match[1]}.`);
      history.set(match[3], { cell: match[1], record });
    } else {
      need(match[2] === 'PASS', 'Only paid review timeout retries are approved.');
      need(files.has('private/score.json') && strictJson(files.get('private/score.json').toString('utf8')).verdict === 'PASS',
        'Replaced attempt verdict does not match sealed score.');
      history.set(match[3], match[1]);
    }
  }
  if (mode === 'paid') {
    const walked = new Set();
    for (const [cell, row] of rows) {
      let next = row[9], fresh = seen.get(next).record, timeouts = 0;
      const identities = new Map([[`${fresh.attempt.identity.inputs}:${fresh.attempt.identity.matcher}`, next]]);
      while (fresh.attempt.replaces !== null) {
        const previous = fresh.attempt.replaces, entry = history.get(previous);
        need(entry?.cell === cell && !walked.has(previous), `Missing or cyclic replaced attempt for ${cell}.`);
        walked.add(previous);
        const old = entry.record;
        const key = `${old.attempt.identity.inputs}:${old.attempt.identity.matcher}`;
        const duplicate = identities.get(key);
        need(!duplicate || (duplicate === next && old.score.verdict === 'NOT_RUN' &&
          fresh.attempt.retry === 'review_timeout'), `Unchanged cell already ran for ${cell}.`);
        identities.set(key, previous);
        if (old.score.verdict === 'NOT_RUN') {
          need(++timeouts === 1 && fresh.attempt.retry === 'review_timeout', `Invalid review timeout history for ${cell}.`);
          need(old.sidecar.rejected.length === 0, `Trace sidecar has rejected events for ${cell}.`);
          need(old.sidecar.findings.every(finding => finding === 'driver_error'), `Trace sidecar has unsafe findings for ${cell}.`);
          if (next !== row[9]) cleanPass(fresh, cell);
          timeout.push({ cell, previous, next, old, fresh });
        } else {
          need(!sample || !sampleCells.includes(cell), `Replaced sample attempt for ${cell} is not a review timeout.`);
          need(old.score.verdict === 'PASS' && fresh.attempt.retry === null, `Invalid replaced attempt history for ${cell}.`);
        }
        next = previous;
        fresh = old;
      }
      need(fresh.attempt.retry === null, `Missing review timeout history for ${cell}.`);
    }
    for (const run of history.keys()) need(walked.has(run), `Unexpected replaced attempt ${run} outside the report chain.`);
    let excluded = 0, cost = 0, unknown = false;
    // Count an other-content attempt, taking its cost from whichever record has one.
    const exclude = (attempt, measurements) => {
      excluded++;
      let usd;
      try { usd = strictJson(attempt?.toString('utf8'))?.cost?.usd; } catch {}
      if (!amount(usd)) {
        try { usd = strictJson(measurements?.toString('utf8'))?.usd; } catch {}
      }
      if (amount(usd)) cost += usd; else unknown = true;
    };
    const runsDir = path.join(state, 'runs');
    need(fs.lstatSync(runsDir, { throwIfNoEntry: false })?.isDirectory(), 'Unsafe evidence runs directory.');
    const ledger = new Map();
    const contentDir = path.join(state, 'content');
    const content = fs.lstatSync(contentDir, { throwIfNoEntry: false });
    if (content) {
      need(content.isDirectory(), 'Unsafe evidence content directory.');
      for (const name of fs.readdirSync(contentDir).filter(name => /^[a-f0-9]{64}\.jsonl$/.test(name)).sort()) {
        const text = evidenceFile(state, `content/${name}`).toString('utf8');
        for (const line of text.split('\n').filter(Boolean)) {
          let entry;
          try { entry = strictJson(line); } catch {
            throw new Error(`Malformed evidence ledger ${name}. Preserve the ledger and restore the original evidence from backup.`);
          }
          if (entry?.t !== 'open' || entry.mode !== 'paid' || entry.real !== true) continue;
          need(runId.test(entry.run), 'Invalid paid run in evidence ledger.');
          if (!ledger.has(entry.run)) ledger.set(entry.run, []);
          ledger.get(entry.run).push(entry);
        }
      }
    }
    const earlierSections = text.split(/^## /m).slice(1).filter(part => part.split('\n')[0] === 'Earlier paid attempts');
    need(!sample || earlierSections.length <= 1, 'Duplicate earlier paid attempts section.');
    const earlierRows = sample && earlierSections.length ? table(section(text, 'Earlier paid attempts'), 'Earlier paid attempts', 'Run|Commit|Case|Outcome|USD|Tokens|Calls') : [];
    const earlier = new Map();
    for (const row of earlierRows) {
      const [run, revision, name, outcome, ...costs] = row;
      need(runId.test(run) && !earlier.has(run) && hex(revision, 40) && revision !== commit && word.test(name) &&
        ['PASS', 'FAIL', 'NOT_RUN'].includes(outcome) && costs.every(reportAmount) &&
        Number.isSafeInteger(Number(costs[1])) && Number.isSafeInteger(Number(costs[2])), `Invalid earlier paid attempt ${run}.`);
      earlier.set(run, { run, commit: revision, case: name, outcome,
        cost: Object.fromEntries(amounts.map((k, i) => [k, Number(costs[i])])) });
    }
    const inventory = new Set([...fs.readdirSync(runsDir), ...ledger.keys()]);
    for (const run of [...inventory].sort()) {
      need(runId.test(run), `Invalid evidence run ${run}.`);
      const manifest = evidenceFile(state, `runs/${run}/evidence.json`, true);
      if (!manifest) {
        const read = name => evidenceFile(state, `runs/${run}/private/${name}`, true);
        const identityBytes = read('identity.json');
        let identity;
        try { identity = identityBytes && strictJson(identityBytes.toString('utf8')); } catch {}
        const opens = ledger.get(run) || [];
        if (!opens.length && (['scripted', 'stand-in', 'rehearsal'].includes(identity?.mode) ||
          (!identityBytes && /^(?:scripted|stand-in|rehearsal)-/.test(run)))) continue;
        const evidence = identityBytes || ['score.json', 'trace.jsonl', 'proxy.jsonl', 'measurements.json', 'attempt.json']
          .some(name => read(name));
        if (!evidence && !opens.length) continue;
        const kits = [identity?.toolkit, ...opens.map(entry => entry.toolkit)].filter(Boolean);
        const other = kit => hex(kit.commit, 40) && hex(kit.digest, 64) &&
          (kit.commit !== commit || kit.digest !== packageDigest);
        if (kits.length && kits.every(other)) {
          need(!sample, `Unaccounted paid attempt ${run} in sample state.`);
          exclude(read('attempt.json'), read('measurements.json'));
          continue;
        }
        throw new Error(`Unsealed paid attempt ${run}. Preserve the ledger and restore the original evidence from backup if available; otherwise this cannot be signed. There is no built-in recovery.`);
      }
      const files = seen.get(run)?.files || checkEvidence(state, run, sha256(manifest));
      const bytes = files.get('private/identity.json');
      need(bytes || !run.startsWith('paid-'), `Missing sealed identity for ${run}.`);
      if (sample && ledger.has(run)) need(bytes, `Missing sealed identity for paid attempt ${run}.`);
      if (!bytes) continue;
      const identity = strictJson(bytes.toString('utf8'));
      if (sample && ledger.has(run)) need(identity.mode === 'paid', `Conflicting ledger for paid attempt ${run}.`);
      if (identity.mode !== 'paid') continue;
      need(identity.schema === 1 && identity.run === run && identity.toolkit &&
        typeof identity.case === 'string' && word.test(identity.case) &&
        typeof identity.tier === 'string' && word.test(identity.tier) &&
        Number.isSafeInteger(identity.repeat) && identity.repeat > 0 &&
        hex(identity.toolkit.commit, 40) && hex(identity.toolkit.digest, 64), `Invalid sealed identity for ${run}.`);
      if (sample) need((ledger.get(run) || []).every(entry =>
        entry.toolkit?.commit === identity.toolkit.commit && entry.toolkit?.digest === identity.toolkit.digest),
      `Conflicting ledger for earlier paid attempt ${run}.`);
      if (identity.toolkit.commit === commit && identity.toolkit.digest === packageDigest) {
        need(seen.has(run), `Unaccounted paid attempt ${run} (sealed identity).`);
      } else {
        if (sample) {
          const listed = earlier.get(run);
          need(identity.toolkit.commit !== commit && listed, `Unaccounted paid attempt ${run} in sample state.`);
          const attemptBytes = files.get('private/attempt.json'), scoreBytes = files.get('private/score.json');
          need(attemptBytes && scoreBytes, `Missing sealed earlier paid attempt ${run}.`);
          const saved = strictJson(attemptBytes.toString('utf8')), score = strictJson(scoreBytes.toString('utf8'));
          const opens = ledger.get(run) || [];
          need(opens.length && opens.every(entry =>
            entry.toolkit?.version === identity.toolkit.version &&
            entry.toolkit.commit === identity.toolkit.commit && entry.toolkit.digest === identity.toolkit.digest &&
            entry.case === identity.case && entry.tier === identity.tier && entry.repeat === identity.repeat &&
            identityFields.every(k => hex(saved.identity?.[k], 64) && entry.identity?.[k] === saved.identity[k]) &&
            hex(saved.digest, 64) && entry.digest === saved.digest),
          `Missing or inconsistent ledger for earlier paid attempt ${run}.`);
          need(listed.commit === identity.toolkit.commit && listed.case === identity.case &&
            listed.outcome === score.verdict &&
            saved.cost &&
            amounts.every(k => amount(saved.cost[k]) && saved.cost[k] === listed.cost[k]) &&
            Number.isSafeInteger(saved.cost.tokens) && Number.isSafeInteger(saved.cost.calls),
          `Mismatched earlier paid attempt ${run}.`);
          earlierPaidAttempts.push(listed);
          earlier.delete(run);
          continue;
        }
        exclude(files.get('private/attempt.json'), files.get('private/measurements.json'));
      }
    }
    need(!earlier.size, 'Spurious earlier paid attempt in report.');
    if (excluded) log(`Excluded paid attempts: ${excluded}; cost USD ${cost}${unknown ? ' plus unknown' : ''}`);
  } else {
    for (const [cell, row] of rows) need(row[10] === '-' || history.get(row[10]) === cell,
      `Missing replaced attempt for ${cell}. Restore the evidence and regenerate the ${mode} report.`);
  }
  const retrySections = text.split(/^## /m).slice(1).filter(part => part.split('\n')[0] === 'Review timeout retries');
  need(retrySections.length === (timeout.length ? 1 : 0), 'Unexpected or missing review timeout retry table.');
  const runCosts = text.split(/^## /m).slice(1).filter(part => part.split('\n')[0] === 'Retry run costs');
  need(runCosts.length === (timeout.length ? 1 : 0), 'Missing or unexpected retry run costs table.');
  if (timeout.length) {
    const retryRows = table(section(text, 'Review timeout retries'), 'Review timeout retries', 'Previous|Rerun|USD|Tokens|Calls|Question|Wait ms');
    const costs = table(section(text, 'Retry run costs'), 'Retry run costs', 'Rerun|USD|Tokens|Calls');
    need(retryRows.length === timeout.length && costs.length === timeout.length, 'Missing or duplicate retry cost rows.');
    for (const { cell, previous, next, old, fresh } of timeout) {
      const cost = checkTimeout(previous, next, cell, old, fresh);
      const found = retryRows.filter(r => r[0] === previous && r[1] === next);
      need(found.length === 1 && /^[0-9]+$/.test(found[0][6]) && amounts.every((k, i) =>
        reportAmount(found[0][i + 2]) && closeAmount(Number(found[0][i + 2]), cost[k])),
      'Retry cost table does not match sealed evidence.');
      const freshCost = fresh.attempt.cost, foundCost = costs.filter(r => r[0] === next);
      need(foundCost.length === 1 && amounts.every((k, i) =>
        reportAmount(foundCost[0][i + 1]) && closeAmount(Number(foundCost[0][i + 1]), freshCost[k])),
      'Retry run costs do not match sealed evidence.');
    }
  }
  if (mode === 'paid') {
    const totals = { usd: 0, tokens: 0, calls: 0 };
    const caps = [];
    for (const { record: { attempt: a } } of seen.values()) {
      caps.push(a.suiteCaps);
      for (const k of Object.keys(totals)) totals[k] += a.cost[k];
    }
    const budget = table(section(text, 'Coverage').filter(line => line.startsWith('|')), 'Budget', 'Budget|Cap|Actual');
    for (const k of Object.keys(totals)) {
      const found = budget.filter(row => row[0] === k);
      need(found.length === 1 && found[0].slice(1).every(reportAmount) &&
        closeAmount(Number(found[0][2]), totals[k]) && caps.some(c => closeAmount(Number(found[0][1]), c[k])) &&
        caps.every(c => totals[k] <= c[k] || closeAmount(totals[k], c[k])),
      `Budget ${k} does not cover sealed attempts.`);
    }
  }
  const audits = table(section(text, 'Approval audit'), 'Approval audit', 'Run|Granted|Right|Audit SHA-256');
  for (const [run, granted, right, digest] of audits) {
    need(seen.has(run), `Unexpected or duplicate approval audit for ${run}. Regenerate the suite report.`);
    checkAudit(state, run, granted, right, digest, strictJson(seen.get(run).files.get('private/identity.json').toString('utf8')));
    seen.delete(run);
  }
  need(!seen.size, 'Missing approval audit rows. Have the second reviewer finish the audit and regenerate the suite report.');
  const head = /^PASS: 0 FAIL, 0 NOT_RUN, ([1-9]\d*) PASS, 0 suite problems;/.exec(text);
  need(head && Number(head[1]) === runs.length, `The ${mode} suite report is not a clean PASS. Resolve the results and regenerate the report.`);
  return { sha256: sha256(report), audit: sha256(JSON.stringify(audits)), cells: cells.map(cellId).sort(), details,
    reviewTimeoutRetries: timeout.map(({ cell, previous, next }) => ({ cell, previous, rerun: next })),
    earlierPaidAttempts };
}

function checkComparison(result, version, commit, paid, state) {
  keys(result, ['schema', 'kind', 'version', 'commit', 'verdict', 'baseline', 'cells', 'qualified', 'codeSha256', 'reviewSha256', 'assumptions'], 'Comparison report');
  need(result.schema === 1 && result.kind === 'v6-v7-comparison' && result.version === version &&
    result.commit === commit && result.verdict === 'PASS' && Array.isArray(result.cells),
  'Comparison report must be PASS for this version and commit.');
  need(result.qualified === true && hex(result.codeSha256, 64) && hex(result.reviewSha256, 64),
    'Comparison report must be qualified and include code and review SHA-256 digests.');
  keys(result.baseline, ['version', 'commit', 'digest'], 'Comparison baseline');
  need(result.baseline.version === '6.0.0' && result.baseline.commit === baselineCommit && hex(result.baseline.digest, 64),
    'Comparison baseline identity is invalid.');
  const runs = new Set(), cells = [];
  for (const item of result.cells) {
    keys(item, ['cell', 'v6', 'v7'], 'Comparison cell');
    for (const side of ['v6', 'v7']) {
      keys(item[side], ['run', 'evidenceSha256'], `Comparison ${side}`);
      need(runId.test(item[side].run) && hex(item[side].evidenceSha256, 64) && !runs.has(item[side].run),
        'Comparison has invalid or reused runs.');
      runs.add(item[side].run);
    }
    const actual = paid.details.get(item.cell);
    need(actual && actual.run === item.v7.run && actual.evidenceSha256 === item.v7.evidenceSha256,
      `Comparison v7 evidence does not match the paid suite: ${item.cell}`);
    const files = checkEvidence(state, item.v6.run, item.v6.evidenceSha256);
    checkIdentity(item.v6.run, item.cell, 'paid', '6.0.0', baselineCommit, result.baseline.digest, files);
    const prefix = `runs/${item.v6.run}/`;
    const manifest = strictJson(evidenceFile(state, `${prefix}evidence.json`).toString('utf8'));
    need(manifest.files.some(entry => entry.path === 'private/toolkit.json'), 'Comparison baseline evidence lacks toolkit identity.');
    const toolkit = strictJson(evidenceFile(state, `${prefix}private/toolkit.json`).toString('utf8'));
    need(toolkit.version === '6.0.0' && toolkit.commit === baselineCommit && toolkit.digest === result.baseline.digest,
      'Comparison baseline evidence has the wrong identity.');
    cells.push(item.cell);
  }
  keys(result.assumptions, ['count', 'pairs'], 'Comparison assumptions');
  const assumed = new Set();
  const { count, pairs } = result.assumptions;
  need(Array.isArray(pairs) && count === pairs.length, 'Comparison assumptions count must match its pairs.');
  for (const item of pairs) {
    keys(item, ['cell', 'reason'], 'Comparison assumption');
    need(cells.includes(item.cell) && !assumed.has(item.cell), 'Comparison assumption names an unknown or duplicate cell.');
    need(typeof item.reason === 'string' && /^v6 observation incomplete: .+$/.test(item.reason),
      'Comparison assumption must give a v6 observation reason.');
    assumed.add(item.cell);
  }
  return cells;
}

function checkQualification(root, git, commit, state, report) {
  const file = 'evals/live/baseline/qualify.js';
  need(/^100(?:644|755) blob [0-9a-f]+\t/.test(git('ls-tree', commit, '--', file)),
    `Missing committed comparison qualifier: ${file}.`);
  let result;
  try {
    // Start with an empty module cache so all comparison code comes from this checkout.
    result = JSON.parse(execFileSync(process.execPath, ['-e', `
      const { qualification } = require(process.argv[1]);
      const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      const result = qualification(input);
      if (result.qualified === true) {
        const base = require('node:path').dirname(process.argv[1]);
        const { extract } = require(base + '/extract.js');
        const { pair } = require(base + '/score.js');
        const { summarize } = require(base + '/verdict.js');
        const observed = ref => extract({ state: input.state, ...ref });
        const checked = input.pairs.map(({cell, v6, v7}) => pair(cell, observed(v6), observed(v7)));
        const summary = summarize(checked, input.pairs.map(p => p.cell), { qualified: true });
        result.comparison = { paid: summary.paid, verdict: summary.verdict, assumptions: summary.assumptions };
      }
      process.stdout.write(JSON.stringify(result));
    `, path.join(root, file)], {
      cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      input: JSON.stringify({ root, state, pairs: report.cells, suiteVerified: true }),
    }));
  } catch {
    throw new Error('Comparison qualification could not run. Check the committed qualifier and its dependencies.');
  }
  const reasons = Array.isArray(result?.reasons) ? result.reasons.filter(reason => typeof reason === 'string').slice(0, 3)
    .map(reason => reason.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, 180)).filter(Boolean) : [];
  need(result?.qualified === true, `Comparison is not qualified${reasons.length ? `: ${reasons.join('; ')}` : '.'}`);
  need(result.codeSha256 === report.codeSha256 && result.reviewSha256 === report.reviewSha256,
    'Comparison qualification digests differ from the report.');
  need(result.comparison?.paid === true && result.comparison.verdict === 'PASS',
    'Recomputed paid comparison does not pass.');
  const entries = items => JSON.stringify(items.map(({cell, reason}) => JSON.stringify([cell, reason])).sort());
  need(Array.isArray(result.comparison.assumptions) &&
    entries(result.comparison.assumptions) === entries(report.assumptions.pairs),
    'Comparison assumptions differ from the recomputed pair results.');
}

function evalEnvironment(cwd, env = process.env) {
  const executable = process.platform === 'win32' ? 'go.exe' : 'go';
  const valid = root => {
    try { fs.accessSync(path.join(root, 'bin', executable), fs.constants.X_OK); return fs.statSync(path.join(root, 'bin', executable)).isFile(); }
    catch { return false; }
  };
  let go = env.NITM_GO;
  if (!go) {
    for (const dir of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
      try {
        const file = fs.realpathSync(path.join(dir, executable));
        const root = path.dirname(path.dirname(file));
        if (valid(root)) { go = root; break; }
      } catch { /* not a toolchain */ }
    }
  }
  need(go && valid(go), 'Go toolchain not found; set NITM_GO to the Go toolchain directory.');
  const source = path.resolve(cwd);
  return { ...env, NITM_GO: go, NITM_SOURCE_ROOT: source, NITM_TOOLKIT: source, NITM_SIGNER_ROOT: source };
}

function withEvalTmp(run) {
  const root = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const dir = fs.mkdtempSync(path.join(root, 'nitm-'));
  try {
    need(Buffer.byteLength(dir) <= 24, 'Private eval temporary path is too long for sandbox sockets.');
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Run by the maintainer after the evals, never by CI: turns the runner's two suite reports into the proof.
function sign({ cwd = process.cwd(), report, scripted, comparison, commit, key, evidence, v7PaidSample = false, log = () => {} }) {
  const git = gitIn(cwd);
  need(hex(commit, 40), '--commit must be the 40-character commit that was evaluated');
  const version = versionAt(git, commit);
  if (v7PaidSample) {
    need(version === '7.0.0', 'Paid sample requires exactly 7.0.0.');
    need(!comparison, 'Do not supply --comparison for the paid sample.');
  }
  const tree = contentTree(cwd, commit, version);
  const roots = Array.isArray(evidence) ? evidence : evidence ? [evidence] : [];
  need(roots.length === 1 || roots.length === 2, 'Supply --evidence STATE once for both suites, or twice in paid, scripted order.');
  const [paidState, scriptedState = paidState] = roots.map(root => {
    const resolved = path.resolve(root);
    need(fs.lstatSync(resolved, { throwIfNoEntry: false })?.isDirectory(), 'Evidence state is not a directory. Supply the original --evidence location.');
    return fs.realpathSync(resolved);
  });
  const paid = suiteRuns(report, 'paid', version, commit, tree, paidState, log, v7PaidSample);
  const free = suiteRuns(scripted, 'scripted', version, commit, tree, scriptedState);
  let comparisonBytes, comparisonReport, comparisonCells = [];
  if (!v7PaidSample) {
    need(comparison, 'Supply --comparison with the v6/v7 comparison JSON.');
    try { comparisonBytes = fs.readFileSync(comparison); comparisonReport = strictJson(comparisonBytes.toString('utf8')); }
    catch (error) { throw new Error(`Cannot read comparison report: ${error.message}`); }
    comparisonCells = checkComparison(comparisonReport, version, commit, paid, paidState);
  }
  requireCells(git, commit, { cells: paid.cells, scripted: free.cells, comparison: comparisonCells,
    ...(v7PaidSample ? { basis: sampleBasis } : {}) });

  // A failure on this content stays a failure: a later suite cannot replace it.
  const dirs = new Set([report, scripted].map(file => path.dirname(path.resolve(file))));
  for (const dir of dirs) for (const file of fs.readdirSync(dir).filter(name => name.endsWith('.md'))) {
    const other = fs.readFileSync(path.join(dir, file), 'utf8');
    if (!other.startsWith('FAIL') || other.includes('development run')) continue;
    for (const [, failed] of other.matchAll(/commit ([0-9a-f]{40}),/g)) {
      let same = failed === commit;
      try {
        same ||= contentTree(cwd, failed, version) === tree;
      } catch {}
      need(!same, `${file} records a FAIL for this content. Fix it and evaluate the new content.`);
    }
  }

  // The eval tooling's own tests run here and nowhere in CI, on the content being signed.
  need(git('rev-parse', 'HEAD').trim() === commit && git('status', '--porcelain', '--untracked-files=no').trim() === '' &&
    git('status', '--porcelain', '--untracked-files=all', '--', 'evals').trim() === '',
    'Check out the evaluated commit, with no uncommitted changes, before signing');
  if (!v7PaidSample) checkQualification(path.resolve(cwd), git, commit, paidState, comparisonReport);
  const env = evalEnvironment(cwd);
  withEvalTmp(tmp => {
    const testEnv = { ...env, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
    let testOutput;
    try {
      testOutput = execFileSync('npm', ['run', 'test:evals'], { cwd, env: testEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
    } catch (error) {
      const clean = line => line.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 220);
      const failures = String(error.stdout || '').split(/\r?\n/)
        .filter(line => /^- `[^`]+`: /.test(line)).slice(0, 10).map(clean);
      const fallback = String(error.stderr || '').split(/\r?\n/).map(clean).find(Boolean);
      throw new Error(`npm run test:evals did not pass${failures.length ? `:\n${failures.join('\n')}` : fallback ? `: ${fallback}` : ''}`);
    }
    checkEvalTests(testOutput);
    for (const scope of ['local', 'toolkit']) {
      try {
        execFileSync(process.execPath, ['evals/check-coverage.js', scope], {
          cwd, env: testEnv, stdio: ['ignore', process.stderr, process.stderr],
        });
      } catch { throw new Error(`Eval coverage check (${scope}) did not pass`); }
    }
  });

  const proof = { schema: 1, version, verdict: 'PASS', commit, tree,
    reportSha256: paid.sha256, cells: paid.cells, scriptedSha256: free.sha256, scripted: free.cells, audit: { paid: paid.audit, scripted: free.audit },
    comparisonSha256: v7PaidSample ? null : sha256(comparisonBytes), comparison: comparisonCells,
    ...(v7PaidSample ? { basis: sampleBasis, acceptance: sampleAcceptance,
      paidSampleRuns: paid.cells.map(cell => ({ cell, run: paid.details.get(cell).run, model: paid.details.get(cell).model })),
      reviewTimeoutRetries: paid.reviewTimeoutRetries, earlierPaidAttempts: paid.earlierPaidAttempts } : {}) };
  proof.signature = crypto.sign(null, signedBytes(proof), fs.readFileSync(key, 'utf8')).toString('base64');
  const file = path.join(cwd, proofPath(version));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(proof, null, 2)}\n`);
  if (!v7PaidSample) log(`Assumed comparison pairs: ${comparisonReport.assumptions.count}`);
  return file;
}

// A direct push has no pull request that was merged into main as exactly this commit.
function needMerged(pulls, sha, repo, name) {
  need(Array.isArray(pulls) && pulls.some(pull => pull.merged_at && pull.merge_commit_sha === sha &&
    pull.base?.ref === 'main' && pull.base.repo?.full_name === repo),
  `${name} is not a merged pull request into main`);
}

function verify({ cwd = process.cwd(), repo, head, run, jobs, tests, published, artifact, pulls, candidatePulls }) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const commit = ref => git('rev-parse', '--verify', `${ref}^{commit}`).trim();

  need(hex(head, 40) && commit('HEAD') === head && commit('refs/remotes/origin/main') === head,
    'Promotion commit is not the current origin/main');
  need(tests.workflow_runs.some(t => t.head_sha === head && t.head_branch === 'main' && t.event === 'push' &&
    t.conclusion === 'success' && t.path === '.github/workflows/test.yml' && t.repository.full_name === repo),
  'Test has not passed for the promotion commit');

  const manifest = JSON.parse(git('show', `${head}:package.json`));
  const { name, version } = manifest;
  need(versionPattern.test(version), 'package.json version is not a release version');
  const recordPath = `release/qualification/${version}.json`;
  need(git('ls-tree', head, '--', recordPath).startsWith('100644 blob '), `No regular record file at ${recordPath}`);
  const record = parseRecord(git('show', `${head}:${recordPath}`));
  need(record.version === version, 'Record version does not match package.json');
  const revision = record.candidateRevision;

  try {
    git('merge-base', '--is-ancestor', revision, head);
  } catch {
    throw new Error('Candidate revision is not an ancestor of the promotion commit');
  }
  need(git('diff', '--name-status', '--no-renames', '-z', revision, head) === `A\0${recordPath}\0`,
    `Only ${recordPath} may be added after the candidate. ${rebuild}`);

  need(run.id === record.candidateRunId, 'Run metadata is for a different run');
  need(run.repository?.full_name === repo && run.head_repository?.full_name === repo, 'Candidate run is from another repository');
  need(run.path === '.github/workflows/publish.yml', 'Candidate run is not publish.yml');
  need(run.head_sha === revision, 'Candidate run built a different commit');
  need(run.head_branch === 'main', 'Candidate run was not on main');
  need(events.includes(run.event), 'Candidate run event is not allowed');
  need(run.status === 'completed', 'Candidate run has not completed');
  const verified = jobs.jobs.filter(job => job.name === 'verify');
  need(verified.length === 1 && verified[0].run_id === run.id && verified[0].conclusion === 'success',
    'Candidate verify job did not succeed');

  need(published?.error !== 'Not found', 'Registry package not found; it needs a separately approved first publication. See release/qualification/README.md.');
  need(published?.name === name && published.versions && published.time, 'Registry data is missing or for another package');
  need(!Object.hasOwn(published.versions, version) && !Object.hasOwn(published.time, version),
    `${version} is already published or was unpublished`);
  if (git('tag', '--list', version).trim()) {
    need(commit(`refs/tags/${version}`) === head, `Tag ${version} points to another commit`);
  }

  let files = [];
  try {
    files = fs.readdirSync(artifact).filter(file => file.endsWith('.tgz'));
  } catch {}
  need(files.length === 1, `Candidate artifact is missing or expired (kept 30 days). ${rebuild}`);
  need(/^[A-Za-z0-9._-]+$/.test(files[0]) && !files[0].startsWith('-'), 'Unsafe tarball name');
  const tarball = path.resolve(artifact, files[0]);
  need(fs.lstatSync(tarball).isFile(), 'Tarball is not a regular file');
  need(crypto.createHash('sha256').update(fs.readFileSync(tarball)).digest('hex') === record.tarballSha256,
    'Tarball digest does not match the record');
  const packed = entry => JSON.parse(execFileSync('tar', ['-xOzf', tarball, entry], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  need(packed('package/bin/nitm-engine/manifest.json').sourceRevision === revision,
    'Packaged engine was built from a different commit');
  const pkg = packed('package/package.json');
  need(pkg.name === name && pkg.version === version, 'Packaged name or version does not match');

  needMerged(candidatePulls, revision, repo, 'The candidate commit');
  needMerged(pulls, head, repo, 'The promotion commit');
  const proof = checkProof({ cwd, rev: revision });

  return { version, candidateRevision: revision, tarball, sha256: record.tarballSha256,
    ...(isSampleShape(proof) ? { basis: proof.basis, acceptance: proof.acceptance,
      paidSampleRuns: proof.paidSampleRuns, reviewTimeoutRetries: proof.reviewTimeoutRetries,
      earlierPaidAttempts: proof.earlierPaidAttempts, qualification: sampleSummary(proof) } : {}) };
}

if (require.main === module) {
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command === 'run-id' && args.length === 1) {
      console.log(parseRecord(fs.readFileSync(args[0], 'utf8')).candidateRunId);
    } else if (command === 'proof' && args.length <= 1) {
      const rev = args[0] || 'HEAD';
      const proof = checkProof({ rev });
      console.log(`Eval proof accepted for ${proof.version}; issuer SHA-256: ${sha256(fileAt(gitIn(process.cwd()), rev, issuerPath, 'No eval issuer key'))}${isSampleShape(proof) ? `\n${sampleSummary(proof)}` : ''}`);
    } else if (command === 'policy' && args.length === 0) {
      const { cells, scripted } = requiredRuns(gitIn(process.cwd()), 'HEAD');
      fs.mkdirSync(path.dirname(policyPath), { recursive: true });
      fs.writeFileSync(policyPath, `${JSON.stringify({ schema: 1, cells, scripted }, null, 2)}\n`);
      console.log(`Wrote ${policyPath} from committed eval inventory.`);
    } else if (command === 'sign') {
      const names = ['report', 'scripted', 'commit', 'key'];
      const options = Object.fromEntries(names.map(n => [n, { type: 'string' }]));
      const { values } = parseArgs({ args, options: { ...options, comparison: { type: 'string' },
        'v7-paid-sample': { type: 'boolean' }, evidence: { type: 'string', multiple: true } } });
      for (const n of names) need(values[n], `Missing --${n}`);
      values.v7PaidSample = values['v7-paid-sample'];
      if (!values.v7PaidSample) need(values.comparison, 'Missing --comparison');
      console.log(sign({ ...values, log: console.log }));
    } else if (command === 'verify') {
      const names = ['repo', 'head', 'run', 'jobs', 'tests', 'published', 'artifact', 'pulls', 'candidate-pulls'];
      const { values } = parseArgs({ args, options: Object.fromEntries(names.map(n => [n, { type: 'string' }])) });
      for (const n of names) need(values[n], `Missing --${n}`);
      for (const n of ['run', 'jobs', 'tests', 'published', 'pulls', 'candidate-pulls']) values[n] = JSON.parse(fs.readFileSync(values[n], 'utf8'));
      values.candidatePulls = values['candidate-pulls'];
      console.log(JSON.stringify(verify(values)));
    } else {
      throw new Error('Usage: v7-promote.js run-id RECORD | policy | proof [REV] | sign --report --scripted --comparison --commit --key --evidence (opt in for 7.0.0 only: --v7-paid-sample instead of --comparison) | verify --repo --head --run --jobs --tests --published --artifact --pulls --candidate-pulls');
    }
  } catch (error) {
    console.error(`Promotion refused: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { verify, checkProof, sign, contentTree, parseRecord, requiredRuns, checkEvalTests, checkIssuer, evalEnvironment, withEvalTmp, suiteRuns, triggers, supported };
