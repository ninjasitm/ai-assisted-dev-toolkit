require('./helpers/tmp-clean.js');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// Explicit pre-migration fixtures, shared by the identical repo/monorepo agents.
const portableAgents = new Set([
  'api-specialist', 'documenter', 'feature-builder', 'green', 'implementer',
  'planner', 'red', 'refactor', 'researcher', 'reviewer', 'tdd',
]);
const fixtures = {
  "admin-portal": [
    "Admin Portal Specialist",
    "Build administrator portals with RBAC, system dashboards, reporting, analytics, and operational tooling.",
    "Admin portals: roles and permissions screens, system dashboards, reporting and operational tools. Not for customer-facing UI (frontend-developer).",
  ],
  "api-specialist": [
    "API Specialist",
    "Design and implement API architecture, documentation, and developer experience.",
    "API contracts: REST, GraphQL, OpenAPI specs, versioning, SDKs and API docs. Not for the server or storage behind them (backend-architect).",
  ],
  "backend-architect": [
    "Backend Architect",
    "Design APIs, databases, and server-side architecture.",
    "Backend work whose design is still open: data models, storage, concurrency, system structure, including building it. Not for known fixes (tdd) or changes already decided (implementer).",
  ],
  "documenter": [
    "Documenter",
    "Analyze codebases and create comprehensive documentation.",
    "Write or change documentation and agent instructions: README, AGENTS.md, guides, skills, changelogs. Not for copy inside a UI (frontend-developer).",
  ],
  "feature-builder": [
    "Feature Builder — Coordinator",
    "Coordinate end-to-end feature development using subagents for planning, implementation, and review.",
    "One feature with several parts, end to end; splits it across planning, building and review. Not for single fixes or one-part changes.",
  ],
  "frontend-developer": [
    "Frontend Developer",
    "Build user interfaces, implement components, handle state management, and optimize frontend performance.",
    "Build UI: components, state, accessibility, performance and browser tests, following the project's design system. Not for server work (backend-architect, implementer).",
  ],
  "green": [
    "Green Agent (TDD — Make Tests Pass)",
    "Write minimal code to make failing tests pass. Part of the TDD red-green-refactor cycle.",
    "Only the second TDD step: minimal code to pass failing tests that already exist. For the whole cycle use tdd.",
  ],
  "implementer": [
    "Implementer Agent",
    "Implement code changes for a specific task. Follow TDD, write tests alongside code, and self-review before reporting completion.",
    "A clear, already decided change with a known approach, usually across several files, tests included; also Factory build and repair passes. Not for open design (backend-architect) or a pinpointed bug (tdd).",
  ],
  "planner": [
    "Planner Agent",
    "Break down feature requests into implementation tasks. Read specifications, analyze codebase patterns, and produce structured plans with dependencies.",
    "Turn an agreed request or spec into an ordered plan with tasks and dependencies. Writes no code.",
  ],
  "red": [
    "Red Agent (TDD — Write Failing Tests)",
    "Write failing tests that define expected behavior. Part of the TDD red-green-refactor cycle.",
    "Only the first TDD step: failing tests that define expected behavior. For the whole cycle use tdd.",
  ],
  "refactor": [
    "Refactor Agent (TDD — Improve Code Quality)",
    "Improve code quality and structure while keeping all tests passing. Part of the TDD red-green-refactor cycle.",
    "Improve the structure of working code without changing behavior, with tests staying green. Not for bug fixes or new behavior.",
  ],
  "researcher": [
    "Researcher Agent",
    "Research codebase patterns, dependencies, and technical context. Analyze code structure, find relevant examples, and report findings without making changes.",
    "Read-only research that needs analysis or comparison: patterns, dependencies, technical background, with sources.",
  ],
  "reviewer": [
    "Reviewer Agent",
    "Review code changes for correctness, code quality, security, and adherence to project patterns.",
    "Independent, read-only review of a finished change: correctness, security, project rules, with file and line. Never the agent that built it.",
  ],
  "tdd": [
    "TDD Coordinator Agent",
    "Implement a precisely defined behavior or bug fix using test-driven development with red-green-refactor cycle.",
    "A pinpointed bug, review finding or precisely defined behavior that needs a failing test first, through to the fix. Not for open design (backend-architect).",
  ],
};

