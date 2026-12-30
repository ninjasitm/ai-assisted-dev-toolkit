'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cli = require('../bin/cli.js');
const engine = require('../bin/engine.js');

test('doctor sends the same facts to setup check, and incompatible engines stay unchecked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-engine-'));
  const saved = { resolveEngine: engine.resolveEngine, runEngine: engine.runEngine };
  const oldLog = console.log;
  const output = [];
  console.log = (...args) => output.push(args.join(' '));
  const exitCode = process.exitCode;
  try {
    const verified = { status: 'verified', target: 'linux-amd64' };
    engine.resolveEngine = () => verified;
    let received;
    engine.runEngine = (_engine, args, options) => {
      if (args[0] === 'roadmap') return { status: 0, stdout: '{}' };
      assert.ok(args.includes('--transient'), 'explicit --env must not replace the saved result');
      received = JSON.parse(options.input);
      return { status: 0, stdout: JSON.stringify({ schemaVersion: 1, setup: {
        status: 'gaps', gaps: [
          { id: 'files.placeholders', level: 'blocker', title: 'Some placeholders aren’t filled in', detail: '{{DEV_PORT}} in AGENTS.md', prompt: 'Find each unfilled placeholder’s value.' },
          { id: 'docs.example', level: 'suggestion', title: 'Example gap', detail: 'Needs review', prompt: 'Review it' },
        ], unchecked: [],
      } }) };
    };
    const result = cli.cmdDoctor(root, { env: 'codex' });
    assert.deepEqual(received, require('../bin/doctor-facts.js').setupFacts(root, { env: 'codex' }));
    assert.equal(result.engine.setup.setup.status, 'gaps');
    assert.match(output.join('\n'), /Setup checks: gaps/);
    assert.match(output.join('\n'), /Must fix: Some placeholders aren’t filled in\s*\n[^\n]*Find each unfilled placeholder/);
    assert.match(output.join('\n'), /Suggestion: Example gap\s*\n[^\n]*Review it/);
    engine.runEngine = (_engine, args) => args[0] === 'roadmap'
      ? { status: 0, stdout: '{}' } : { status: 1, stdout: 'not a setup report' };
    output.length = 0;
    assert.equal(cli.cmdDoctor(root, {}).engine.setup, null);
    assert.match(output.join('\n'), /Setup checks: unchecked/);
    engine.runEngine = () => { throw new Error('engine cannot start'); };
    output.length = 0;
    assert.equal(cli.cmdDoctor(root, {}).engine.setup, null);
    assert.match(output.join('\n'), /Setup checks: unchecked/);
    engine.resolveEngine = () => ({ status: 'unavailable', reason: 'not packaged' });
    output.length = 0;
    cli.cmdDoctor(root, {});
    assert.match(output.join('\n'), /Setup checks: unchecked/);
    engine.resolveEngine = () => { throw new Error('integrity mismatch'); };
    output.length = 0;
    cli.cmdDoctor(root, {});
    assert.match(output.join('\n'), /Setup checks: unchecked/);
    assert.equal(process.exitCode, exitCode);
  } finally {
    Object.assign(engine, saved);
    console.log = oldLog;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor explains unchecked setup checks without exposing engine output or failing', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-unchecked-'));
  const saved = { resolveEngine: engine.resolveEngine, runEngine: engine.runEngine };
  const { log, warn, error } = console;
  const exitCode = process.exitCode;
  const data = process.env.OPENCHAMBER_DATA_DIR;
  t.after(() => {
    Object.assign(engine, saved);
    Object.assign(console, { log, warn, error });
    process.exitCode = exitCode;
    process.env.OPENCHAMBER_DATA_DIR = data;
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, '.toolkit-version'), `${require('../package.json').version}\n`);
  fs.mkdirSync(path.join(root, 'factory'));
  fs.writeFileSync(path.join(root, 'factory', 'README.md'), '# Factory\n');
  process.env.OPENCHAMBER_DATA_DIR = path.join(root, 'openchamber');
  fs.mkdirSync(process.env.OPENCHAMBER_DATA_DIR);

  engine.resolveEngine = () => ({ status: 'verified', target: 'linux-amd64' });
  const passed = { schemaVersion: 1, setup: { status: 'passed', gaps: [], unchecked: [] } };
  const run = (check) => {
    const lines = [];
    console.log = console.warn = console.error = (...args) => lines.push(args.join(' ').replace(/\x1b\[[0-9;]*m/g, ''));
    engine.runEngine = (_engine, args) => args[0] === 'roadmap'
      ? { status: 0, stdout: '{"status":"consistent"}' } : check();
    process.exitCode = 0;
    const result = cli.cmdDoctor(root, {});
    assert.equal(process.exitCode, 0);
    return { result, output: lines.join('\n') };
  };
  const privateOutput = 'private-engine-output';
  const spawnFailure = (code) => () => {
    throw new Error(`Engine did not run (${privateOutput}).`, {
      cause: Object.assign(new Error(privateOutput), { code }),
    });
  };
  const cases = [
    ['spawn timeout', spawnFailure('ETIMEDOUT'), /timed out|timeout|ETIMEDOUT/i],
    ['spawn output limit', spawnFailure('ENOBUFS'), /output limit|too much output|output[^\n]*too large|buffer|ENOBUFS/i],
    ['spawn access denied', spawnFailure('EACCES'), /access|permission/i],
    ['nonzero exit', () => ({ status: 4, stdout: privateOutput, stderr: privateOutput }), /\b(?:exit|exited|code|status)\b[^\n]*\b4\b/i],
    ['invalid or oversized engine report', () => ({ status: 1,
      stdout: '{"schemaVersion":1,"outcome":"failure","error":"invalid or oversized response"}' }), /invalid or oversized/i],
    ['malformed JSON', () => ({ status: 0, stdout: privateOutput }), /malformed|invalid\s+JSON|not\s+(?:valid\s+)?JSON|could not parse/i],
    ['incompatible report', () => ({ status: 0, stdout: JSON.stringify({ ...passed, schemaVersion: 2, detail: privateOutput }) }), /incompatible|unsupported|unexpected\s+(?:schema|report)/i],
  ];
  for (const [name, check, reason] of cases) {
    await t.test(name, () => {
      const { result, output } = run(check);
      assert.equal(result.engine.setup, null);
      assert.ok(!JSON.stringify(result.engine).includes(privateOutput));
      assert.ok(!output.includes(privateOutput));
      assert.match(result.engine.setupError, reason);
      const unchecked = /Setup checks: unchecked[^\n]*(?:\n[^\n]*)?/.exec(output)?.[0] || '';
      assert.match(unchecked, reason);
      if (name !== 'spawn output limit') {
        assert.match(unchecked, /\b(?:re-?run\b[^\n]*\bdoctor|run\b[^\n]*\bdoctor\b[^\n]*\bagain)\b/i);
      }
    });
  }

  await t.test('a qualifying project only gets the Factory panel suggestion after a setup report', () => {
    assert.match(run(() => ({ status: 0, stdout: JSON.stringify(passed) })).output, /Suggestion: the Factory panel is missing/);
    const unknown = { ...passed, setup: { ...passed.setup, status: 'unknown' } };
    for (const check of [spawnFailure('ETIMEDOUT'), () => ({ status: 0, stdout: JSON.stringify(unknown) })]) {
      assert.doesNotMatch(run(check).output, /Suggestion: the Factory panel/,
        'unchecked or unknown setup must not suggest installing or updating the Factory panel');
    }
  });

  await t.test('an unknown report includes a sanitized next step', () => {
    const { output } = run(() => ({ status: 0, stdout: JSON.stringify({
      ...passed, setup: { ...passed.setup, status: 'unknown', unchecked: [{
        id: 'facts', title: 'Setup facts', reason: 'Facts unavailable.', next: 'Restore\nsetup facts and run doctor again.',
      }] },
    }) }));
    assert.match(output, /Setup checks: unknown/);
    assert.match(output, /Unchecked: Setup facts: Facts unavailable\./);
    assert.match(output, /Next: Restore setup facts and run doctor again\./);
  });

  await t.test('report protocol limits with the toolkit version', () => {
    const check = (result, limit) => {
      assert.equal(result.result.engine.setup, null);
      assert.match(result.output, limit);
      assert.ok(result.output.includes(`toolkit ${require('../package.json').version}`));
      assert.match(result.output, /report.+with.+toolkit/i);
    };
    check(run(spawnFailure('ENOBUFS')), /1 MiB output/);
    const facts = require('../bin/doctor-facts.js');
    const setupFacts = facts.setupFacts;
    facts.setupFacts = () => ({ root, data: 'x'.repeat(1024 * 1024) });
    try {
      check(run(() => assert.fail('oversized facts should not start the engine')), /1 MiB input/);
    } finally { facts.setupFacts = setupFacts; }
  });

  await t.test('an engine resolution error must not reveal a private path', () => {
    const privatePath = path.resolve(root, '..', 'private-file-outside-project');
    engine.resolveEngine = () => { throw new Error(`access denied: ${privatePath}`); };
    const { result, output } = run(() => assert.fail('unverified engine ran'));
    assert.equal(result.engine.setup, null);
    assert.match(output, /Setup checks: unchecked.*integrity could not be verified/);
    assert.ok(!output.includes(privatePath), 'doctor revealed the private engine path');
  });
});

