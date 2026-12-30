'use strict';

// The NITM setup plugin choice (--setup-plugin project|global|none) for OpenCode, Claude Code and Codex.
// Each host is inspected and changed only through its own CLI (OpenCode has no project scope, so its project
// entry is edited in the project's config). One preview, apply and read-back path serves all three.
// The project's .nitm/toolkit.json may be committed, so it records only project registrations. State for all
// of a user's projects is always read from the tool itself, and is never removed here.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { findOnPath: resolveBin, hostCommand } = require('./host-command.js');
const { parseJsonc } = require('./v7-setup.js');

const CHOICES = ['project', 'global', 'none'];
const PACKAGE = 'nitm-ai-assisted-dev-toolkit';
const REPOSITORY = 'ninjasitm/ai-assisted-dev-toolkit';
const MARKET = 'nitm-tools';
const PLUGIN = `nitm-setup@${MARKET}`;
// In order of preference: where a new project entry goes.
const PROJECT_CONFIGS = ['.opencode/opencode.jsonc', '.opencode/opencode.json', 'opencode.jsonc', 'opencode.json'];
// In the order `opencode plugin add` picks the global file it edits.
const GLOBAL_CONFIGS = ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'];
const EXACT = /^nitm-ai-assisted-dev-toolkit@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const REGISTRY = /^nitm-ai-assisted-dev-toolkit(?:@[^\s/:#]*)?$/;
const MAX_CONFIG = 1 << 20;
const CLAUDE_SETTINGS = '.claude/settings.json';
const CLAUDE_LOCAL_SETTINGS = '.claude/settings.local.json';
// A spec that is not a registry spec is this package's own folder, used when the version is not on npm.
const isFolder = (spec) => !REGISTRY.test(spec);

const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');

// ---- OpenCode configuration text ----

const pairsOf = (node, key) => node.pairs.filter(([name]) => name === key).map(([, value]) => value);

// Where this installer records the folder entry it wrote for a version that is not on npm. Kept with the user,
// never in the project: a local path means nothing elsewhere and the project's record may be committed.
// One entry per project and host: OpenCode's folder entry, or what was added to Claude Code.
const localRecord = () => path.join(os.homedir(), '.local', 'state', PACKAGE, 'local-plugin.json');
// A record that can't be understood is refused and kept: treating it as empty would overwrite it.
const plain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
function localRecords() {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(localRecord(), 'utf8'));
  } catch (ex) {
    if (ex.code === 'ENOENT') return {};
  }
  if (plain(value) && Object.values(value).every(plain)) return value;
  throw new Error(`${localRecord()} can't be read; it records what this installer added. Fix or move it, then run again`);
}
const readLocal = (cwd, host) => localRecords()[realpath(cwd)]?.[host];
function recordLocal(cwd, host, entry) {
  const records = localRecords();
  const project = records[realpath(cwd)] || {};
  if (entry) project[host] = entry;
  else if (!delete project[host]) return;
  if (Object.keys(project).length) records[realpath(cwd)] = project;
  else delete records[realpath(cwd)];
  fs.mkdirSync(path.dirname(localRecord()), { recursive: true, mode: 0o700 });
  fs.writeFileSync(localRecord(), JSON.stringify(records, null, 2) + '\n', { mode: 0o600 });
}