for (const layout of ['repo', 'monorepo']) {
  const directory = path.join(__dirname, '..', 'src', layout, '.opencode', 'agents');

  test(`${layout}: exact native agent inventory`, () => {
    assert.deepEqual(readdirSync(directory).sort(), Object.keys(fixtures).map(name => `${name}.md`).sort());
  });

  for (const [name, [title, summary, description = summary]] of Object.entries(fixtures)) {
    test(`${layout}: ${name} preserves instructions and native V2 settings`, () => {
      const source = readFileSync(path.join(directory, `${name}.md`), 'utf8');
      const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source);
      assert.ok(match, 'agent must have Markdown YAML frontmatter');

      const coordinator = name === 'feature-builder' || name === 'tdd';
      const readOnly = name === 'researcher' || name === 'reviewer';
      const rules = [
        ['edit', readOnly ? 'deny' : 'allow'],
        ['shell', name === 'researcher' ? 'deny' : 'allow'],
      ];
      if (coordinator) rules.push(['subagent', 'allow']);

      // Read-only roles carry an ordered deny list; the last matching rule wins.
      if (readOnly) {
        const block = match[1].split('permissions:\n')[1];
        const list = [...block.matchAll(/  - action: "?([^"\n]+)"?\n    resource: (".*")\n    effect: (\w+)/g)]
          .map(([, action, resource, effect]) => ({ action, resource: JSON.parse(resource), effect }));
        // Same matching as OpenCode: `*` is any text and a trailing ` *` also matches the bare command.
        const wild = (value, pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/ \.\*$/, '( .*)?')}$`, 's').test(value);
        const effect = (action, resource) => list.findLast(r => wild(action, r.action) && wild(resource, r.resource))?.effect;
        assert.equal(effect('edit', 'a.js'), 'deny');
        assert.equal(effect('subagent', 'general'), 'deny');
        assert.equal(effect('github_create_issue', '*'), 'deny');
        for (const command of ['git add .', 'git commit -m x', 'git push', 'git reset --hard', 'git stash', 'git merge dev', 'gh pr merge 1', 'npm publish']) {
          assert.equal(effect('shell', command), 'deny', command);
        }
        for (const command of ['git status', 'git diff --cached', 'git log -1', 'git merge-base HEAD main', 'gh pr diff 1', 'npm test']) {
          assert.equal(effect('shell', command), name === 'researcher' ? 'deny' : 'allow', command);
        }
        assert.ok(match[1].startsWith(`description: ${JSON.stringify(description)}\nmode: subagent\npermissions:\n`));
      }

      // Exact YAML expectations validate nesting, ordered native rules, and the
      // absence of legacy fields or added model/security settings without a parser.
      const frontmatter = [
        `description: ${JSON.stringify(description)}`,
        'mode: subagent',
        'permissions:',
        ...rules.flatMap(([action, effect]) => [
          `  - action: ${action}`,
          '    resource: "*"',
          `    effect: ${effect}`,
        ]),
      ].join('\n');
      if (!readOnly) assert.equal(match[1], frontmatter);
      const prefix = `\n# ${title}\n\n${summary}\n\n`;
      const projectInput = `.claude/agents-snippets/${name}.md`;
      if (!portableAgents.has(name)) {
        assert.equal(match[2], `${prefix}Read and follow \`${projectInput}\` before performing this role.\n`);
        return;
      }

      const choice = `## Project input or bundled fallback\n\nIf \`${projectInput}\` exists in the current project, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback.`;
      assert.ok(match[2].startsWith(prefix + choice), 'project snippet must take precedence over bundled fallback');
      const primary = match[2].split('## Primary bundled fallback\n\n')[1];
      assert.ok(primary, 'primary fallback must be present');
      const snippet = readFileSync(path.join(directory, '..', '..', '.claude', 'agents-snippets', `${name}.md`), 'utf8')
        .replaceAll('[split-before-dispatch workflow](../rules-snippets/subagent-workflow.md#split-before-dispatch)', '`.claude/rules-snippets/subagent-workflow.md#split-before-dispatch`');
      const supporting = '\n## Supporting bundled fallback: .claude/rules-snippets/subagent-workflow.md\n';
      assert.equal(primary.split(supporting)[0].trimEnd(), snippet.trimEnd(), 'fallback must preserve the agent instructions');
      // Only the coordinator carries the workflow; a builder stays in its lane.
      if (name !== 'feature-builder') assert.ok(!primary.includes(supporting), 'workers must not bundle the coordinator workflow');
      else {
        assert.ok(primary.includes(supporting), 'workflow fallback must be bundled');
        assert.ok(primary.includes('Use `.claude/rules-snippets/subagent-workflow.md` when present in the project; otherwise follow this copy.'));
      }
    });
  }
}

for (const layout of ['repo', 'monorepo']) {
  const opencode = path.join(__dirname, '..', 'src', layout, '.opencode');

  test(`${layout}: no factory-* agents (Factory dispatches native planner, implementer and reviewer)`, () => {
    assert.deepEqual(readdirSync(path.join(opencode, 'agents')).filter(file => file.startsWith('factory-')), []);
  });

  test(`${layout}: no DCP in OpenCode agents or commands`, () => {
    for (const dir of ['agents', 'commands']) {
      for (const file of readdirSync(path.join(opencode, dir))) {
        assert.doesNotMatch(readFileSync(path.join(opencode, dir, file), 'utf8'), /opencode-dcp/i, `${dir}/${file}`);
      }
    }
  });

  test(`${layout}: no temperature in OpenCode agents or commands`, () => {
    for (const dir of ['agents', 'commands']) {
      for (const file of readdirSync(path.join(opencode, dir))) {
        assert.doesNotMatch(readFileSync(path.join(opencode, dir, file), 'utf8'), /temperature/, `${dir}/${file} must not set temperature`);
      }
    }
  });
}

const harnesses = [['.opencode/agents', '.md'], ['.claude/agents', '.agent.md'], ['.github/agents', '.agent.md'], ['.cursor/agents', '.agent.md']];
for (const layout of ['repo', 'monorepo']) {
  test(`${layout}: each agent has one description in every harness, so routing does not depend on the harness`, () => {
    for (const name of Object.keys(fixtures)) {
      const values = harnesses.map(([dir, ext]) => {
        const source = readFileSync(path.join(__dirname, '..', 'src', layout, dir, `${name}${ext}`), 'utf8');
        return /^description: (.*)$/m.exec(source)?.[1];
      });
      assert.equal(new Set(values).size, 1, `${name}: ${values.join(' | ')}`);
    }
  });
}