test('doctor and setup facts report a real placeholder, not shipped examples of the same name', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-placeholder-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = {
    'AGENTS.md': '# Orders\n',
    'README.md': '# Orders\n\n## Common Placeholders\n\n| `{{FEATURE_NAME}}` | Feature name |\n\n## Template Placeholders\n\n| {{LICENSE_TYPE}}        | License identifier (e.g., MIT, Apache-2.0).                |\n\n## License\n\nMIT\n',
    '.agents/skills/writing-plans/SKILL.md': 'Run in a dedicated worktree. Save to `docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/plan.md`.\n',
    '.agents/skills/project-documentation/SKILL.md': 'Our documentation rules.\n\n{{LICENSE_TYPE}}\n\n * {{COMPONENT_NAME}}\n\n# ADR-001: {{DECISION_TITLE}}\n',
    '.claude/prompt-snippets/plan.md': '/plan {{ISSUE_KEY}}-123\n# Implementation Plan: {{FEATURE_NAME}}\n',
    '.claude/rules-snippets/documentation-reference.md': fs.readFileSync(path.join(__dirname, '../src/repo/.claude/rules-snippets/documentation-reference.md'), 'utf8'),
  };
  for (const [name, content] of Object.entries(fixture)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  const facts = require('../bin/doctor-facts.js');
  const old = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  try {
    assert.deepEqual(cli.cmdDoctor(root, {}).placeholders, []);
    assert.deepEqual(facts.setupFacts(root).files.placeholders, []);
    fs.appendFileSync(path.join(root, 'AGENTS.md'), 'Project feature: {{FEATURE_NAME}}.\n');
    assert.deepEqual(cli.cmdDoctor(root, {}).placeholders, ['AGENTS.md']);
    assert.ok(lines.some(line => line.includes('{{FEATURE_NAME}} in AGENTS.md')));
    assert.deepEqual(facts.setupFacts(root).files.placeholders, [{ path: 'AGENTS.md', name: 'FEATURE_NAME' }]);
    fs.appendFileSync(path.join(root, 'README.md'), '{{LICENSE_TYPE}}\n');
    assert.deepEqual(cli.cmdDoctor(root, {}).placeholders, ['AGENTS.md', 'README.md']);
  } finally { console.log = old; }
});

