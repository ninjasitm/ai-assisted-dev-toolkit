'use strict';

// The read-only calculation behind `doctor` and the app's setup check. It prints nothing, writes nothing,
// starts no process, imports nothing from the checked project and uses no network. The project is read
// through the bounded, link-refusing reader: what cannot be read safely is reported as unchecked.
// The rules stay where install and patch use them; this file only supplies how the project is read.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { findOnPath } = require('./host-command.js');
const crypto = require('crypto');
const { createReader } = require('./doctor-reader.js');
const relevance = require('./relevance.js');
// Lazy: cli.js loads this module from cmdDoctor.
const cli = () => require('./cli.js');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const toKey = (rel) => rel.split(path.sep).join('/');
const RETIRED_KEY = toKey(relevance.RETIRED_FILE);
const CONFIG_KEY = '.nitm/toolkit.json';
const MANIFEST_KEY = '.nitm/manifest.json';
const GIT_CONFIG_LIMIT = 1 << 18;
// Bounds on everything one calculation reads; beyond them a path is not checked.
const MAX_FILES = 6000;
const MAX_BYTES = 32 << 20;
const MAX_LIST = 2000; // the contract's
const VERSION_RE = /^\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z.-]{1,64})?(\+[0-9A-Za-z.-]{1,64})?$/;

// Prompts take these run-time inputs; outside prompts, recognize only known
// example lines. Project values on mixed lines still need filling.
const runtimeNames = require('./global-inventory.json').runtimePlaceholders;
const legacyDocumentationExamples = ['{{LICENSE_TYPE}}', ' * {{COMPONENT_NAME}}', '# ADR-001: {{DECISION_TITLE}}'];
const exampleNames = {
  '.claude/prompt-snippets/assign-tasks.md': 'APP_NAME',
  '.claude/prompt-snippets/implement-feature.md': 'APP_NAME SCOPE DESCRIPTION',
  '.claude/prompt-snippets/implement-fixes.md': 'SCOPE FIX_DESCRIPTION',
  '.claude/prompt-snippets/plan.md': 'APP_NAME',
  '.claude/prompt-snippets/playwright-test.md': 'TEST_DESCRIPTION',
  '.claude/prompt-snippets/specify.md': 'APP_NAME',
  '.claude/prompt-snippets/tasks.md': 'APP_NAME',
  '.claude/prompt-snippets/create-skill.md': 'PROJECT_TEAM',
  '.claude/rules-snippets/documentation.md': 'APP_NAME PACKAGE_NAME FIX_NAME NNNN DECISION_TITLE',
  '.claude/rules-snippets/documentation-reference.md': 'VERSION',
  '.claude/rules-snippets/workflows.md': 'PACKAGE_NAME',
  '.agents/skills/logging/SKILL.md': 'APP_2',
  '.agents/skills/project-documentation/SKILL.md': 'LICENSE_TYPE APP_NAME PACKAGE_NAME YOUR_APP',
  'AGENTS.md': 'APP_NAME',
};
const placeholder = () => /\{\{([A-Z][A-Z0-9_]*)\}\}/g;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function examples(key, type) {
  const names = [...runtimeNames, ...(exampleNames[key] || '').split(' ')];
  const reference = /^(?:templates\/README|docs\/(?:api|architecture|features|fixes)\/README|\.claude\/prompt-snippets\/(?:bootstrap(?:-[a-z-]+)?|constitution))\.md$/.test(key);
  if (!reference && key !== 'README.md' && !Object.hasOwn(exampleNames, key) &&
      !/^\.agents\/skills\/(?:brainstorming|writing-plans)\/SKILL\.md$/.test(key)) return [];
  let source;
  try { source = fs.readFileSync(path.join(__dirname, '..', 'src', type, key), 'utf8'); }
  catch (_) { return []; }
  let glossary = false;
  const lines = source.split(/\r?\n/);
  if (key === '.agents/skills/project-documentation/SKILL.md') {
    lines.push(...legacyDocumentationExamples.filter((line) => !lines.includes(line)));
    names.push('COMPONENT_NAME', 'DECISION_TITLE');
  }
  return lines.flatMap((line) => {
    if (key === 'README.md' && line.startsWith('## ')) glossary = /^## (?:Common|Template) Placeholders$/.test(line);
    const tokens = [...line.matchAll(placeholder())];
    const literal = reference || key === 'README.md' && (glossary && line.startsWith('|') || line.startsWith('Templates use `{{PLACEHOLDER}}` syntax'));
    const kept = tokens.filter((m) => literal || names.includes(m[1])).map((m) => m[1]);
    if (!kept.length) return [];
    // Exact lines first; shipped mixed lines may have their project-specific
    // values filled in, while the runtime placeholders stay on that same line.
    const mixed = tokens.filter((m) => !kept.includes(m[1]));
    let last = 0, pattern = '';
    for (const m of mixed) {
      pattern += escape(line.slice(last, m.index)) + `(?:${escape(m[0])}|[^{}]+?)`;
      last = m.index + m[0].length;
    }
    return [{ line, kept, mixed: mixed.length > 0 && mixed.length <= 3 ? new RegExp(`^${pattern}${escape(line.slice(last))}$`) : null }];
  });
}

