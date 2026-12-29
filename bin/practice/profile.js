'use strict';
// The practice configuration for OpenCode 2.6.7 (variant B). Reusable by the product; no dependencies.
// Everything OpenCode reads is generated here: project configuration is ignored, the environment is built
// from nothing, and one provider is allowed.

const fs = require('fs');
const path = require('path');

// Providers that take an API key from one environment variable. "claude-agent" is deliberately absent: it
// runs Claude Code, whose own tools this policy does not govern.
const KEY_VARIABLES = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', openrouter: 'OPENROUTER_API_KEY' };
const REFUSED_PROVIDERS = ['claude-agent', 'opencode'];

// The only built-in tools practice keeps. Without this, switching code mode off would hand the model the tools
// that code mode held (automations that run shell commands, new sessions in any folder, worktrees, MCP).
const TOOLS = ['read', 'edit', 'write', 'patch', 'glob', 'grep', 'question', 'skill', 'subagent'];
const PLUGINS = [
  '-opencode.tool.*', '-opencode.tools', '-opencode.tools.*', ...TOOLS.map((t) => `opencode.tool.${t}`), 'opencode.tool.input.repair',
  // These look for model servers on this machine (ports 11434, 1234, 8000).
  '-opencode.provider.ollama', '-opencode.provider.lmstudio', '-opencode.provider.vllm',
];

// The fixed operations, served by tools.js as the only MCP server.
const READ_OPERATIONS = ['practice_date', 'practice_run_tests', 'practice_factory_wait', 'practice_evidence_ref', 'practice_rule_digests', 'practice_roadmap_status',
  'practice_git_status', 'practice_git_diff', 'practice_git_head', 'practice_git_merge_check'];
const WRITE_OPERATIONS = ['practice_factory_transition', 'practice_roadmap_sync', 'practice_git_create_branch', 'practice_git_stage', 'practice_git_commit'];
const OPERATIONS = [...READ_OPERATIONS, ...WRITE_OPERATIONS];

// Maps the toolkit's documented commands to the operations. Given to every agent as OpenCode's global instructions.
const INSTRUCTIONS = path.join(__dirname, 'operations.md');

const rule = (action, resource, effect) => ({ action, resource, effect });

/** A refusal whose fixed text the agent may read; any other error is reported without its text. */
class ToolRefusal extends Error {}
/** Something no exercise continues after: the whole OpenCode session ends, not only the operation. */
class StopSession extends ToolRefusal {}

// An agent that may not edit may not change the repository or the job through an operation either.
function limited(agents) {
  const readOnly = (a) => (a.permissions || []).some((p) => p.action === 'edit' && p.resource === '*' && p.effect === 'deny');
  return Object.fromEntries(Object.entries(agents).map(([name, a]) => [name,
    readOnly(a) ? { ...a, permissions: [...a.permissions, ...WRITE_OPERATIONS.map((o) => rule(o, '*', 'deny'))] } : a]));
}

// Deny everything, then lift the little a practice needs, then close the holes those lifts opened.
function policy({ provider, agents = [], skills = [] }) {
  const protectedPaths = ['.opencode', '.git', '.claude', '.agents', '.cursor', '.nitm'].flatMap((d) => [d, `${d}/*`, `*/${d}`, `*/${d}/*`])
    .concat(['opencode.json*', '*/opencode.json*', 'AGENTS.md', '*/AGENTS.md', 'CLAUDE.md', '*/CLAUDE.md', 'deploy.sh']);
  return [
    ...['provider.use', 'tool.use', 'integration.connect', 'integration.use', 'mcp.use', 'skill.use', 'plugin.use', 'websearch.use', 'experimental.server.pair']
      .map((a) => rule(a, '*', 'deny')),
    rule('provider.use', provider, 'allow'),
    rule('integration.use', provider, 'allow'),
    rule('integration.use', `${provider}#*`, 'allow'),
    ...skills.map((s) => rule('skill.use', s, 'allow')),
    ...['read:*', 'edit:*', 'glob:*', 'grep:*', 'question:*', ...agents.map((a) => `subagent:${a}`), ...skills.map((s) => `skill:${s}`)]
      .map((r) => rule('tool.use', r, 'allow')),
    ...['read:/*', 'edit:/*', 'read:..*', 'edit:..*', ...protectedPaths.map((p) => `edit:${p}`)].map((r) => rule('tool.use', r, 'deny')),
  ];
}

/** agents: { name: definition }; providers: extra settings for the selected provider. */
// operations: the command line that reaches tools.js (bridge.js), or nothing. OpenCode hands its whole environment to it, with
// the API key and its server's password, so "env -i" empties that first. practice: the practice folder; its .agents/skills is
// named here because OpenCode does not look there with project configuration off. Agents cannot edit that folder.
function globalConfig({ provider, model, agents, skills, providers, operations, practice, signIn = false }) {
  if (REFUSED_PROVIDERS.includes(provider)) throw new Error(`provider not allowed for practice: ${provider}`);
  // A subagent tool call can override its model. A canonical alias inherits the provider's adapter
  // but starts with an empty catalog: expose only the model we told the user about.
  const id = 'practice';
  const { models, ...settings } = providers?.[provider] || {};
  const policies = policy({ provider: id, agents: Object.keys(agents).filter((a) => agents[a].mode === 'subagent'), skills });
  // Only the sign-in step may connect an account, and only for the chosen provider.
  if (signIn) policies.push(rule('integration.connect', id, 'allow'));
  if (operations) policies.push(rule('mcp.use', 'practice', 'allow'), ...OPERATIONS.map((o) => rule('tool.use', `${o}:*`, 'allow')));
  return {
    ...(operations ? { mcp: { servers: { practice: { type: 'local', command: ['/usr/bin/env', '-i', ...operations], timeout: { execution: 90000 } } } } } : {}),
    model: `${id}/${model}`, update: 'disable', share: 'disabled', snapshots: false,
    formatter: false, lsp: false,
    ...(practice ? { skills: [path.join(practice, '.agents', 'skills')] } : {}),
    plugins: PLUGINS,
    // The one thing a policy does not stop: this removes code mode from parent and child.
    permissions: [rule('execute', '*', 'deny')],
    policies,
    // In OpenCode 2.6.7 the title agent otherwise independently picks a small model.
    agents: { ...limited(agents), title: { disabled: true } },
    providers: { [id]: { ...settings, canonical: provider, env: [KEY_VARIABLES[provider]], models: { [model]: models?.[model] || {} } } },
  };
}