test('roadmap conflicts explain the reason and do not block patch preview or apply', (t) => {
  const saved = { resolveEngine: engine.resolveEngine, runEngine: engine.runEngine, installedPlan: engine.installedPlan };
  const oldLog = console.log;
  const exitCode = process.exitCode;
  const output = [];
  console.log = (...args) => output.push(args.join(' ').replace(/\x1b\[[0-9;]*m/g, ''));
  try {
    engine.resolveEngine = () => ({ status: 'verified', target: 'linux-amd64', sha256: 'a'.repeat(64), sourceRevision: 'b'.repeat(40) });
    engine.installedPlan = () => null;
    engine.runEngine = (_engine, args) => args[0] === 'roadmap'
      ? { status: 3, stdout: JSON.stringify({ status: 'conflict', requiredActions: [], findings: [{ message: 'Markdown exists without docs/roadmap.json; preserved, resolution required' }] }) }
      : { status: 1, stdout: '{}' };
    for (const command of ['cmdDoctor', 'cmdInstall', 'cmdPatch']) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-roadmap-'));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      process.exitCode = undefined;
      output.length = 0;
      const preview = cli[command](root, { dryRun: true, env: 'codex' });
      if (command === 'cmdDoctor') {
        assert.match(output.join('\n'), /Roadmap validation: conflict.*Markdown exists without docs\/roadmap\.json.*\(exit 3\)/);
        assert.equal(process.exitCode, undefined);
      } else if (command === 'cmdInstall') {
        assert.match(output.at(-1), /Preview.*exit 1.*roadmap conflict/i);
        assert.equal(process.exitCode, 1);
      } else {
        assert.equal(process.exitCode, undefined);
        assert.match(output.at(-1), /upgrade can be applied.*patch --expect <token>.*Bootstrap resolves the roadmap/i);
        assert.throws(() => cli.cmdPatch(root, { env: 'codex', expect: '0'.repeat(64) }), /token does not match/i);
        assert.equal(fs.existsSync(path.join(root, '.toolkit-version')), false);
        output.length = 0;
        cli.cmdPatch(root, { env: 'codex', expect: preview.token });
        assert.equal(process.exitCode, undefined);
        assert.match(output.join('\n'), /Upgrade applied\. The roadmap decision is still pending\./);
        assert.ok(fs.existsSync(path.join(root, '.toolkit-version')));
        engine.runEngine = () => ({ status: 1, stdout: '{"status":"error"}' });
        output.length = 0;
        cli.cmdPatch(root, { env: 'codex', dryRun: true });
        assert.equal(process.exitCode, 1);
        assert.doesNotMatch(output.join('\n'), /upgrade can be applied/i);
      }
    }
  } finally {
    Object.assign(engine, saved);
    console.log = oldLog;
    process.exitCode = exitCode;
  }
});

