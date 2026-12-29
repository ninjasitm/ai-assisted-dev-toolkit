'use strict';

// Compares captured harness traces; it does not run a model or tokenize text.
const fs = require('node:fs');
const crypto = require('node:crypto');
const fixtures = require('../test/fixtures/v7/routes.json');
const baseline = fixtures.baseline;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const median = values => {
  const a = values.slice().sort((x, y) => x - y), m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const requireValue = (condition, message) => { if (!condition) throw Error(message); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function compare(v6, v7) {
  for (const data of [v6, v7]) {
    requireValue(data && typeof data === 'object' && Array.isArray(data.runs), 'missing runs');
    for (const key of ['harness', 'model', 'tokenizer', 'settings', 'fixtureRevision'])
      requireValue(typeof data[key] === 'string' && data[key].trim(), `missing ${key}`);
    requireValue(data.fixtureRevision === fixtures.revision, 'fixture revision mismatch');
    requireValue(typeof data.revision === 'string' && data.revision.trim(), 'missing revision');
  }
  requireValue(v6.revision === baseline, 'wrong v6 baseline');
  requireValue(v7.revision !== baseline, 'candidate is the v6 baseline');
  for (const key of ['harness', 'model', 'tokenizer', 'settings', 'fixtureRevision'])
    requireValue(v6[key] === v7[key], `mismatched ${key}`);
  const index = data => {
    const map = new Map();
    for (const run of data.runs) {
      const fixture = fixtures.routes.find(r => r.id === run.route);
      requireValue(fixture && typeof run.repeat === 'string' && run.repeat.trim(), 'unknown route or repeat');
      requireValue(run.taskHash === hash(fixture.task), 'task payload mismatch');
      const key = `${run.route}\0${run.repeat}`;
      requireValue(!map.has(key), 'duplicate run');
      requireValue(Array.isArray(run.injections) && run.injections.length > 0, 'missing injected context');
      for (const item of run.injections) {
        requireValue(item && ['workflow', 'delegated-workflow'].includes(item.kind) &&
          Number.isSafeInteger(item.tokens) && item.tokens >= 0 && typeof item.evidence === 'string' && item.evidence.trim(), 'invalid injection');
      }
      requireValue(Number.isFinite(run.elapsedMs) && run.elapsedMs >= 0 && Number.isSafeInteger(run.operatorPrompts) && run.operatorPrompts >= 0, 'invalid measurements');
      for (const field of ['artifacts', 'gates', 'findings', 'effects', 'refusals', 'evidence'])
        requireValue(Array.isArray(run.behavior?.[field]) && run.behavior[field].every(x => typeof x === 'string' && x.trim()), `missing behavior ${field}`);
      requireValue(typeof run.trace === 'string' && run.trace.trim(), 'missing trace reference');
      map.set(key, run);
    }
    return map;
  };
  const a = index(v6), b = index(v7);
  requireValue(a.size === b.size && [...a.keys()].every(k => b.has(k)), 'unmatched runs');
  const routes = [];
  for (const route of fixtures.routes) {
    const pairs = [...a].filter(([, run]) => run.route === route.id).map(([key, run]) => [run, b.get(key)]);
    requireValue(pairs.length >= 2, `need repeated runs for ${route.id}`);
    const tokens = side => pairs.reduce((sum, pair) => sum + pair[side].injections.reduce((s, item) => s + item.tokens, 0), 0);
    const v6Tokens = tokens(0), v7Tokens = tokens(1);
    requireValue(v6Tokens > 0, 'zero baseline tokens');
    const v6MedianMs = median(pairs.map(p => p[0].elapsedMs));
    const v7MedianMs = median(pairs.map(p => p[1].elapsedMs));
    routes.push({ route: route.id, runs: pairs.length, v6Tokens, v7Tokens,
      v6MedianMs, v7MedianMs,
      v6OperatorPrompts: pairs.map(p => p[0].operatorPrompts),
      v7OperatorPrompts: pairs.map(p => p[1].operatorPrompts),
      promptsNotIncreased: pairs.every(p => p[1].operatorPrompts <= p[0].operatorPrompts),
      behaviorEquivalent: pairs.every(p => same(p[0].behavior, p[1].behavior)) });
  }
  const v6Tokens = routes.reduce((s, r) => s + r.v6Tokens, 0);
  const v7Tokens = routes.reduce((s, r) => s + r.v7Tokens, 0);
  return { baseline, candidate: v7.revision, routes, v6Tokens, v7Tokens,
    tokenTargetMet: v7Tokens <= v6Tokens * 0.2,
    behaviorEquivalent: routes.every(r => r.behaviorEquivalent),
    promptsNotIncreased: routes.every(r => r.promptsNotIncreased),
    timingTargetMet: routes.every(r => r.v7MedianMs <= r.v6MedianMs * 1.1),
    limitations: 'Trace completeness, semantic equivalence, unnecessary prompts, approved differences and oversized-history bounds require independent verification.' };
}
if (require.main === module) {
  try {
    if (process.argv.length !== 4) throw Error('Usage: node scripts/v7-benchmark.js v6-trace.json v7-trace.json');
    console.log(JSON.stringify(compare(...process.argv.slice(2).map(f => JSON.parse(fs.readFileSync(f, 'utf8')))), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { compare, hash };