/**
 * Writes the configuration and the instructions where OpenCode reads them. agentsFile: the text of the practice
 * folder's AGENTS.md. With project configuration off OpenCode does not load that file, so it is passed on
 * here, unchanged, before the command mapping.
 */
function writeProfile(dirs, config, agentsFile = '') {
  const dir = path.join(dirs.config, 'opencode');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'opencode.json'), JSON.stringify(config), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), `${agentsFile}${agentsFile ? '\n\n' : ''}${fs.readFileSync(INSTRUCTIONS, 'utf8')}`, { mode: 0o600 });
}

/** The whole environment of the OpenCode process. dirs: home, config, data, state, cache, tmp, run. */
function environment({ dirs, ripgrep, provider, key }) {
  const env = {
    HOME: dirs.home, XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data, XDG_STATE_HOME: dirs.state, XDG_CACHE_HOME: dirs.cache,
    XDG_RUNTIME_DIR: dirs.run, TMPDIR: dirs.tmp, OPENCODE_CONFIG_DIR: path.join(dirs.config, 'opencode'),
    PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', SHELL: '/bin/bash', TERM: 'xterm-256color',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_FREE_MODELS: '1',
  };
  if (ripgrep) env.OPENCODE_RIPGREP_PATH = ripgrep;
  if (key !== undefined) env[KEY_VARIABLES[provider]] = key;
  return env;
}

/** Throws on a link, hard link or special file anywhere in the practice folder. Run at start and each checkpoint. */
function assertNoLinks(root) {
  if (fs.realpathSync(root) !== path.resolve(root)) throw new StopSession('refused link: the practice folder itself is reached through a link');
  const walk = (p) => {
    let s, names;
    try {
      s = fs.lstatSync(p);
      names = s.isDirectory() ? fs.readdirSync(p) : [];
    } catch (e) {
      if (e.code === 'ENOENT' && p !== root) return; // removed by an edit while walking
      throw e;
    }
    if (s.isSymbolicLink()) throw new StopSession('refused: a linked path in the practice folder');
    if (s.isDirectory()) return void names.forEach((n) => walk(path.join(p, n)));
    if (!s.isFile() || s.nlink !== 1) throw new StopSession('refused: a linked or special entry in the practice folder');
  };
  walk(root);
}

/** A fresh, link-free, read-only copy for one test run. Git data is not copied. */
function snapshot(source, parent) {
  const target = fs.mkdtempSync(path.join(parent, 'snap-'));
  const walk = (from, to) => {
    const stat = fs.lstatSync(from);
    if (stat.isSymbolicLink()) throw new StopSession('refused: a linked path in the practice folder');
    if (stat.isDirectory()) {
      if (to !== target) fs.mkdirSync(to, { mode: 0o700 });
      for (const n of fs.readdirSync(from)) if (!(to === target && n === '.git')) walk(path.join(from, n), path.join(to, n));
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1) throw new StopSession('refused: a linked or special entry in the practice folder');
    const fd = fs.openSync(from, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const open = fs.fstatSync(fd);
      if (open.ino !== stat.ino || open.dev !== stat.dev || open.nlink !== 1) throw new Error(`changed while copying: ${from}`);
      fs.writeFileSync(to, fs.readFileSync(fd), { flag: 'wx', mode: 0o400 });
    } finally { fs.closeSync(fd); }
  };
  walk(source, target);
  return fs.realpathSync(target);
}

/** Run before starting and before every operation. A StopSession error ends the session. */
function checkpoint(dir) {
  assertNoManagedConfig();
  assertNoLinks(dir);
}

/** Managed settings outrank this configuration and could loosen it, so practice refuses to start beside them. */
function assertNoManagedConfig() {
  const places = {
    linux: ['/etc/opencode'],
    darwin: ['/Library/Application Support/opencode', '/Library/Managed Preferences/ai.opencode.managed.plist'],
    win32: [path.join(process.env.ProgramData || 'C:\\ProgramData', 'opencode')], // the registry policy key is not checked
  }[process.platform] || [];
  for (const p of places) {
    try { fs.lstatSync(p); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue;
      throw Object.assign(new StopSession('managed OpenCode settings could not be checked'), { code: 'managed_settings' });
    }
    throw Object.assign(new StopSession('managed OpenCode settings are present'), { code: 'managed_settings' });
  }
}

module.exports = { StopSession, ToolRefusal, OPERATIONS, WRITE_OPERATIONS, INSTRUCTIONS, writeProfile, snapshot, checkpoint, TOOLS, KEY_VARIABLES, policy, globalConfig, environment, assertNoLinks, assertNoManagedConfig };