test('a reviewed patch without a roadmap conflict hands off only if it wrote something', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-outcome-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const saved = { resolveEngine: engine.resolveEngine, runEngine: engine.runEngine, installedPlan: engine.installedPlan };
  const oldLog = console.log;
  const exitCode = process.exitCode;
  const output = [];
  console.log = (...args) => output.push(args.join(' '));
  try {
    process.exitCode = undefined;
    engine.resolveEngine = () => ({ status: 'verified', target: 'test', sha256: 'test', sourceRevision: 'test' });
    engine.installedPlan = () => null;
    engine.runEngine = () => ({ status: 0, stdout: '{"status":"consistent","wrote":[]}' });
    const apply = () => {
      const { token } = cli.cmdPatch(root, { env: 'codex', dryRun: true });
      output.length = 0;
      cli.cmdPatch(root, { env: 'codex', expect: token });
      assert.equal(process.exitCode, undefined);
      return output.join('\n');
    };
    const applied = apply(), unchanged = apply();
    assert.match(applied, /Upgrade applied\.[\s\S]*^Read and follow \.nitm\/BOOTSTRAP\.md/m);
    assert.doesNotMatch(applied, /roadmap decision/);
    assert.match(unchanged, /Nothing to do/);
    assert.doesNotMatch(unchanged, /Upgrade applied|hand off|\$nitm-bootstrap/i);

    engine.runEngine = () => ({ status: 3, stdout: '{"status":"conflict","wrote":[]}' });
    output.length = 0;
    cli.cmdPatch(root, { env: 'codex' });
    const unreviewed = output.join('\n');
    assert.equal(process.exitCode, undefined);
    assert.match(unreviewed, /Writing 0 item\(s\)/);
    assert.match(unreviewed, /Nothing to do/);
    assert.doesNotMatch(unreviewed, /Upgrade applied/);
  } finally {
    Object.assign(engine, saved);
    console.log = oldLog;
    process.exitCode = exitCode;
  }
});