// 'exact' is the form this installer writes; 'local' is the folder entry it recorded writing; 'registry' is another
// plain registry spec of this package; 'foreign' is anything else that loads this package (options, a path, a Git
// or URL source, an alias).
function classifyEntry(node, local) {
  let spec = node;
  let options = false;
  if (node.kind === 'object') {
    spec = pairsOf(node, 'package')[0];
    options = pairsOf(node, 'options').length > 0;
  } else if (node.kind === 'array') spec = node.items[0];
  if (!spec || spec.kind !== 'string' || spec.value.startsWith('-')) return null;
  const value = spec.value;
  if (local && value === local && node.kind === 'string') return { kind: 'local', spec: value };
  if (REGISTRY.test(value)) {
    if (options || node.kind === 'array') return { kind: 'foreign', spec: value };
    return { kind: node.kind === 'string' && EXACT.test(value) ? 'exact' : 'registry', spec: value };
  }
  const last = value.split(/[?#]/)[0].replace(/\/+$/, '').split(/[\\/:]/).pop().replace(/\.git$/i, '').replace(/@[^@]*$/, '');
  if (last === PACKAGE || last === 'ai-assisted-dev-toolkit' || value.includes(`npm:${PACKAGE}`)) return { kind: 'foreign', spec: null };
  return null;
}

// { entries, plugins, root } for one config text, or { problem } when it cannot be read or edited safely.
function readConfigText(text, local) {
  if (text.length > MAX_CONFIG) return { problem: 'too large to check' };
  let root;
  try { root = parseJsonc(text); } catch (_) { return { problem: 'not valid JSONC' }; }
  if (root.kind !== 'object') return { problem: 'not a JSON object' };
  const plugins = pairsOf(root, 'plugins');
  if (plugins.length > 1 || (plugins[0] && plugins[0].kind !== 'array')) return { problem: '"plugins" is not one list' };
  const legacy = pairsOf(root, 'plugin').flatMap((node) => (node.kind === 'array' ? node.items : [node]));
  const entries = [...(plugins[0] ? plugins[0].items : []), ...legacy].map((node) => {
    const found = classifyEntry(node, local);
    return found && { ...found, node };
  }).filter(Boolean);
  return { root, plugins: plugins[0] || null, entries, legacy: legacy.length > 0 };
}

// Inserts the spec, or replaces this package's registry or recorded folder entry. Every other byte is kept.
function addEntry(text, spec, local) {
  const config = readConfigText(text, local);
  if (config.problem) throw new Error(config.problem);
  const literal = JSON.stringify(spec);
  const current = config.entries.find((e) => e.kind !== 'foreign');
  if (current) {
    const node = current.node.kind === 'object' ? pairsOf(current.node, 'package')[0] : current.node;
    return text.slice(0, node.start) + literal + text.slice(node.end);
  }
  if (config.legacy && !config.plugins) throw new Error('it uses the V1 "plugin" key');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const unit = (/\n([ \t]+)\S/.exec(text) || [null, '  '])[1];
  const array = config.plugins;
  if (!array) {
    const at = config.root.start + 1;
    const comma = config.root.pairs.length ? ',' : '';
    const tail = /^[ \t]*[\r\n]/.test(text.slice(at)) ? '' : eol;
    return `${text.slice(0, at)}${eol}${unit}"plugins": [${literal}]${comma}${tail}${text.slice(at)}`;
  }
  const at = array.start + 1;
  const inside = text.slice(at, array.end - 1);
  let insert = literal + (array.items.length ? ', ' : '');
  if (inside.includes('\n')) {
    const close = /\n([ \t]*)$/.exec(inside);
    const first = /\n([ \t]+)\S/.exec(inside);
    const indent = first ? first[1] : (close ? close[1] : '') + unit;
    insert = eol + indent + literal + (array.items.length ? ',' : '');
  }
  return text.slice(0, at) + insert + text.slice(at);
}

// The inverse of addEntry for the entry this installer writes. Every edit is located from the parsed top-level
// list, never by searching the document.
function removeEntry(text, local) {
  const config = readConfigText(text, local);
  if (config.problem) throw new Error(config.problem);
  const found = config.entries.find((e) => e.kind === 'exact' || e.kind === 'local');
  if (!found) return text;
  const list = config.plugins;
  // The whole `"plugins"` line addEntry wrote into a config that had none.
  const line = list && /\r?\n[ \t]*"plugins": $/.exec(text.slice(0, list.start));
  if (line && text.slice(list.start, list.end) === `[${JSON.stringify(found.spec)}]`) {
    return removeEntry(text.slice(0, line.index) + text.slice(list.end + (text[list.end] === ',' ? 1 : 0)), local);
  }
  let from = found.node.start;
  let to = found.node.end;
  const comma = /^[ \t\r\n]*,/.exec(text.slice(to));
  if (comma) to += comma[0].length + /^[ \t]*/.exec(text.slice(to + comma[0].length))[0].length;
  else {
    const before = /,[ \t\r\n]*$/.exec(text.slice(0, from));
    // A comma at the end of a comment is not the separator; a trailing comma is valid JSONC, so it stays.
    if (before && !/\/\/[^\n]*$/.test(text.slice(0, before.index))) from = before.index;
  }
  if (/^[\r\n]/.test(text.slice(to))) from = text.slice(0, from).replace(/[ \t\r\n]+$/, '').length;
  const next = text.slice(0, from) + text.slice(to);
  if (readConfigText(next).problem) throw new Error('the entry cannot be removed without breaking the file; remove it yourself');
  return removeEntry(next, local);
}

// Patch and doctor: a project config that holds only our entry on top of toolkit content is still toolkit content.
// Returns null unless `current` has our entry. `stripped` is the hash without it; `withEntry` adds it to a template.
function keptEntry(key, current, template) {
  if (!PROJECT_CONFIGS.includes(key)) return null;
  try {
    const text = current.toString('utf8');
    const found = readConfigText(text).entries;
    const own = found && found.find((e) => e.kind === 'exact');
    if (!own) return null;
    const stripped = removeEntry(text);
    return {
      stripped: sha(Buffer.from(stripped)),
      exact: Buffer.from(addEntry(stripped, own.spec)).equals(current),
      withEntry: template ? Buffer.from(addEntry(template.toString('utf8'), own.spec)) : null,
    };
  } catch (_) {
    return null;
  }
}

// ---- Binaries and commands ----

function action(args) {
  if (args[0] === '--version') return '--version';
  if (args[0] === 'plugin') {
    if (args[1] === 'marketplace' && args[2] === 'list') return 'plugin marketplace list --json';
    if (args[1] === 'marketplace' && args[2] === 'add') return 'plugin marketplace add';
    if (args[1] === 'list') return 'plugin list --json';
    if (args[1] === 'add') return 'plugin add';
    if (args[1] === 'remove') return 'plugin remove';
    if (args[1] === 'install') return 'plugin install';
    if (args[1] === 'uninstall') return 'plugin uninstall';
  }
  return 'setup plugin command';
}

function run(bin, args, cwd, timeout, project = cwd) {
  let r;
  try {
    r = spawnSync(...hostCommand(bin, args, {
      cwd, encoding: 'utf8', timeout, killSignal: 'SIGKILL', shell: false,
      stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20,
    }, process.platform, project));
  } catch (_) {
    r = {};
  }
  if (!r.error && r.status === 0) return r.stdout;
  const why = r.error?.code === 'ETIMEDOUT' ? 'timed out'
    : Number.isInteger(r.status) ? `exit ${r.status}` : 'could not run to completion';
  throw new Error(`${path.basename(bin)} ${action(args)} failed (${why}). Run the host command by hand for details; for changes see the --dry-run preview`);
}

function runJson(bin, args, cwd, project = cwd) {
  const out = run(bin, args, cwd, 60000, project);
  try { return JSON.parse(out); } catch (_) { throw new Error(`${path.basename(bin)} ${action(args)} returned no JSON; run the host command by hand for details`); }
}

// ---- Hosts ----

const globalDir = (env = process.env) => env.OPENCODE_CONFIG_DIR
  || path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode');

// The file a path really names, also when the file itself does not exist yet. Global config is often a symlink
// into a dotfiles repository: that is followed, shown in the preview and bound to the review.
function resolved(file) {
  try { return fs.realpathSync(file); } catch (_) {
    const dir = path.dirname(file);
    return dir === file ? file : path.join(resolved(dir), path.basename(file));
  }
}

// The one check of a config file a step would write, for every host and both scopes. A global file may be a
// symlink, bound by its real path; a project file must be an ordinary file inside the project. Either way the
// content is bound, and a file that is not there is a state of its own (sha256 null).
function fileState(ctx, scope, file) {
  if (scope === 'project') {
    const st = ctx.pathState(ctx.cwd, file);
    if (st.kind === 'unsafe') return { problem: st.reason };
    return st.kind === 'file' && st.nlink > 1 ? { problem: 'hard-linked' } : { sha256: st.sha256 || null };
  }
  const real = resolved(file);
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { real, problem: 'not a regular file' };
    if (st.nlink > 1) return { real, problem: 'hard-linked' };
    const bytes = fs.readFileSync(file);
    return { real, sha256: sha(bytes), bytes };
  } catch (ex) {
    if (ex.code !== 'ENOENT' && ex.code !== 'ENOTDIR') return { real, problem: ex.code || 'unreadable' };
    try { fs.lstatSync(file); } catch (_) { return { real, sha256: null }; }
    return { real, problem: 'a dangling symbolic link' };
  }
}

function readGlobalConfigs() {
  return GLOBAL_CONFIGS.map((name) => {
    const file = path.join(globalDir(), name);
    const { real, sha256, bytes, problem } = fileState(null, 'global', file);
    if (problem) return { file, real, problem, entries: [] };
    if (sha256 === null) return null;
    const config = readConfigText(bytes.toString('utf8'));
    return { file, real, bytes, sha256, problem: config.problem, entries: config.entries || [] };
  }).filter(Boolean);
}

function readProjectConfigs(ctx) {
  const local = readLocal(ctx.cwd, 'opencode');
  return PROJECT_CONFIGS.map((key) => {
    const st = ctx.pathState(ctx.cwd, key);
    if (st.kind === 'missing') return null;
    if (st.kind === 'unsafe') return { key, problem: st.reason, entries: [] };
    const config = readConfigText(st.buf.toString('utf8'), local);
    return {
      key, st, sha256: st.sha256, entries: config.entries || [],
      problem: config.problem || (st.nlink > 1 ? 'hard-linked' : undefined),
    };
  }).filter(Boolean);
}

const EMPTY = () => ({ present: false, current: false, label: null });

// One scope of an OpenCode config set. `target` is the file a change goes to.
function opencodeScope(files, spec, target) {
  const all = files.flatMap((f) => f.entries.map((e) => ({ ...e, file: f.file || f.key })));
  const bad = files.find((f) => f.problem);
  const state = {
    present: all.length > 0,
    current: all.length === 1 && all[0].spec === spec,
    label: all.map((e) => e.spec || '[non-registry entry]').join(', ') || null,
    files: files.map((f) => [f.file || f.key, f.sha256 || f.problem]),
    real: files.map((f) => f.real || null),
    entry: all[0] ? all[0].spec : null,
    ours: all.length === 1 && ['exact', 'local'].includes(all[0].kind),
  };
  if (bad) state.blocked = state.unknown = `${bad.file || bad.key} cannot be checked (${bad.problem})`;
  else if (all.length > 1) state.blocked = `this package is configured ${all.length} times (${state.label}); keep one`;
  else if (all[0] && all[0].kind === 'foreign') state.blocked = `${all[0].file} has an entry with options or a non-registry source that this installer did not write`;
  else if (all[0] && target && all[0].file !== target) state.blocked = `the entry is in ${all[0].file}, but the change would go to ${target}; move or remove it yourself`;
  state.removable = state.ours && !state.blocked;
  return state;
}

function inspectOpencode(ctx) {
  const global = readGlobalConfigs();
  const project = readProjectConfigs(ctx);
  const globalFile = global.length ? global[0].file : path.join(globalDir(), GLOBAL_CONFIGS[0]);
  const holder = project.find((f) => f.entries.length);
  const projectFile = ctx.target || (holder || project[0] || { key: PROJECT_CONFIGS[0] }).key;
  return {
    global: opencodeScope(global, ctx.spec, globalFile),
    project: opencodeScope(project, ctx.spec),
    globalFile, projectFile,
  };
}

const sameRepo = (source) => String(source || '').toLowerCase()
  .replace(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/, '')
  .replace(/\.git$/, '') === REPOSITORY;

const resolveReal = process.platform === 'win32' ? fs.realpathSync.native : fs.realpathSync;
const realpath = (p) => { try { return resolveReal(p); } catch (_) { return null; } };
const sameFolder = (a, b) => Boolean(a && b) && (realpath(a) || path.resolve(a)) === (realpath(b) || path.resolve(b));
function recordedFolder(cwd, folder) {
  // A bad optional plugin record must not suppress the bootstrap handoff.
  try {
    const saved = localRecords()[realpath(cwd)];
    return [saved?.opencode, saved?.claude?.folder].some((entry) => typeof entry === 'string' && path.isAbsolute(entry) && sameFolder(entry, folder));
  } catch (_) { return false; }
}
// The one test of whether Claude Code's marketplace is what this installer added: its source now is the folder
// that was recorded. A record alone, or a matching name, proves nothing.
const ourFolderMarket = (record, market) => Boolean(record) && market?.source === 'directory' && sameFolder(market.path, record.folder);

function inspectClaude(ctx) {
  const markets = runJson(ctx.bin, ['plugin', 'marketplace', 'list', '--json'], ctx.cwd);
  const plugins = runJson(ctx.bin, ['plugin', 'list', '--json'], ctx.cwd);
  if (!Array.isArray(markets) || !Array.isArray(plugins)) throw new Error('claude returned an unexpected list format');
  const market = markets.find((m) => m.name === MARKET);
  const mine = plugins.filter((p) => p.id === PLUGIN);
  const checkout = realpath(ctx.cwd);
  const here = (p) => checkout && p.projectPath && realpath(p.projectPath) === checkout;
  const scope = (found) => {
    if (!found.length) return EMPTY();
    const label = found.map((p) => `${PLUGIN} ${p.version || ''}${p.enabled === false ? ' (disabled)' : ''} [${p.scope}]`).join(', ');
    return { present: true, current: true, label };
  };
  const state = { global: scope(mine.filter((p) => p.scope === 'user')), project: scope(mine.filter((p) => ['project', 'local'].includes(p.scope) && here(p))) };
  // Hooks run from Claude Code's own copy, which can be older than this toolkit.
  const active = mine.filter((p) => p.enabled !== false && (p.scope === 'user' || here(p)));
  state.hooks = !active.length ? 'the setup plugin is not registered here'
    : active.some((p) => p.errors?.length) ? 'Claude Code reports a problem with the setup plugin; see `claude plugin list`'
      : !active.every((p) => typeof p.installPath === 'string') ? null
        : active.some((p) => fs.existsSync(path.join(p.installPath, 'hooks', 'claude.json'))) ? true
          : `the installed setup plugin has no hooks yet; update it with: claude plugin update ${PLUGIN} --scope ${active[0].scope}`;
  state.global.removable = state.global.present;
  // A local-scope install is the user's own unless it comes from the folder this installer recorded adding.
  const record = readLocal(ctx.cwd, 'claude');
  const added = ourFolderMarket(record, market);
  const ourInstall = (p) => p.id === PLUGIN && p.scope === 'local' && here(p);
  const local = added && plugins.some(ourInstall);
  // With a record, only what matches its source and scope is ours; a project-scope install made since is the user's.
  state.project.removable = record ? local : mine.some((p) => p.scope === 'project' && here(p));
  if (state.project.present) state.project.current = local === isFolder(ctx.spec);
  if (local) {
    state.project.local = true;
    // The marketplace goes too only if this installer added it and nothing else was installed from it.
    state.project.dropMarket = record.market && plugins.every((p) => !String(p.id).endsWith(`@${MARKET}`) || ourInstall(p));
  }
  const ours = added || (isFolder(ctx.spec) ? market?.source === 'directory' && sameFolder(market.path, ctx.spec)
    : market?.source === 'github' && sameRepo(market.repo));
  if (market && !ours) state.blocked = `a different marketplace named ${MARKET} is already configured`;
  state.market = Boolean(market);
  return state;
}

function inspectCodex(ctx) {
  const markets = runJson(ctx.bin, ['plugin', 'marketplace', 'list', '--json'], os.homedir(), ctx.cwd);
  if (!markets || !Array.isArray(markets.marketplaces)) throw new Error('codex returned an unexpected list format');
  const market = markets.marketplaces.find((m) => m.name === MARKET);
  const state = { global: EMPTY(), project: EMPTY() };
  if (!market) return state;
  if (!market.marketplaceSource || !sameRepo(market.marketplaceSource.source)) {
    state.blocked = `a different marketplace named ${MARKET} is already configured`;
    return state;
  }
  const list = runJson(ctx.bin, ['plugin', 'list', '--json', '--marketplace', MARKET], os.homedir(), ctx.cwd);
  if (!list || !Array.isArray(list.installed)) throw new Error('codex returned an unexpected list format');
  const found = list.installed.find((p) => p.pluginId === PLUGIN);
  if (found) {
    state.global = { present: true, current: true, removable: true, label: `${PLUGIN} ${found.version || ''}${found.enabled === false ? ' (disabled)' : ''}` };
  }
  return state;
}

const HOSTS = {
  opencode: {
    name: 'OpenCode', scopes: ['project', 'global'],
    detect(bin, project) {
      const out = run(bin, ['--version'], os.homedir(), 10000, project).trim();
      const version = /^(?:opencode\s+)?v?(\d+)\.\d+\.\d+(?:[-+][\w.-]+)?$/.exec(out);
      if (!version || Number(version[1]) < 2) throw new Error('OpenCode V2 or later is required');
    },
    inspect: inspectOpencode,
    add: (scope, spec) => (scope === 'global' ? [['plugin', 'add', spec]] : null),
    remove: (scope, state) => (scope === 'global' ? [['plugin', 'remove', state.global.entry]] : null),
    affects: (scope, state) => (scope === 'global' ? state.globalFile : state.projectFile),
    note: (spec) => isFolder(spec) ? "Loads this package's own folder on this computer; don't commit the OpenCode entry."
      : 'OpenCode downloads the package (about 22 MB) with install scripts disabled and runs only its plugin entry.',
  },
  claude: {
    name: 'Claude Code', scopes: ['project', 'global'],
    inspect: inspectClaude,
    // A folder only works on this computer, so it goes in the scope that is not committed.
    add: (scope, spec) => {
      const [source, flag] = scope === 'global' ? [REPOSITORY, 'user'] : isFolder(spec) ? [spec, 'local'] : [REPOSITORY, 'project'];
      return [['plugin', 'marketplace', 'add', source, '--scope', flag], ['plugin', 'install', PLUGIN, '--scope', flag]];
    },
    remove: (scope, state) => {
      if (scope === 'global') return [['plugin', 'uninstall', PLUGIN, '--scope', 'user']];
      if (!state.project.local) return [['plugin', 'uninstall', PLUGIN, '--scope', 'project']];
      return [['plugin', 'uninstall', PLUGIN, '--scope', 'local'],
        ...(state.project.dropMarket ? [['plugin', 'marketplace', 'remove', MARKET, '--scope', 'local']] : [])];
    },
    affects: (scope, state, local) => (scope === 'global'
      ? path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json')
      : local ? CLAUDE_LOCAL_SETTINGS : CLAUDE_SETTINGS),
    note: (spec) => (isFolder(spec)
      ? "Loads straight from this package's own folder, so it works only on this computer, while that folder stays; recorded in .claude/settings.local.json, which is not for committing."
      : 'Installs from the GitHub default branch: available only after merge to main, and its version may differ from this installer.'),
  },
  codex: {
    name: 'Codex', scopes: ['global'],
    inspect: inspectCodex,
    add: () => [['plugin', 'marketplace', 'add', REPOSITORY], ['plugin', 'add', PLUGIN]],
    remove: () => [['plugin', 'remove', PLUGIN]],
    affects: () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml'),
    note: () => 'Installs from the GitHub default branch: available only after merge to main, and its version may differ from this installer.',
  },
};

const CODEX_GLOBAL = `codex plugin marketplace add ${REPOSITORY} && codex plugin add ${PLUGIN}`;
const MEANING = {
  project: 'registers the setup skill and runtime hooks for this project',
  global: 'registers the setup skill and runtime hooks for all your projects; this is not --mode global',
  none: 'removes only what this project added',
};

// The command a user runs to remove their own registration for all their projects.
const removeOwn = (id, state) => HOSTS[id].remove('global', state).map((args) => [id, ...args].join(' ')).join(' && ');

// ---- Plan ----

// Every step, add or remove, is planned only against a file that is safe to write, and records what that file
// held when it was reviewed.
function planHost(id, ctx, choice, recorded) {
  const item = chooseSteps(id, ctx, choice, recorded);
  for (const step of item.steps) {
    const { bytes, problem, ...target } = fileState(ctx, step.scope, step.affects);
    if (problem) return { ...item, status: 'blocked', reason: `${step.affects} cannot be changed safely: ${problem}`, steps: [] };
    step.target = target;
  }
  return item;
}

function chooseSteps(id, ctx, choice, recorded) {
  const host = HOSTS[id];
  const item = { id, name: host.name, status: 'ready', notes: [], steps: [] };
  item.bin = resolveBin(id, ctx.cwd);
  if (!item.bin) return { ...item, status: 'absent', reason: `${id} is not on PATH outside this project` };
  let state;
  try {
    if (host.detect) host.detect(item.bin, ctx.cwd);
    state = host.inspect({ ...ctx, bin: item.bin });
  } catch (ex) {
    return { ...item, status: 'unavailable', reason: ex.message };
  }
  item.state = state;
  item.recorded = recorded;
  const step = (action, scope) => {
    const commands = action === 'add' ? host.add(scope, ctx.spec) : host.remove(scope, state);
    const local = action === 'add' ? isFolder(ctx.spec) : Boolean(state.project.local);
    item.steps.push({ action, scope, commands, affects: host.affects(scope, state, local) });
  };
  const blocked = (reason) => ({ ...item, status: 'blocked', reason, steps: [] });
  // A registration for all your projects may be your own, so it is only reported, with the command.
  const leftGlobal = () => `Left in place: registered for all your projects (${state.global.label}). This toolkit does not remove it; to remove it yourself: ${removeOwn(id, state)}`;
  // Unreadable means unknown, never "not registered": nothing is removed or forgotten.
  if (choice === 'none' && state.project.unknown) return blocked(state.project.unknown);
  if (choice === 'none') {
    if (state.global.unknown) item.notes.push(`Registration for all your projects: ${state.global.unknown}.`);
    if (state.project.present) {
      if (recorded && state.project.removable && !state.blocked) step('remove', 'project');
      else item.notes.push(`Left in place (not added by this project, or changed since): project ${state.project.label}.`);
    }
    if (state.global.present) item.notes.push(leftGlobal());
    return item;
  }
  if (state.blocked) return blocked(state.blocked);
  // A project entry could duplicate one that cannot be seen, so this stops the whole run.
  if (choice === 'project' && state.global.unknown) {
    throw new Error(`Setup plugin: ${state.global.unknown}, so it is unknown whether the plugin is already registered for all your projects. Fix or move that file, then run again. Nothing was written.`);
  }
  const supported = host.scopes.includes(choice);
  if (supported && state[choice].blocked) {
    const line = id === 'opencode' && choice === 'project' ? ` Nothing was changed; add this yourself: "plugins": [${JSON.stringify(ctx.spec)}]` : '';
    return blocked(state[choice].blocked + '.' + line);
  }
  if (id === 'opencode' && choice === 'project' && isFolder(ctx.spec) && state.project.present
      && !state.project.current && state.project.entry !== readLocal(ctx.cwd, 'opencode')) {
    return blocked('A different user OpenCode entry is already present; leave it in place or remove it yourself');
  }
  if (choice === 'project' && state.global.present) {
    if (supported) return blocked(`already registered for all your projects (${state.global.label}). Keep that, or remove it yourself first: ${removeOwn(id, state)}`);
    item.notes.push(leftGlobal());
  }
  if (choice === 'global' && (state.project.present || (state.project.blocked && recorded))) {
    if (!(recorded && state.project.removable)) return blocked(`already registered in this project (${state.project.label}), not by this toolkit; remove it yourself or choose project`);
    step('remove', 'project');
    item.notes.push('The project registration is removed; teammates lose it too once that is committed.');
  }
  if (!supported) {
    item.status = 'skipped';
    item.notes.push(`Codex has no project scope (its project config only turns an installed plugin on or off). For all your projects: ${CODEX_GLOBAL}`);
    return item;
  }
  // Claude Code holds one source per install, so ours is removed before the other source is added.
  if (id === 'claude' && choice === 'project' && state.project.present && !state.project.current && state.project.removable) {
    step('remove', 'project');
    step('add', 'project');
  } else if (!state[choice].present || (id === 'opencode' && !state[choice].current)) step('add', choice);
  else item.notes.push(`Already registered: ${state[choice].label}.`);
  return item;
}

// The hosts this project registered the plugin in, for this project.
const recordedHosts = (saved) => (saved && Array.isArray(saved.setupPluginHosts) ? saved.setupPluginHosts : []);

// Read-only. `selected` lists the harnesses this project uses; `ctx` is { cwd, spec, pathState, saved }.
function plan(ctx, choice, selected) {
  const recorded = recordedHosts(ctx.saved);
  const ids = Object.keys(HOSTS).filter((id) => selected.includes(id) || (choice === 'none' && recorded.includes(id)));
  if (choice !== 'none' && !ids.length) throw new Error('--setup-plugin needs OpenCode, Claude Code or Codex among the selected harnesses. Nothing was written.');
  const hosts = ids.map((id) => planHost(id, ctx, choice, recorded.includes(id)));
  // When something is blocked and nothing else can be done, stop before setup writes anything.
  const usable = (h) => (choice === 'none' ? h.steps.length > 0 : !['absent', 'unavailable', 'blocked'].includes(h.status));
  if (!hosts.some(usable) && (choice !== 'none' || hosts.some((h) => h.status === 'blocked'))) {
    const why = hosts.filter((h) => h.reason).map((h) => `  - ${h.name}: ${h.reason}`).join('\n');
    throw new Error(`The setup plugin cannot be ${choice === 'none' ? 'removed' : 'registered'}. Nothing was written.\n${why}`);
  }
  const needsReview = hosts.some((h) => h.steps.length > 0);
  const token = sha(JSON.stringify({
    schema: 'nitm-setup-plugin/1', choice, spec: ctx.spec, checkout: fs.realpathSync(ctx.cwd),
    hosts: hosts.map(({ id, bin, status, reason, steps, state }) => ({ id, bin, status, reason, steps, state })),
  }));
  return { choice, spec: ctx.spec, hosts, needsReview, token };
}

// Whether Claude Code has the hooks' files for this project, in words. Only Claude
// Code itself can say that it loaded them.
function claudeHooks(ctx) {
  const bin = resolveBin('claude', ctx.cwd);
  if (!bin) return { text: 'could not check (CLI not found)' };
  try {
    const { hooks } = inspectClaude({ ...ctx, bin });
    return hooks === true ? { present: true, text: 'plugin registered; hooks present (restart Claude Code and open /hooks to see them loaded)' } : hooks ? { present: false, text: `not present: ${hooks}` } : { text: 'could not check' };
  } catch (ex) { return { text: `could not check (${ex.message})` }; }
}

function describe(planned, log) {
  log(`Setup plugin (${planned.choice}: ${MEANING[planned.choice]}):`);
  for (const host of planned.hosts) {
    if (host.reason) log(`  ${host.name}: ${host.status}: ${host.reason}`);
    for (const step of host.steps) {
      const wide = step.scope === 'global' ? '; affects every project of this user' : '';
      const real = step.target.real;
      const target = real && real !== step.affects ? `${step.affects} -> ${real}` : step.affects;
      if (step.commands) for (const args of step.commands) log(`  ${host.name}: run ${[host.bin, ...args].join(' ')}  (changes ${target}${wide})`);
      else {
        const old = step.action === 'add' && host.id === 'opencode' && host.state[step.scope].present && host.state[step.scope].entry;
        log(`  ${host.name}: ${old ? `replace ${old} with` : step.action} ${planned.spec} in ${step.affects}${isFolder(planned.spec) ? '.' : '; teammates load it too if the file is committed.'}`);
      }
      if (step.action === 'add') log(`  ${host.name}: ${HOSTS[host.id].note(planned.spec)}`);
    }
    host.notes.forEach((note) => log(`  ${host.name}: ${note}`));
    if (!host.reason && !host.steps.length && !host.notes.length) log(`  ${host.name}: nothing to change.`);
  }
}

// The project files the planned steps would write; `action` narrows it to adds or removals.
const projectWrites = (planned, action) => planned.hosts.flatMap((host) => host.steps
  .filter((s) => s.scope === 'project' && (!action || s.action === action)).map((s) => s.affects));

// ---- Apply ----

// A private copy of each global OpenCode config before OpenCode rewrites it (it may hold keys).
function backupGlobal() {
  const dir = path.join(os.homedir(), '.local', 'state', PACKAGE, 'plugin-backups');
  for (const config of readGlobalConfigs()) {
    if (!config.bytes) continue;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${path.basename(config.file)}.${config.sha256}`);
    try { fs.writeFileSync(file, config.bytes, { flag: 'wx', mode: 0o600 }); } catch (ex) {
      if (ex.code !== 'EEXIST' || !fs.readFileSync(file).equals(config.bytes)) throw ex;
    }
  }
}

function editProject(ctx, action, file) {
  const st = ctx.pathState(ctx.cwd, file);
  if (fileState(ctx, 'project', file).problem) throw new Error(`${file} cannot be edited safely`);
  const text = st.kind === 'file' ? st.buf.toString('utf8') : '{}\n';
  const local = readLocal(ctx.cwd, 'opencode');
  const folder = !REGISTRY.test(ctx.spec);
  const next = action === 'add' ? addEntry(text, ctx.spec, local) : removeEntry(text, local);
  // Recorded before the write, so an interrupted run can still remove what it added.
  if (action === 'add' && folder) recordLocal(ctx.cwd, 'opencode', ctx.spec);
  if (next !== text) ctx.write(file, Buffer.from(next), st);
  if (action === 'remove' || !folder) recordLocal(ctx.cwd, 'opencode', null);
}

// Project files must be as reviewed, or hold exactly what this setup run wrote (`ctx.wrote`: path → sha256).
function assertProjectUnchanged(ctx, reviewed, now) {
  const was = new Map(reviewed.files || []);
  const is = new Map(now.files || []);
  const wrote = ctx.wrote || new Map();
  const drifted = [...new Set([...was.keys(), ...is.keys()])]
    .some((key) => (is.get(key) || null) !== (wrote.get(key) || was.get(key) || null));
  if (drifted) throw new Error('the project configuration changed after review; preview again');
}

function globalUnchanged(ctx, reviewed, now) {
  if (!ctx.globalWrote?.size || !reviewed.files || !now.files) return JSON.stringify(now) === JSON.stringify(reviewed);
  const { files: was, real: wasReal, ...oldState } = reviewed;
  const { files: is, real: isReal, ...newState } = now;
  if (JSON.stringify(oldState) !== JSON.stringify(newState)) return false;
  const expected = new Map(was.map(([file, sha], i) => [file, [sha, wasReal[i]]]));
  for (const [file, sha] of ctx.globalWrote) expected.set(file, [sha, file]);
  return expected.size === is.length && is.every(([file, sha], i) => {
    const match = expected.get(file);
    return match && sha === match[0] && isReal[i] === match[1];
  });
}

// What a half-finished registration leaves, and how to go on or back.
function progress(host, ran, pending) {
  if (!ran.length) return '';
  const line = (args) => [host.id, ...args].join(' ');
  const added = ran.find((args) => args[1] === 'marketplace' && args[2] === 'add');
  // Claude removes a marketplace from every scope unless one is named.
  const scope = added && added.includes('--scope') ? ` --scope ${added[added.indexOf('--scope') + 1]}` : '';
  return ` Completed: ${ran.map(line).join('; ')}. Not done: ${pending.map(line).join('; ')}.`
    + ' To retry, run this command again (it previews first).'
    + (added ? ` To undo: ${host.id} plugin marketplace remove ${MARKET}${scope} (skip this if you had that marketplace before; it also uninstalls its plugins).` : '');
}

// Runs the reviewed steps host by host and confirms each by reading the state back. One host failing leaves
// the others alone. Returns one result per host: { id, ok, message, record } where record says whether this
// project now owns a project registration (true, false to forget it, undefined to keep what was recorded).
function apply(ctx, planned) {
  return planned.hosts.map((host) => {
    const result = { id: host.id, name: host.name, ok: false, record: undefined };
    // A tool that is not installed is not a failure, but a registration this project recorded there stays.
    if (host.status === 'absent') return { ...result, ok: true, skipped: true, message: `not installed; skipped (${host.reason})` };
    if (host.status === 'unavailable' || host.status === 'blocked') return { ...result, message: `${host.status}: ${host.reason}` };
    const hostCtx = { ...ctx, bin: host.bin, target: host.state.projectFile };
    const read = () => HOSTS[host.id].inspect(hostCtx);
    const done = [];
    const ran = [];
    const commands = host.steps.flatMap((step) => step.commands || []);
    try {
      const assertTarget = (step) => {
        const { bytes, problem, ...target } = fileState(ctx, step.scope, step.affects);
        const written = step.scope === 'project' ? ctx.wrote : ctx.globalWrote;
        const expected = written?.has(step.affects)
          ? { ...step.target, sha256: written.get(step.affects) } : step.target;
        if (problem || JSON.stringify(target) !== JSON.stringify(expected)) {
          throw new Error(`${step.affects} changed after review${problem ? ` (${problem})` : ''}; preview again`);
        }
      };
      if (host.steps.length) {
        const now = read();
        if (!globalUnchanged(ctx, host.state.global, now.global)) {
          throw new Error('the configuration changed after review; preview again');
        }
        assertProjectUnchanged(ctx, host.state.project, now.project);
        // Claude Code keeps no files here to compare: who owns what must still be as shown.
        if (host.id === 'claude' && (now.blocked || JSON.stringify(now.project) !== JSON.stringify(host.state.project))) {
          throw new Error('the configuration changed after review; preview again');
        }
        // After the inspection: it runs the host's own CLI, which takes time and may touch these files.
        host.steps.forEach(assertTarget);
      }
      for (const step of host.steps) {
        assertTarget(step);
        // Recorded before the commands, so an interrupted run can still remove what it added.
        if (host.id === 'claude' && step.action === 'add' && step.scope === 'project' && isFolder(ctx.spec)) {
          recordLocal(ctx.cwd, 'claude', { folder: ctx.spec, market: !host.state.project.local && !host.state.market });
        }
        if (step.commands) {
          if (host.id === 'opencode') backupGlobal();
          const cwd = step.scope === 'project' ? ctx.cwd : os.homedir();
          for (const args of step.commands) {
            run(host.bin, args, cwd, args.includes('remove') || args.includes('uninstall') ? 120000 : 300000, ctx.cwd);
            ran.push(args);
          }
        } else editProject(ctx, step.action, step.affects);
        const after = read()[step.scope];
        if (step.action === 'add' ? !(after.present && after.current) : after.present) {
          throw new Error(`the ${step.scope} ${step.action} is not visible on read-back`);
        }
        // Removed, or replaced by a project-scope install of this installer: the folder record is done.
        if (host.id === 'claude' && step.scope === 'project' && (step.action === 'remove' || !isFolder(ctx.spec))) recordLocal(ctx.cwd, 'claude', null);
        // Ownership follows who registered it: moving the version of an entry that was there changes nothing.
        if (step.scope === 'project') result.record = step.action === 'remove' ? false : host.state.project.present ? undefined : true;
        done.push(`${step.action === 'add' ? 'registered' : 'removed'} (${step.scope})`);
      }
    } catch (ex) {
      let actual = '';
      try {
        const now = read();
        actual = ` Now: project ${now.project.label || 'none'}, global ${now.global.label || 'none'}.`;
      } catch (_) { actual = ' The current state could not be read.'; }
      const left = progress(host, ran, commands.slice(ran.length));
      return { ...result, message: `FAILED: ${ex.message}.${done.length ? ` Done before that: ${done.join(', ')}.` : ''}${left}${actual}` };
    }
    // A registration removed by hand is forgotten, so a later `none` cannot remove one the user adds again.
    if (result.record === undefined && host.recorded && !host.state.project.present) result.record = false;
    const skipped = host.status === 'skipped';
    return {
      ...result, ok: true, skipped, changed: done.length > 0,
      message: [...done, ...(done.length ? [] : [skipped ? 'skipped' : 'no change']), ...host.notes].join('; '),
    };
  });
}

// What to save in .nitm/toolkit.json after apply, or null to leave it alone. Only the project's own choice is
// kept: `global` is one user's choice, so it saves no choice.
function savedFields(saved, planned, results) {
  const records = new Set(recordedHosts(saved));
  for (const r of results) {
    if (r.record === false) records.delete(r.id);
    else if (r.record) records.add(r.id);
  }
  const failed = results.some((r) => !r.ok);
  const confirmed = planned.choice === 'none' ? !failed && results.every((r) => !(r.skipped && records.has(r.id))) : results.some((r) => r.ok && !r.skipped);
  let choice = saved ? saved.setupPlugin : undefined;
  if (confirmed) choice = planned.choice === 'global' ? undefined : planned.choice;
  const fields = { setupPlugin: choice, setupPluginHosts: records.size ? [...records].sort() : undefined };
  const before = { setupPlugin: saved ? saved.setupPlugin : undefined, setupPluginHosts: saved ? saved.setupPluginHosts : undefined };
  return JSON.stringify(fields) === JSON.stringify(before) ? null : fields;
}

// ---- Patch: the pinned version of an entry that is already there ----

const ownEntry = (text) => {
  const found = readConfigText(text).entries;
  return found && found.length === 1 && found[0].kind === 'exact' ? found[0] : null;
};

// The project config text with our older pin moved to `spec`, or null. `older` compares two specs.
function refreshEntry(text, spec, older) {
  const own = ownEntry(text);
  return own && older(own.spec, spec) ? addEntry(text, spec) : null;
}

// The line that tells a user how to update their own OpenCode entry for all projects, or null.
function globalUpdateHint(spec, older) {
  const entries = readGlobalConfigs().flatMap((config) => config.entries);
  const [entry] = entries;
  if (entries.length !== 1 || entry.kind !== 'exact' || !older(entry.spec, spec)) return null;
  return `Setup plugin for all your projects is ${entry.spec}. It is yours, so it is not changed; to update it, run: opencode plugin add ${spec}`;
}

// Doctor's one line, for the hosts this project selects or recorded.
function status(ctx, selected) {
  const saved = ctx.saved || {};
  const parts = [`saved ${saved.setupPlugin || 'unset'}`];
  for (const id of Object.keys(HOSTS).filter((h) => selected.includes(h) || recordedHosts(saved).includes(h))) {
    let state;
    try {
      const bin = id === 'opencode' ? null : resolveBin(id, ctx.cwd);
      if (id !== 'opencode' && !bin) { parts.push(`${HOSTS[id].name}: CLI not found`); continue; }
      state = HOSTS[id].inspect({ ...ctx, bin });
    } catch (ex) { parts.push(`${HOSTS[id].name}: could not check (${ex.message})`); continue; }
    const notes = [];
    if (state.project.present && state.global.present) notes.push('registered in both scopes');
    if (id === 'opencode') {
      for (const scope of ['project', 'global']) {
        if (state[scope].blocked) notes.push(state[scope].blocked);
        else if (state[scope].ours && isFolder(state[scope].entry) && sameFolder(state[scope].entry, path.join(__dirname, '..'))) notes.push(`${scope} loads this package's own folder, on this computer only`);
        else if (state[scope].present && !state[scope].current) notes.push(`${scope} differs from toolkit ${ctx.spec}`);
      }
    } else if (state.blocked) notes.push(state.blocked);
    parts.push(`${HOSTS[id].name}: project ${state.project.label || 'none'}, global ${state.global.label || 'none'}${notes.length ? ` (${notes.join('; ')})` : ''}`);
  }
  return `Setup plugin: ${parts.join('. ')}.`;
}

module.exports = { claudeHooks,
  CHOICES, PROJECT_CONFIGS, HOSTS, resolveBin, addEntry, removeEntry, keptEntry, plan, describe, apply, savedFields, status, removeOwn,
  recordedHosts, recordedFolder, refreshEntry, globalUpdateHint, projectWrites,
};
