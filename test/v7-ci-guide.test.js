require('./helpers/tmp-clean.js');
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const toolStub = require('./helpers/tool-stub.js');

const root = path.join(__dirname, '..');
for (const layout of ['repo', 'monorepo']) {
  const guide = path.join(root, 'src', layout, 'docs/guides/ci-continuation.md');
  const agents = path.join(root, 'src', layout, 'AGENTS.md');

  test(`${layout}: CI guide covers exits 0-4, replay, trust and wrapper boundary`, () => {
    const text = readFileSync(guide, 'utf8');
    for (const code of [0, 1, 2, 3, 4]) assert.match(text, new RegExp(`^\\| ${code} \\|`, 'm'));
    for (const word of [/replay/i, /untrusted/i, /internal\//, /protected CI/, /non-activating/i, /ci resume/, /roadmap validate/]) {
      assert.match(text, word);
    }
    assert.doesNotMatch(text, /pilot support (is|are) (available|supported)/i);
  });

  test(`${layout}: CI guide documents the provisioned protected invocation, not a built wrapper`, () => {
    const text = readFileSync(guide, 'utf8');
    for (const s of ['nitm host ci validate', 'nitm host ci resume', 'nitm host tracker preview', 'nitm host tracker sync',
      'host.json', 'policy.json', 'protected-state', 'operator-provisioned-runner', 'nitm-hostcmd/1', '15 minutes', '0700', '0600']) {
      assert.ok(text.includes(s), s);
    }
    assert.doesNotMatch(text, /nitm-ci-wrapper|built from a reviewed|operator-built/);
    assert.doesNotMatch(text, /github\.com\/example/, 'one repository identifier: owner/repo');
    assert.doesNotMatch(text, /"revision": "3f2c9a1"/, 'the request example carries a full attested revision');
    assert.match(text, /"revision": "[0-9a-f]{40}"/);
    assert.match(text, /`version`\*\* is the schema version of `host\.json`[\s\S]*not the protocol/);
  });

  test(`${layout}: CI guide policy examples parse against the v1 and v2 key rules`, () => {
    const blocks = [...readFileSync(guide, 'utf8').matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]));
    const v1 = blocks.find((b) => b.version === 1 && b.allowed);
    assert.ok(v1 && !('selectors' in v1));
    const v2 = blocks.find((b) => b.version === 2);
    assert.ok(v2 && Array.isArray(v2.allowed) && Array.isArray(v2.selectors));
    assert.equal(v2.selectors.length, 1);
    const sel = v2.selectors[0];
    assert.deepEqual(Object.keys(sel).sort(), ['artifactFromFacts', 'params', 'protectedRevision', 'scope']);
    assert.equal(sel.protectedRevision, true);
    assert.equal(sel.scope.revision, '', 'protected revision selectors leave the revision empty');
    assert.equal(sel.artifactFromFacts, false);
    assert.deepEqual(sel.params, {});
    for (const v of Object.values(sel.scope)) assert.notEqual(v, null);
  });

  test(`${layout}: CI resume script maps every exit code under errexit (handler runs, no pipeline abort)`, (t) => {
    if (process.platform !== 'linux') return t.skip('example is exercised only in Linux bash');
    if (spawnSync('sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).status !== 0) return t.skip('jq unavailable');
    const yaml = /```yaml\n([\s\S]*?)```/.exec(readFileSync(guide, 'utf8'))[1];
    const resume = yaml.slice(yaml.indexOf('- name: Resume'));
    const lines = resume.slice(resume.indexOf('run: |\n') + 'run: |\n'.length).split('\n');
    const body = [];
    for (const line of lines) {
      if (!line.startsWith('          ')) break;
      body.push(line.slice(10));
    }
    const script = body.join('\n');
    assert.match(script, /^set -euo pipefail$/m);
    assert.match(script, /\|\| code=\$\?$/m);
    assert.doesNotMatch(script, /\n\s*code=\$\?\n/);
    const dir = mkdtempSync(path.join(tmpdir(), 'nitm-resume-'));
    try {
      const stub = toolStub(dir, 'nitm', `process.stdin.resume(); process.stdin.on('end', () => { console.log('{"schemaVersion":1}'); process.exit(Number(process.env.STUB_CODE)); });`);
      const expect = { 0: 0, 2: 0, 3: 3, 4: 4, 1: 1 };
      for (const [stubCode, want] of Object.entries(expect)) {
        const r = spawnSync('bash', ['-c', script], {
          cwd: dir, encoding: 'utf8',
          env: { PATH: process.env.PATH, NITM_BIN: stub, STUB_CODE: stubCode, JOB: 'job-1', REPOSITORY: 'example/repo', REVISION: '3f2c9a1b7d4e5f60718293a4b5c6d7e8f9012345' },
        });
        assert.equal(r.status, want, `stub exit ${stubCode}: ${r.stdout}${r.stderr}`);
        if (stubCode === '3') assert.match(r.stdout, /human decision required/);
        if (stubCode === '4') assert.match(r.stdout, /refused/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${layout}: recovery text separates already-applied, conflict and uncertain tracker outcomes`, () => {
    const text = readFileSync(guide, 'utf8');
    assert.match(text, /Target already applied \(recovery, not a conflict\)/);
    assert.match(text, /Conflict \(exit 3, decision required\)/);
    assert.match(text, /Still uncertain \(exit 2\)/);
    assert.doesNotMatch(text, /the result is a conflict/);
  });

  test(`${layout}: CI example provisions and verifies, serializes safely and runs on the protected runner only`, () => {
    const text = readFileSync(guide, 'utf8');
    const yaml = /```yaml\n([\s\S]*?)```/.exec(text)[1];
    for (const s of ['EXAMPLE ONLY', 'runs-on: [self-hosted, protected-delivery]', 'environment: protected-delivery',
      'sha256sum -c', 'command -v jq', 'jq -n --arg job', 'host ci resume']) assert.ok(yaml.includes(s), s);
    assert.doesNotMatch(yaml, /printf '\{"schemaVersion"/, 'no shell-built JSON');
    assert.doesNotMatch(yaml, /runs-on: ubuntu/, 'never on a hosted runner');
    for (const line of yaml.split('\n').filter((l) => l.includes('${{'))) {
      assert.match(line, /^\s*(JOB|REPOSITORY|REVISION): \$\{\{ (inputs\.job|github\.repository|github\.sha) \}\}/, line);
    }
    assert.doesNotMatch(yaml, /curl |wget |npm install|apt-get/, 'the example installs and downloads nothing');
  });

  test(`${layout}: CI example is not an active workflow`, () => {
    assert.equal(existsSync(path.join(root, 'src', layout, '.github/workflows')), false);
    assert.match(readFileSync(guide, 'utf8'), /EXAMPLE ONLY/);
  });

  test(`${layout}: AGENTS.md points to the CI guide, which lists real engine commands; no DCP plugin`, () => {
    const text = readFileSync(agents, 'utf8');
    assert.match(readFileSync(guide, 'utf8'), /nitm workflow evaluate/);
    assert.match(text, /docs\/guides\/ci-continuation\.md/);
    assert.match(text, /nitm roadmap sync --root \. --write/);
    assert.match(text, /nitm roadmap status --root \./);
    assert.doesNotMatch(text, /opencode-dcp/);
  });

  test(`${layout}: CI guide and factory README name the provisioned host, not a built wrapper`, () => {
    const text = readFileSync(guide, 'utf8');
    assert.match(text, /nitm host ci (validate|resume)/);
    assert.match(text, /nitm host tracker (preview|sync)/);
    const files = [agents, path.join(root, 'src', layout, 'factory/README.md')];
    for (const file of files) assert.doesNotMatch(readFileSync(file, 'utf8'), /operator-built|built from a reviewed/);
  });

  test(`${layout}: AGENTS.md points to the v7 intake, routing and PRD rules`, () => {
    const text = readFileSync(agents, 'utf8');
    const rule = readFileSync(path.join(root, 'src', layout, '.claude/rules-snippets/outcome-planning.md'), 'utf8');
    assert.match(text, /\(\.claude\/rules-snippets\/outcome-planning\.md\)/);
    assert.match(rule, /Assess every new or materially changed intake with `grill-me`/);
    assert.match(rule, /### US-1/);
    assert.match(rule, /no roadmap delivery status/);
    assert.match(rule, /Mandatory maintainer gates override/);
  });
}

test('both CI guides are identical', () => {
  const read = (l) => readFileSync(path.join(root, 'src', l, 'docs/guides/ci-continuation.md'), 'utf8');
  assert.equal(read('repo'), read('monorepo'));
});