function scanPlaceholderDetails(root, files, reader = createReader(root), unchecked = [], type = 'repo', skipped = new Set()) {
  const found = [];
  for (const rel of files) {
    const key = toKey(rel);
    if (skipped.has(key) || key === 'DEPLOY.md' || /^(?:templates\/|\.agents\/skills\/factory\/templates\/)[^/]+\.template\.md$/.test(key) ||
        type === 'monorepo' && /^(?:apps\/app-template\/(?:AGENTS|README)|packages\/package-template\/README)\.md$/.test(key)) continue;
    const state = reader.read(key);
    if (state.kind === 'unreadable') unchecked.push(rel);
    if (state.kind !== 'file') continue;
    const source = examples(key, type);
    const isPrompt = key.startsWith('.claude/prompt-snippets/');
    const isShippedSkill = /^\.agents\/skills\//.test(key) &&
      fs.existsSync(path.join(__dirname, '..', 'src', type, key));
    const jobNames = key === '.claude/prompt-snippets/implement-feature.md' ? ['SCOPE', 'DESCRIPTION']
      : key === '.claude/prompt-snippets/implement-fixes.md' ? ['SCOPE', 'FIX_DESCRIPTION'] : [];
    const names = new Set();
    for (const line of state.buf.toString('utf8').split(/\r?\n/)) {
      if (!line.includes('{{')) continue;
      const match = source.findIndex((ex) => ex.line === line || line.length <= 1024 && ex.mixed?.test(line));
      const kept = match < 0 ? [] : source.splice(match, 1)[0].kept;
      for (const [, name] of line.matchAll(placeholder())) {
        if ((isPrompt || isShippedSkill) && runtimeNames.includes(name) || jobNames.includes(name)) continue;
        const at = kept.indexOf(name);
        if (at < 0) names.add(name);
        else kept.splice(at, 1);
      }
    }
    for (const name of names) found.push({ path: key, name });
  }
  return found;
}

// One read per path, remembered: every decision uses the same bytes, and the record says which bytes.
function recorder(root) {
  const reader = createReader(root);
  const files = new Map();
  const unchecked = new Map();
  const dirs = new Set();
  let gitCommon;
  // A path the engine would refuse is never sent back to it.
  const sendable = (rel) => Buffer.byteLength(rel) <= 1024 && !rel.includes('\\') && !rel.includes('\0') &&
    !/^([A-Za-z]:|\/)/.test(rel) && rel.split('/').every((p) => p && p !== '.' && p !== '..');
  const flag = (rel, reason) => { if (sendable(rel)) unchecked.set(rel, reason); };
  let bytes = 0;
  const read = (rel) => {
    if (!files.has(rel)) {
      let state = files.size < MAX_FILES ? reader.read(rel) : { kind: 'unreadable', reason: 'too many files to check' };
      if (state.kind === 'file' && bytes + state.buf.length > MAX_BYTES) state = { kind: 'unreadable', reason: 'too much to read' };
      if (state.kind === 'file') {
        bytes += state.buf.length;
        state.sha256 = sha256(state.buf);
      }
      if (state.kind === 'unreadable') flag(rel, state.reason);
      files.set(rel, state);
    }
    return files.get(rel);
  };
  const list = (rel) => {
    const state = reader.list(rel);
    if (state.kind === 'unreadable') flag(rel || 'package.json', state.reason);
    else if (!rel || sendable(rel)) dirs.add(rel || '.');
    return state;
  };
  // A result may depend on a path only being there or not, so asking is recorded like reading: a file by its
  // digest or its absence, a folder by its listing.
  const stat = (rel) => {
    const state = reader.stat(rel);
    if (state.kind === 'unreadable') flag(rel, state.reason);
    else if (state.kind === 'file') read(rel);
    // .git's own listing changes with every commit; what is read below it is recorded instead.
    else if (state.kind === 'dir') { if (rel !== '.git') list(rel); }
    else {
      const parts = rel.split('/');
      const blocker = parts.map((_, i) => parts.slice(0, i).join('/')).find((p) => p && reader.stat(p).kind === 'file');
      read(blocker || rel);
    }
    return state;
  };
  const inputs = () => ({
    files: [...files].filter(([rel, s]) => sendable(rel) && s.kind !== 'unreadable' && !unchecked.has(rel))
      .map(([rel, s]) => ({ path: rel, sha256: s.sha256 || null })),
    dirs: [...dirs],
    ...(gitCommon === undefined ? {} : { gitCommon }),
  });
  const recordGitCommon = (state) => { gitCommon = { sha256: state.kind === 'file' ? sha256(state.buf) : null }; };
  return { read, stat, list, flag, unchecked, inputs, recordGitCommon };
}