test('guide facts use only known UI workspaces and skip a retired deploy guide', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-guides-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, doc) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), doc);
  };
  const facts = () => require('../bin/doctor-facts.js').setupFacts(root);
  assert.deepEqual(facts().guides, { deploy: true, design: [] });
  put('package.json', '{"workspaces":["apps/*","packages/*"]}');
  put('apps/site/package.json', '{"dependencies":{"react":"*"}}');
  put('apps/worker/package.json', '{"name":"worker"}');
  put('packages/ui/package.json', '{"devDependencies":{"vue":"*"}}');
  put('.nitm/retired.json', '{"retired":[{"path":"DEPLOY.md","reason":"Not needed","date":"2026-01-01"}]}');
  const got = facts();
  assert.deepEqual(got.guides, { deploy: false, design: [
    'DESIGN.md', 'docs/DESIGN.md', 'apps/site/DESIGN.md', 'apps/site/docs/DESIGN.md', 'packages/ui/DESIGN.md', 'packages/ui/docs/DESIGN.md',
  ] });
  assert.ok(!got.files.missing.includes('DEPLOY.md'));
});

test('monorepo starter forms stay blank only at their template paths', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-starters-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = ['apps/app-template/AGENTS.md', 'packages/package-template/README.md', 'apps/live/AGENTS.md'];
  for (const rel of paths) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), '# {{APP_NAME}}\n');
  }
  const { scanPlaceholderDetails } = require('../bin/doctor-facts.js');
  assert.deepEqual(scanPlaceholderDetails(root, paths, undefined, [], 'monorepo'), [{ path: 'apps/live/AGENTS.md', name: 'APP_NAME' }]);
});

test('setupFacts scans monorepo workspace instructions, not application templates or links', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-workspace-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, data) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), data);
  };
  put('package.json', '{"workspaces":["modules/*","apps/*","packages/*"]}');
  put('apps/live/AGENTS.md', 'Port: {{DEV_PORT}}\n');
  put('packages/lib/CLAUDE.md', 'Tools: {{TOOLS}}\n');
  put('modules/custom/AGENTS.override.md', 'Build: {{BUILD_COMMAND}}\n');
  put('apps/live/README.md', 'Example: {{TEMPLATE_VALUE}}\n');
  put('packages/lib/view.html', '{{APP_VALUE}}\n');
  put('apps/app-template/AGENTS.md', '# {{APP_NAME}}\n');
  put('packages/lib/unloaded.md', '# {{UNLOADED}}\n');
  if (process.platform !== 'win32') {
    fs.symlinkSync('unloaded.md', path.join(root, 'packages/lib/AGENTS.md'));
    fs.symlinkSync('live', path.join(root, 'apps/linked'), 'dir');
  }
  const got = require('../bin/doctor-facts.js').setupFacts(root);
  assert.equal(got.type, 'monorepo');
  assert.deepEqual(got.files.placeholders.sort((a, b) => a.path.localeCompare(b.path)), [
    { path: 'apps/live/AGENTS.md', name: 'DEV_PORT' },
    { path: 'modules/custom/AGENTS.override.md', name: 'BUILD_COMMAND' },
    { path: 'packages/lib/CLAUDE.md', name: 'TOOLS' },
  ]);
  if (process.platform !== 'win32') assert.ok(got.files.unchecked.includes('packages/lib/AGENTS.md'));
});