// ---- The tracker, from the Git config alone ----

// The one origin URL of a plain Git config, or null. Includes, URL rewrites, per-worktree config and
// anything this small parser is not sure about give null.
function originUrl(text) {
  let section = '';
  const urls = [];
  for (const raw of text.replace(/^\ufeff/, '').split('\n')) {
    const line = raw.trim();
    if (line.endsWith('\\')) return null;
    if (!line || line[0] === '#' || line[0] === ';') continue;
    if (line[0] === '[') {
      const header = /^\[([A-Za-z0-9-]+)(?:\s+"([^"\\]*)")?\]$/.exec(line);
      if (!header) return null;
      const name = header[1].toLowerCase();
      if (name === 'include' || name === 'includeif' || name === 'url') return null;
      section = header[2] === undefined ? name : `${name} ${header[2]}`;
      continue;
    }
    const pair = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
    if (!pair) return null;
    const key = pair[1].toLowerCase();
    if (section === 'extensions' && key === 'worktreeconfig') return null;
    if (section === 'remote origin' && key === 'url') urls.push(pair[2] || '');
  }
  return urls.length === 1 && urls[0] && !/["\\#;]/.test(urls[0]) ? urls[0] : null;
}

// The single line of a Git pointer file, resolved. A network path is never followed.
function pointer(state, from, prefix = '') {
  if (state.kind !== 'file') return null;
  const line = state.buf.toString('utf8').replace(/\r?\n$/, '');
  if (!line.startsWith(prefix) || /[\r\n\0]/.test(line)) return null;
  const target = line.slice(prefix.length);
  return !target || /^[\\/]{2}/.test(target) ? null : path.resolve(from, target);
}

const sameFile = (a, b) => {
  const [x, y] = [a, b].map((p) => fs.statSync(p, { bigint: true }));
  return x.dev === y.dev && x.ino === y.ino;
};

const realGitPath = process.platform === 'win32' ? fs.realpathSync.native : fs.realpathSync;

// The common config of a linked worktree, only when both directions agree: <root>/.git names an admin folder
// <common>/worktrees/<name> whose commondir is <common> and whose gitdir names this very .git file.
function worktreeConfig(root, io) {
  const admin = pointer(io.read('.git'), root, 'gitdir: ');
  if (!admin || path.basename(path.dirname(admin)) !== 'worktrees') return null;
  const common = path.dirname(path.dirname(admin));
  try {
    if (![common, path.dirname(admin), admin].every((dir) => fs.lstatSync(dir).isDirectory())) return null;
    const inAdmin = createReader(admin, { maxBytes: 4096 });
    const back = pointer(inAdmin.read('commondir'), admin);
    const own = pointer(inAdmin.read('gitdir'), admin);
    const dotGit = path.join(root, '.git');
    if (!back || !own || realGitPath(back) !== realGitPath(common)) return null;
    if (realGitPath(own) !== realGitPath(dotGit) || !sameFile(own, dotGit)) return null;
    return createReader(common, { maxBytes: GIT_CONFIG_LIMIT }).read('config');
  } catch (_) {
    return null;
  }
}

// The origin URL from the Git config alone: null when there is none, undefined when it can't be told.
function originRemote(root, io) {
  const dotGit = io.stat('.git');
  let config = null;
  if (dotGit.kind === 'file') {
    config = worktreeConfig(root, io);
    if (config && (config.kind === 'file' || config.kind === 'missing')) io.recordGitCommon(config);
    else io.flag('.git', 'the shared Git config of a linked worktree could not be checked');
  }
  // A common dir pointer inside .git is not something a plain checkout has.
  else if (dotGit.kind !== 'unreadable' && io.stat('.git/commondir').kind === 'missing') config = io.read('.git/config');
  if (!config || config.kind !== 'file' || config.buf.length > GIT_CONFIG_LIMIT) return dotGit.kind === 'missing' ? null : undefined;
  const text = config.buf.toString('utf8');
  const url = originUrl(text);
  if (url !== null) return url;
  return /\[\s*(include|includeif|url)\b|remote\s+"origin"|worktreeconfig/i.test(text) ? undefined : null;
}

// ---- Links to retired files that are gone ----

const LINKS = /\]\(\s*([^)\s#]+)|`([^`\s]+)`|(?:^|\s)@(\.?[\w./-]+\.md)/g;

// Tracker CLI skills and the UI-accessibility files: what projects retire while wrappers still point at it.
const watched = (target) => [target, `${target}/`].some((p) => String(relevance.topicOf(p)).startsWith('tracker:'))
  || path.posix.basename(target).split('.')[0] === 'ui-accessibility';

// Links from the present toolkit Markdown to a watched path that is retired and no longer there.
function danglingLinks(plan, retired, io) {
  const found = new Map();
  for (const e of plan) {
    if (e.action === 'retired' || !/\.mdc?$/.test(e.key)) continue;
    const state = io.read(e.key);
    if (state.kind !== 'file') continue;
    for (const match of state.buf.toString('utf8').matchAll(LINKS)) {
      const link = match[1] || match[2] || match[3];
      if (/^[a-z][a-z0-9+.-]*:/i.test(link)) continue;
      // A Markdown link is relative to its file; a path in backticks or after @ is from the project root.
      const from = match[1] || /^\.\.?\//.test(link) ? path.posix.dirname(e.key) : '.';
      const target = path.posix.join(from, link.split('#')[0]).replace(/\/$/, '');
      if (!relevance.retiredFor(target, retired.entries) || !watched(target) || io.stat(target).kind !== 'missing') continue;
      found.set(`${e.key}\0${target}`, { path: e.key, target });
    }
  }
  return [...found.values()];
}

// ---- The calculation ----

// How relevance.js and detectType read the project here.
function projectIo(root, io) {
  let partial = false;
  const text = (rel) => {
    const state = io.read(rel);
    if (state.kind === 'unreadable') partial = true;
    return state.kind === 'file' ? state.buf.toString('utf8') : null;
  };
  return {
    text: (rel) => text(rel) || '',
    json: (rel) => {
      const found = text(rel);
      if (found === null) return null;
      try { return JSON.parse(found); } catch (_) {
        partial = true;
        io.flag(rel, 'not valid JSON');
        return null;
      }
    },
    exists: (rel) => {
      const { kind } = io.stat(rel);
      if (kind === 'unreadable') partial = true;
      return kind === 'file' || kind === 'dir';
    },
    dirs: (rel) => {
      const state = io.list(rel);
      if (state.kind === 'unreadable') partial = true;
      return state.kind === 'dir' ? state.entries.filter((e) => e.isDirectory()).map((e) => e.name) : [];
    },
    unsupported: (rel, reason) => {
      partial = true;
      io.flag(rel, reason);
    },
    origin: () => originRemote(root, io),
    partial: () => partial,
  };
}

// The typed state planFiles and findStale decide from (see pathState in cli.js).
const view = (io) => ({
  get(key) {
    const state = io.read(key);
    if (state.kind === 'unreadable') return { kind: 'unsafe', reason: state.reason };
    return state.kind === 'file' ? { ...state, nlink: 1 } : state;
  },
});

// The global state folder's JSON files, read only after every folder on the way proved to be a plain one.
function globalState(dir) {
  const refuse = (why) => { throw new Error(`Global state cannot be read safely: ${why}.`); };
  let current = path.parse(dir).root;
  for (const part of dir.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let found;
    try { found = fs.lstatSync(current); } catch (error) {
      if (error.code === 'ENOENT') return { state: { kind: 'missing' }, pending: false };
      refuse(error.code);
    }
    if (found.isSymbolicLink() || !found.isDirectory()) refuse(`${current} is not a plain folder`);
  }
  const reader = createReader(dir);
  const [state, pending] = ['state.json', 'pending.json'].map((name) => {
    const found = reader.read(name);
    if (found.kind === 'unreadable') refuse(`${name}: ${found.reason}`);
    return found;
  });
  return { state, pending: pending.kind === 'file' };
}

// Recorded global units, and what is in the way, as global.preview classifies them.
function inspectGlobal() {
  const global = require('./global.js');
  const { root, state: dir } = global.locations();
  const { state, pending } = globalState(dir);
  const record = state.kind === 'file' ? JSON.parse(state.buf.toString('utf8')) : {};
  const installed = record.version || null;
  const newer = installed && cli().compareVersions(installed, cli().packageVersion()) > 0;
  const snapshot = global.preview({ version: newer ? installed : cli().packageVersion(), inspect: true });
  const units = Object.entries(snapshot.units).map(([key, unit]) => ({
    key,
    state: unit.review ? 'review' :
      ['new', 'missing', 'removed+missing'].includes(unit.classification) ? 'missing' :
      unit.classification === 'unowned' ? 'unowned' :
      unit.classification === 'unedited' ? 'intact' : 'customized',
  }));
  const configs = Object.entries(snapshot.config?.observed || {}).flatMap(([path, [kind, sha]]) =>
    kind === 'unsafe' ? [] : [{ path, sha256: kind === 'file' ? sha : null }]);
  return { root, version: installed, pending, units, recorded: record.units || {}, snapshot: snapshot.units, configs };
}

// A file every harness gets; the others belong to a choice.
const sharedByAll = (rel) => Object.keys(cli().ENV_DIRS).every((env) => cli().scopeFiles([rel], env).length);

// A saved config or retired list doctor cannot go on from; setupFacts reports it as an unreadable selection.
function selecting(fn) {
  try { return fn(); } catch (error) {
    error.selection = true;
    throw error;
  }
}

// Everything doctor reports from files. Throws where doctor refuses to go on (bad saved config or retired list).
function inspect(cwd, flags = {}) {
  const root = fs.realpathSync(cwd);
  const io = recorder(root);
  const project = projectIo(root, io);
  const type = cli().detectType(root, flags, project);
  const { selection, explicit, saved, retired } = selecting(() => {
    const config = view(io).get(CONFIG_KEY);
    const picked = cli().resolveSelection(root, flags, config);
    const list = io.read(RETIRED_KEY);
    if (list.kind === 'unreadable') throw new Error(`${relevance.RETIRED_FILE} is not a regular file (${list.reason}). Fix or remove it; nothing was written.`);
    return { ...picked, saved: cli().configFrom(config, root) || {},
      retired: relevance.parseRetired(list.kind === 'file' ? list.buf.toString('utf8') : null) };
  });
  const workspaces = {};
  const facts = relevance.detectProject(root, retired, project, workspaces);
  if (project.partial()) facts.partial = true;

  let global = null;
  let projectFilter;
  if (saved.mode === 'global') {
    global = inspectGlobal();
    projectFilter = cli().globalProjectFilter(selection, global.snapshot);
    global.exclusions = cli().globalExclusions(selection, global.snapshot, retired, facts);
  }

  const manifestState = io.read(MANIFEST_KEY);
  let manifest = {};
  if (manifestState.kind === 'file') {
    try { manifest = cli().manifestOf(manifestState); }
    catch (_) { io.flag(MANIFEST_KEY, 'not a toolkit manifest'); }
  }

  // An explicit --env wins for this run; else the recorded choice. Without either, only what every harness
  // gets is judged.
  let recorded = null;
  try { recorded = cli().recordedHarnesses(view(io).get(MANIFEST_KEY)); }
  catch (_) { io.flag(MANIFEST_KEY, 'the harness record is damaged'); }
  const env = cli().ENV_DIRS[flags.env] ? [flags.env] : recorded;
  const harnesses = env && env.filter((h) => !selection.exclude.includes(h) && (!selection.only.length || selection.only.includes(h)));
  const options = { mode: 'patch', env: env || undefined, selection, retired, facts, manifest, snap: view(io) };
  const everything = cli().planFiles(type, root, { ...options, projectFilter });
  const plan = env ? everything : everything.filter((e) => sharedByAll(e.rel));
  const unverified = everything.length - plan.length;
  const retiredFiles = [];
  const notRelevant = [];
  const undecided = [];
  const missingFiles = [];
  const files = [];
  let present = 0;
  for (const e of plan) {
    const { kind } = io.read(e.key);
    if (e.action === 'retired') {
      retiredFiles.push({ rel: e.rel, reason: e.reason, present: kind !== 'missing' });
      continue;
    }
    files.push(e.rel);
    if (kind === 'unreadable') continue;
    if (kind === 'file') {
      present++;
      if (e.action === 'irrelevant') notRelevant.push(e.rel);
    } else if (e.key === 'DEPLOY.md' || e.action === 'irrelevant') {
      continue;
    } else if (e.action === 'review') {
      undecided.push({ rel: e.rel, reason: e.reason });
    } else {
      missingFiles.push(e.rel);
    }
  }
  if (type === 'monorepo') {
    // Active instruction files, not README or source templates that can have
    // their own placeholder syntax. The same bounded reader checks each path.
    for (const dir of workspaces.dirs) {
      if (dir === 'apps/app-template' || dir === 'packages/package-template') continue;
      for (const entry of ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', '.github/copilot-instructions.md']) {
        const key = `${dir}/${entry}`;
        if (!relevance.retiredFor(key, retired.entries)) files.push(path.normalize(key));
      }
    }
  }
  const placeholderDetails = scanPlaceholderDetails(root, [...new Set(files)], io, [], type, new Set(saved.placeholderDocs || []));
  const placeholders = [...new Set(placeholderDetails.map((item) => path.normalize(item.path)))];
  const version = cli().toolkitVersionStatus(root, io);
  const stale = cli().findStale(root, type, view(io)).filter((rel) => env || sharedByAll(rel));
  const customized = cli().customizedOwned(root, manifest, io);
  const wrappers = relevance.auditWrappers(root, plan, io);
  const dangling = danglingLinks(plan, retired, io);
  const unchecked = [...io.unchecked].filter(([rel]) => rel !== 'DEPLOY.md').map(([rel, reason]) => ({ rel, reason }));
  return { root, type, selection, explicit, harnesses, unverified, saved, retired, global, facts, uiWorkspaces: workspaces.ui, project, plan, options, manifest, present, missingFiles,
    undecided, retiredFiles, notRelevant, placeholders, placeholderDetails, version, stale, customized, wrappers, dangling, unchecked, io };
}

// ---- The plain facts of the setup check contract ----

// A SHA-256 over the rules and the shipped templates: a different value means a saved result is stale.
let definitionsDigest;
function definitions() {
  if (!definitionsDigest) {
    const hash = crypto.createHash('sha256').update(cli().packageVersion());
    const add = (name, file) => hash.update(`\0${name}\0${sha256(fs.readFileSync(file))}`);
    for (const name of ['doctor-facts.js', 'doctor-reader.js', 'relevance.js', 'remove-unneeded.js', 'project-path.js', 'cli.js', 'strict-json.js', 'global.js', 'global-inventory.json',
      'v7-setup.js', 'opencode-commands.js']) {
      add(name, path.join(__dirname, name));
    }
    for (const type of ['repo', 'monorepo']) {
      for (const rel of cli().templateFiles(type).sort()) add(`${type}/${toKey(rel)}`, path.join(__dirname, '..', 'src', type, rel));
    }
    definitionsDigest = hash.digest('hex');
  }
  return definitionsDigest;
}

function factoryEngine() {
  const engine = require('./engine.js');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const { status } = engine.resolveEngine({ single: pkg.openchamber?.id === 'nitm-factory' });
    return status === 'verified' ? 'verified' : status === 'unavailable' ? 'missing' : status === 'foreign' ? 'refused' : 'unsupported';
  } catch (ex) {
    return ex instanceof engine.EngineIntegrityError ? 'refused' : 'unchecked';
  }
}

const COMMAND_DIRS = [
  ['claude', /^\.claude\/commands\/nitm\/([^/]+)\.md$/],
  ['claude', /^\.claude\/commands\/([^/]+)\.md$/], ['cursor', /^\.cursor\/commands\/([^/]+)\.md$/],
  ['copilot', /^\.github\/prompts\/([^/]+)\.prompt\.md$/], ['opencode', /^\.opencode\/commands\/([^/]+)\.md$/],
  ['codex', /^\.codex\/skills\/nitm-([^/]+)\/SKILL\.md$/],
];
const SKILL_RE = /^\.[^/]+\/skills\/([^/]+)\/SKILL\.md$/;
const openCodeCommands = require('./opencode-commands.js');

function globalOpenCodeReader(root) {
  const dir = require('./engine.js').systemPath(root || process.env.OPENCODE_CONFIG_DIR ||
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode'));
  const base = path.parse(dir).root, reader = createReader(base);
  // Check the global folder's ancestors, too. Read known paths only.
  return (key) => reader.read(toKey(path.relative(base, path.join(dir, key))));
}

// Skills and commands that are selected and apply, from the project or from the global install.
function workflow(found) {
  const skills = [];
  const commands = [];
  const commandTemplates = openCodeCommands.entries('project', found.type);
  const readGlobal = found.global && globalOpenCodeReader(found.global.root);
  const own = new Set(found.plan.map((e) => e.key));
  // Without the global filter: what a global install covers is in here and not in the plan.
  const all = found.global
    ? cli().planFiles(found.type, found.root, found.options).filter((e) => found.harnesses || sharedByAll(e.rel))
    : found.plan;
  for (const e of all) {
    if (e.action === 'retired' || e.action === 'irrelevant') continue;
    const scope = own.has(e.key) ? 'project' : 'global';
    const skill = SKILL_RE.exec(e.key);
    if (skill && !e.key.startsWith('.codex/skills/nitm-')) {
      const unit = scope === 'global' && found.global.recorded[`skills/${skill[1]}`];
      const digest = scope === 'global' ? unit && unit.files['SKILL.md'] : found.manifest[e.key];
      skills.push({ name: skill[1], path: scope === 'global' ? `skills/${skill[1]}/SKILL.md` : e.key, scope,
        sha256: /^[0-9a-f]{64}$/.test(digest || '') ? digest : null });
    }
    for (const [harness, pattern] of COMMAND_DIRS) {
      const command = pattern.exec(e.key);
      if (command) {
        const key = scope === 'global' ? `commands/${command[1]}.md` : e.key;
        if ((scope === 'global' ? readGlobal(key) : found.io.read(key))?.kind !== 'file') continue;
        const renamed = harness === 'claude' && e.key.startsWith('.claude/commands/nitm/') || harness === 'codex';
        const copilot = harness === 'copilot' && command[1].startsWith('nitm-');
        const name = renamed ? `${harness === 'codex' ? '$nitm-' : 'nitm:'}${command[1]}`
          : copilot ? `nitm:${command[1].slice(5)}` : command[1];
        commands.push({ name, harness, path: key, scope });
      }
    }
  }
  for (const [harness, dir, suffix] of [
    ['claude', '.claude/commands', '.md'], ['cursor', '.cursor/commands', '.md'],
    ['copilot', '.github/prompts', '.prompt.md'], ['opencode', '.opencode/commands', '.md'],
  ]) {
    if (!found.harnesses?.includes(harness)) continue;
    const listing = found.io.list(dir);
    if (listing.kind !== 'dir') continue;
    for (const entry of listing.entries) {
      if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
      const name = entry.name.slice(0, -suffix.length), key = `${dir}/${entry.name}`;
      if (!Object.hasOwn(commandTemplates, `nitm:${name}`) || commands.some((c) => c.harness === harness && c.path === key)) continue;
      if (found.io.read(key).kind === 'file') commands.push({ name, harness, path: key, scope: 'project' });
    }
  }
  if (found.harnesses?.includes('opencode')) {
    const commandsIn = (text, key, scope) => {
      const allowed = scope === 'global' ? openCodeCommands.entries('global') : commandTemplates;
      for (const [name, raw] of Object.entries(openCodeCommands.values(text))) {
        if (raw !== null && Object.hasOwn(allowed, name) &&
            !commands.some((entry) => entry.harness === 'opencode' && entry.scope === scope && entry.name === name))
          commands.push({ name, harness: 'opencode', path: key, scope });
      }
    };
    for (const key of openCodeCommands.PROJECT_CONFIGS) {
      const state = found.io.read(key);
      if (state.kind === 'missing') continue;
      if (state.kind === 'file') {
        try {
          commandsIn(state.buf.toString('utf8'), key, 'project');
        } catch (_) { found.io.flag(key, 'OpenCode commands are not valid JSONC'); }
      }
    }
    if (readGlobal) {
      for (const key of openCodeCommands.GLOBAL_CONFIGS) {
        const state = readGlobal(key);
        if (state.kind === 'missing') continue;
        try {
          const expected = found.global.configs.find((entry) => entry.path === key);
          if (state.kind !== 'file' || state.nlink > 1 || expected?.sha256 !== sha256(state.buf))
            throw new Error('unreadable or changed');
          commandsIn(state.buf.toString('utf8'), key, 'global');
        } catch (_) { found.global.configUnchecked = key; }
        break;
      }
    }
  }
  return { skills, commands };
}

const emptyFiles = () => ({ missing: [], undecided: [], placeholders: [], wrappers: [], stale: [], customized: [], unchecked: [], dangling: [] });

// Shipped OpenCode commands that no settings define: not turned off, retired, left out, supplied globally
// or kept as a command file. Empty when a settings file can't be read, which is reported as unchecked.
function absentCommands(found) {
  if (!found.harnesses?.includes('opencode')) return [];
  const { selectionKeeps, globalProjectFilter } = cli();
  const retired = (key) => relevance.retiredFor(key, found.retired.entries);
  if (retired(openCodeCommands.TEMPLATE_CONFIG)) return [];
  const defined = new Set();
  const configs = openCodeCommands.PROJECT_CONFIGS.map((key) => found.io.read(key));
  configs.push(...openCodeCommands.GLOBAL_CONFIGS.map(globalOpenCodeReader()));
  for (const state of configs) {
    if (state.kind === 'missing') continue;
    if (state.kind !== 'file') return [];
    try { Object.keys(openCodeCommands.values(state.buf.toString('utf8'))).forEach((name) => defined.add(name)); }
    catch (_) { return []; }
  }
  const elsewhere = found.global && globalProjectFilter(found.selection, found.global.snapshot);
  return Object.keys(openCodeCommands.entries('project', found.type)).filter((name) => {
    const key = `.opencode/commands/${name.slice(5)}.md`;
    return !defined.has(name) && selectionKeeps(key, found.selection) && !retired(key) &&
      (!elsewhere || elsewhere(key, name)) && relevance.relevanceOf(key, found.facts).status === 'add' &&
      found.io.read(key).kind === 'missing';
  }).sort();
}

// Factory applies unless the selection leaves it out or the project retired it.
function factoryWanted(found) {
  if (!found) return false;
  const skill = '.agents/skills/factory/SKILL.md';
  const commands = { claude: '.claude/commands/nitm/factory.md', cursor: '.cursor/commands/nitm-factory.md',
    copilot: '.github/prompts/nitm-factory.prompt.md', opencode: '.opencode/commands/factory.md' };
  return cli().selectionKeeps(path.normalize(skill), found.selection) &&
    ![skill, ...(found.harnesses || []).map((h) => commands[h]).filter(Boolean)]
      .some((key) => relevance.retiredFor(key, found.retired.entries));
}

// The installed OpenCode's version, or null. Never a copy inside the project; offline and bounded.
function openCodeVersion(root) {
  const file = findOnPath('opencode', root);
  if (!file) return null;
  try {
    const real = fs.realpathSync(file);
    for (let dir = path.dirname(real), i = 0; i < 8; i++, dir = path.dirname(dir)) {
      const record = createReader(dir, { maxBytes: 64 << 10 }).read('package.json');
      if (record.kind === 'missing' && path.dirname(dir) !== dir) continue;
      if (record.kind !== 'file') return null;
      const pkg = require('./strict-json.js').strictJson(record.buf.toString('utf8'));
      const bin = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.opencode;
      if (pkg?.name !== '@opencode/cli' || typeof bin !== 'string' ||
          path.isAbsolute(bin) || path.resolve(dir, bin) !== real) return null;
      return typeof pkg.version === 'string' && VERSION_RE.test(pkg.version) ? pkg.version : null;
    }
    return null;
  } catch (_) { return null; }
}

// The facts object of the contract. `opencode` is the version the caller knows; without one it is asked for
// from the installed package metadata when the runtime plugin is expected.
function setupFacts(cwd, { env, opencode, ...flags } = {}) {
  let found = null;
  try { found = inspect(cwd, { ...flags, env }); } catch (error) {
    // Only an unreadable selection is reported as facts; anything else is the caller's "failed".
    if (!error.selection) throw error;
  }
  const root = fs.realpathSync(cwd);
  const io = found ? found.io : recorder(root);
  const type = found ? found.type : cli().detectType(root, {}, projectIo(root, io));
  const version = found ? found.version : cli().toolkitVersionStatus(root, io);
  let installed = version.installed;
  if (installed !== null && !VERSION_RE.test(installed)) {
    io.flag('.toolkit-version', 'not a version');
    installed = null;
  }
  const saved = found ? found.saved : {};
  if (!found) {
    for (const key of [CONFIG_KEY, RETIRED_KEY]) io.read(key);
  }
  const selection = found ? found.selection : { exclude: [], only: [] };
  const harnesses = (found && found.harnesses) || [];
  const lists = found ? workflow(found) : { skills: [], commands: [] };
  const files = emptyFiles();
  let notRelevant = [];
  if (found) {
    files.missing = found.missingFiles.map(toKey);
    // Evidence that is incomplete is reported by its unchecked path, not as a choice for the user to make.
    files.undecided = found.undecided.filter((u) => !(found.facts.partial && u.reason === 'a stack manifest could not be read')
      && !(io.unchecked.has('.git') && String(relevance.topicOf(u.rel)).startsWith('tracker:'))).map((u) => toKey(u.rel));
    files.placeholders = found.placeholderDetails;
    files.wrappers = found.wrappers.map((w) => ({ path: toKey(w.rel), status: w.status }));
    files.stale = found.stale.map(toKey);
    files.customized = found.customized;
    files.unchecked = [...io.unchecked.keys()].filter((p) => p !== 'DEPLOY.md').slice(0, MAX_LIST);
    files.dangling = found.dangling.slice(0, MAX_LIST); // the engine reads a full list as cut short
    // Only when there are some: what an interrupted removal left aside.
    const left = cli().heldFiles(root);
    if (left.length) files.left = left;
    // Only what can be removed: a topic with nothing to do about it is not listed.
    notRelevant = require('./remove-unneeded.js').plan(found, io.read).map(({ states, ...topic }) => topic);
  }
  const global = found && found.global;
  const absent = found ? absentCommands(found) : [];
  const expected = Array.isArray(saved.setupPluginHosts) && saved.setupPluginHosts.includes('opencode');
  const inputs = io.inputs();
  inputs.files = inputs.files.filter(({ path }) => path !== 'DEPLOY.md'); // read by the optional engine check
  const design = found?.facts.ui ? ['DESIGN.md', 'docs/DESIGN.md'] : [];
  if (design.length && type === 'monorepo') {
    for (const p of found.uiWorkspaces) design.push(`${p}/DESIGN.md`, `${p}/docs/DESIGN.md`);
  }
  return {
    schema: 1,
    definitions: definitions(),
    root,
    package: cli().packageVersion(),
    installed,
    type,
    mode: saved.mode === 'global' ? 'global' : 'project',
    selection: { state: found ? 'ok' : 'unreadable', harnesses, exclude: selection.exclude, only: selection.only },
    files,
    guides: { deploy: Boolean(found?.plan.some((e) => e.key === 'DEPLOY.md' && e.action !== 'retired')), design: design.slice(0, MAX_LIST) },
    notRelevant,
    ...lists,
    ...(absent.length ? { absent } : {}),
    factory: { requested: factoryWanted(found), engine: factoryEngine() },
    hooks: {
      requested: expected,
      opencode: opencode !== undefined ? opencode : expected && harnesses.includes('opencode') ? openCodeVersion(root) : null,
    },
    global: !global ? null : {
      version: VERSION_RE.test(global.version || '') ? global.version : null,
      pending: global.pending,
      ...(global.configs.length ? { configs: global.configs } : {}),
      units: [...global.units.filter((u) => u.state === 'unowned' || Object.hasOwn(global.recorded, u.key) ||
        u.key.startsWith('commands/nitm:') && Object.hasOwn(global.snapshot[u.key].before, '')),
        ...(global.configUnchecked ? [{ key: global.configUnchecked, state: 'review' }] : [])],
    },
    inputs,
  };
}

module.exports = { setupFacts, inspect, definitions, originUrl, scanPlaceholderDetails };
