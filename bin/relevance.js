'use strict';

// Relevance-aware patch and doctor. This module decides; bin/cli.js plans and writes.
//   - .nitm/retired.json: paths the project retired (never re-added) and an optional tracker override
//   - detectProject(): trackers, Playwright, Prisma, UI and stack facts read from the project
//   - relevanceOf(): add | irrelevant | review for one template path
//   - auditWrapper(): whether a harness wrapper is thin (link to its snippet plus key points) or inlines policy

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const inventory = require('./global-inventory.json');
const { parseJson } = require('./strict-json.js');

const RETIRED_FILE = '.nitm/retired.json';
const TRACKERS = ['github', 'gitlab', 'bitbucket', 'jira', 'linear'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_KEY_POINTS = 5;
const MAX_SUMMARY_WORDS = 30;

// Tracker CLI skills ship only for the tracker they talk to. gh-cli also covers GitHub pull requests.
const TRACKER_SKILLS = { 'gh-cli': 'github', 'glab-cli': 'gitlab', 'bkt-cli': 'bitbucket', acli: 'jira', 'linear-cli': 'linear' };
// Files named after a tool or stack. They apply only when that tool or stack is detected.
const STEM_TOPICS = {
  'playwright-test': 'playwright',
  'prisma-migrations': 'prisma',
  'component-structure': 'ui',
  'ui-accessibility': 'ui',
};
// Skills that apply only when a topic is detected (design-system: projects with a UI).
const SKILL_TOPICS = { 'design-system': 'ui' };
const TOPIC_NOTES = {
  playwright: 'no Playwright setup detected',
  prisma: 'no Prisma setup detected',
  ui: 'no UI framework detected',
};
// Empty MCP templates ship no servers, so a missing copy adds nothing.
const MCP_TEMPLATES = ['.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json'];

const HOST_TRACKERS = { 'github.com': 'github', 'gitlab.com': 'gitlab', 'bitbucket.org': 'bitbucket' };
const UI_DEPS = ['react', 'react-dom', 'react-native', 'expo', 'next', 'vue', 'nuxt', 'svelte', '@sveltejs/kit',
  '@angular/core', 'solid-js', 'astro', 'preact'];
// Packages that are Playwright itself; a plugin or tool that only names it is not one.
const PLAYWRIGHT_DEP = /^(@playwright\/[^/]+|playwright|playwright-(core|chromium|firefox|webkit))$/;
const PLAYWRIGHT_SCRIPT = /(^|[\s;&|])playwright\s+(test|install)\b/;
// A dependency declaration per manifest format, matched after comments are removed.
const PY_QUOTED = /["'](pytest-)?playwright(\[[^\]]*\])?\s*["'<>=~!;@]|^\s*["']?(pytest-)?playwright["']?\s*=(?!=)/m;
const GRADLE = /["']com\.microsoft\.playwright:/;
const PLAYWRIGHT_DECLARED = {
  'requirements.txt': /^\s*(pytest-)?playwright(\[[^\]]*\])?\s*($|[<>=~!;@#])/m,
  'pyproject.toml': PY_QUOTED,
  'setup.py': PY_QUOTED,
  'composer.json': /"playwright-php\/playwright"\s*:/,
  'go.mod': /^\s*(require\s+)?github\.com\/(playwright-community|mxschmitt)\/playwright-go\s+v/m,
  'Cargo.toml': /^\s*playwright\s*=|^\s*\[(dev-)?dependencies\.playwright\]/m,
  Gemfile: /^\s*gem\s+["'](capybara-)?playwright(-ruby-client|-driver)?["']/m,
  'pom.xml': /<groupId>\s*com\.microsoft\.playwright\s*<\/groupId>/,
  'build.gradle': GRADLE,
  'build.gradle.kts': GRADLE,
};
// An unterminated block runs to the end, and indentation stays on its own line: both keep the match linear.
const COMMENTS = /<!--[\s\S]*?(-->|(?![\s\S]))|\/\*[\s\S]*?(\*\/|(?![\s\S]))|^[ \t]*(#|\/\/).*$/gm;
// Bounds for walking declared workspaces (the facts contract allows 500 listed directories).
const MAX_WORKSPACE_DIRS = 400;
const MAX_WORKSPACE_DEPTH = 6;
const MAX_WORKSPACE_PATTERNS = 100;
const MAX_WORKSPACE_SEGMENTS = 16;
const MAX_WORKSPACE_STEPS = 20000;
const PLAYWRIGHT_CONFIGS = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs'];
const PRISMA_DEPS = ['prisma', '@prisma/client'];
const PRISMA_FILES = ['schema.prisma', path.join('prisma', 'schema.prisma')];
// Root manifests that prove a stack exists (for ui decisions) and that may declare Playwright.
const STACK_MANIFESTS = ['package.json', 'pyproject.toml', 'requirements.txt', 'setup.py', 'composer.json',
  'go.mod', 'Cargo.toml', 'Gemfile', 'pom.xml', 'build.gradle', 'build.gradle.kts'];

// Harness wrappers and the shared source each one links to. Snippets hold the policy; a skill with the
// same name (orient-to-recent-work) is the source when no snippet exists.
const WRAPPER_KINDS = [
  { dir: '.claude/rules', snippets: 'rules-snippets' },
  { dir: '.claude/commands', snippets: 'prompt-snippets' },
  { dir: '.claude/agents', snippets: 'agents-snippets' },
  { dir: '.cursor/rules', snippets: 'rules-snippets' },
  { dir: '.cursor/commands', snippets: 'prompt-snippets' },
  { dir: '.cursor/agents', snippets: 'agents-snippets' },
  { dir: '.github/instructions', snippets: 'rules-snippets' },
  { dir: '.github/prompts', snippets: 'prompt-snippets' },
  { dir: '.github/agents', snippets: 'agents-snippets' },
  { dir: '.opencode/rules', snippets: 'rules-snippets' },
  { dir: '.opencode/commands', snippets: 'prompt-snippets' },
  { dir: '.opencode/agents', snippets: 'agents-snippets' },
];

function readJsonFile(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; }
}

function readText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (_) { return ''; }
}

// ---- retirement list ----

// Canonical form: forward slashes, no leading ./, no doubled or inner / segments, no trailing /. Climbing
// segments and absolute paths are refused on the raw input, before normalising could fold them away.
function safeRetiredPath(value, where) {
  const raw = typeof value === 'string' ? value.replace(/\\/g, '/') : '';
  const absolute = path.posix.isAbsolute(raw) || path.win32.isAbsolute(raw);
  const climbs = raw.split('/').includes('..');
  const rel = raw ? path.posix.normalize(raw).replace(/^(\.\/)+/, '').replace(/\/+$/, '') : '';
  if (!rel || rel === '.' || absolute || climbs) {
    throw new Error(`${where}.path must be a relative path inside the project (got ${JSON.stringify(value)})`);
  }
  return rel;
}

function normalizeRetired(entry, index) {
  const where = `${RETIRED_FILE} retired[${index}]`;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${where} must be an object with path, reason and date`);
  }
  const rel = safeRetiredPath(entry.path, where);
  if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
    throw new Error(`${where}.reason is required: say why the file was retired`);
  }
  if (typeof entry.date !== 'string' || !DATE_RE.test(entry.date)) {
    throw new Error(`${where}.date is required as YYYY-MM-DD`);
  }
  return { path: rel, reason: entry.reason.trim(), date: entry.date };
}

// Reads .nitm/retired.json. Absent means nothing retired. A file that exists but is invalid throws, so
// patch never falls back to re-adding files the project retired.
function readRetired(cwd) {
  const p = path.join(cwd, RETIRED_FILE);
  return parseRetired(fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
}

// Parses the text of .nitm/retired.json, or null when the file is absent. Callers that already hold the bytes
// (patch reads them once, through its snapshot) use this, so the list that classifies a path is the one reviewed.
function parseRetired(text) {
  if (text === null) return { trackers: undefined, entries: [] };
  let data;
  try {
    data = parseJson(text);
  } catch (ex) {
    throw new Error(`${RETIRED_FILE} exists but is not valid JSON (${ex.message}). Fix or remove it; nothing was written.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${RETIRED_FILE} must be a JSON object with "retired" and optional "trackers"`);
  }
  let trackers;
  if (data.trackers !== undefined && data.trackers !== null) {
    if (!Array.isArray(data.trackers) || data.trackers.some((t) => !TRACKERS.includes(t))) {
      throw new Error(`${RETIRED_FILE}: "trackers" must be a list drawn from ${TRACKERS.join(', ')} (use [] for none)`);
    }
    trackers = [...new Set(data.trackers)];
  }
  const list = data.retired === undefined ? [] : data.retired;
  if (!Array.isArray(list)) throw new Error(`${RETIRED_FILE}: "retired" must be a list`);
  return { trackers, entries: list.map(normalizeRetired) };
}

// The retirement entry covering a template path (exact file, or any file under a retired directory).
function retiredFor(key, entries) {
  return entries.find((e) => key === e.path || key.startsWith(e.path + '/')) || null;
}

// ---- project facts ----

// How the facts are read from disk. doctor passes its own bounded reader instead.
function diskIo(cwd) {
  return {
    json: (rel) => readJsonFile(path.join(cwd, rel)),
    text: (rel) => readText(path.join(cwd, rel)),
    exists: (rel) => fs.existsSync(path.join(cwd, rel)),
    unsupported: () => {},
    dirs: (rel) => {
      try {
        return fs.readdirSync(path.join(cwd, rel), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
      } catch (_) { return []; }
    },
    origin: () => originRemote(cwd),
  };
}

// The `packages` list of pnpm-workspace.yaml: a block or one-line list of plain or quoted strings.
// Null when it is written any other way.
function pnpmPackages(text) {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '')).filter((l) => l.trim());
  const at = lines.findIndex((l) => /^packages\s*:/.test(l));
  if (at < 0) return [];
  const item = (v) => { const m = /^\s*(?:"([^"\\]*)"|'([^']*)'|([^\s"'&*!|>{}[\],][^\s"'{}[\],]*))\s*$/.exec(v); return m && (m[1] ?? m[2] ?? m[3]); };
  const rest = lines[at].replace(/^packages\s*:/, '').trim();
  const found = [];
  if (rest) {
    const flow = /^\[(.*)\]$/.exec(rest);
    if (!flow) return null;
    found.push(...flow[1].split(',').filter((v) => v.trim()).map(item));
  } else {
    for (const line of lines.slice(at + 1)) {
      const entry = /^\s*-\s+(.*)$/.exec(line);
      if (!entry && !/^\s/.test(line)) break;
      found.push(entry && item(entry[1]));
    }
  }
  return found.every((v) => typeof v === 'string') ? found : null;
}

// Directories the project declares as workspaces. Only names, `*` and `**` are understood; anything else,
// a pattern leaving the project or one too large to walk is reported as unsupported.
function workspaceDirs(io) {
  const root = io.json('package.json');
  const declared = root && root.workspaces;
  const candidate = Array.isArray(declared) ? declared : declared && typeof declared === 'object' && declared.packages;
  const npm = Array.isArray(candidate) ? candidate : [];
  if (root && Object.hasOwn(root, 'workspaces') && !Array.isArray(candidate))
    io.unsupported('package.json', 'workspaces is not a list');
  const yaml = io.text('pnpm-workspace.yaml');
  const pnpm = yaml ? pnpmPackages(yaml) : [];
  if (!pnpm) io.unsupported('pnpm-workspace.yaml', 'the packages list is not a plain list');
  const found = new Set();
  const excluded = [];
  const listed = new Map();
  const children = (dir) => {
    if (!listed.has(dir)) {
      if (listed.size >= MAX_WORKSPACE_DIRS) {
        io.unsupported('package.json', 'too many workspace directories');
        return [];
      }
      listed.set(dir, io.dirs(dir).filter((n) => !n.startsWith('.') && n !== 'node_modules'));
    }
    return listed.get(dir);
  };
  const join = (dir, name) => (dir ? `${dir}/${name}` : name);
  const segmentRe = (s) => new RegExp(`^${s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
  // Each directory and remaining pattern is visited once, within one budget for all patterns.
  const visited = new Set();
  const tooMuch = () => io.unsupported('package.json', 'the workspace patterns are too large to expand');
  const walk = (dir, parts, depth) => {
    if (!parts.length) {
      if (dir) found.add(dir);
      return;
    }
    const state = `${dir}\0${parts.join('/')}`;
    if (visited.has(state)) return;
    if (visited.size >= MAX_WORKSPACE_STEPS) return tooMuch();
    visited.add(state);
    const [part, ...rest] = parts;
    if (part === '**') {
      walk(dir, rest, depth);
      if (depth < MAX_WORKSPACE_DEPTH) for (const name of children(dir)) walk(join(dir, name), parts, depth + 1);
      else if (children(dir).length) io.unsupported('package.json', 'workspace recursion exceeded the depth limit');
    } else if (part.includes('*')) {
      for (const name of children(dir).filter((n) => segmentRe(part).test(n))) walk(join(dir, name), rest, depth + 1);
    } else if (part !== 'node_modules') walk(join(dir, part), rest, depth + 1);
  };
  // Segment by segment, so repeated `**` cannot backtrack.
  const matches = (pattern, names) => {
    let at = new Set([0]);
    for (const part of pattern) {
      const next = new Set();
      const re = part === '**' ? null : segmentRe(part);
      for (const i of at) {
        if (!re) for (let j = i; j <= names.length; j++) next.add(j);
        else if (i < names.length && re.test(names[i])) next.add(i + 1);
      }
      at = next;
    }
    return at.has(names.length);
  };
  const declarations = [...npm, ...(pnpm || [])];
  if (declarations.length > MAX_WORKSPACE_PATTERNS) tooMuch();
  for (const raw of declarations.slice(0, MAX_WORKSPACE_PATTERNS)) {
    const pattern = typeof raw === 'string' ? raw.replace(/^!/, '').replace(/^(\.\/)+/, '').replace(/\/+$/, '') : '';
    // A run of `**` means the same as one.
    const parts = pattern.split('/').filter((p, i, all) => p !== '**' || all[i - 1] !== '**');
    if (!pattern || pattern.length > 256 || parts.length > MAX_WORKSPACE_SEGMENTS || /[\\:?{}[\]()]/.test(pattern)
        || parts.some((p) => !p || p === '..' || p === '.' || p.split('*').length > 4)) {
      io.unsupported(yaml && pnpm && pnpm.includes(raw) ? 'pnpm-workspace.yaml' : 'package.json', 'a workspace pattern is not supported');
    } else if (raw.startsWith('!')) excluded.push(parts);
    else walk('', parts, 0);
  }
  return [...found].filter((dir) => !excluded.some((pattern) => matches(pattern, dir.split('/'))));
}

function packageDirs(io) {
  const dirs = new Set(['']);
  for (const parent of ['apps', 'packages']) {
    for (const name of io.dirs(parent)) dirs.add(`${parent}/${name}`);
  }
  for (const dir of workspaceDirs(io)) dirs.add(dir);
  return [...dirs];
}

// package.json at the root, one level down (apps/*, packages/*) and in the declared workspaces.
function packageJsons(io, dirs) {
  return dirs.map((dir) => {
    const rel = dir ? `${dir}/package.json` : 'package.json';
    const pkg = io.json(rel);
    if (pkg === null) return null;
    const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
    if (!object(pkg) || ['dependencies', 'devDependencies', 'scripts'].some((key) =>
      pkg[key] !== undefined && (!object(pkg[key]) || Object.values(pkg[key]).some((v) => typeof v !== 'string')))) {
      io.unsupported(rel, 'package declarations are not plain string maps');
      return null;
    }
    return { dir, pkg };
  }).filter(Boolean);
}

function playwrightDeclared(packages, io) {
  return packages.some((pkg) => [pkg.dependencies, pkg.devDependencies].some((deps) => Object.keys(deps || {}).some((d) => PLAYWRIGHT_DEP.test(d)))
      || Object.values(pkg.scripts || {}).some((s) => PLAYWRIGHT_SCRIPT.test(String(s))))
    || Object.entries(PLAYWRIGHT_DECLARED).some(([file, re]) => re.test((io.text(file) || '').replace(COMMENTS, '')));
}

function dependencyNames(packages) {
  const names = new Set();
  for (const pkg of packages) {
    for (const name of [...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})]) {
      names.add(name);
    }
  }
  return names;
}

// The git origin URL, or null when there is none.
function originRemote(cwd) {
  try {
    return execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  } catch (_) {
    return null;
  }
}

function hostOf(url) {
  const match = url.match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]+@)?([^/:]+)/i);
  return match ? match[1].toLowerCase() : '';
}

// The tracker implied by the git origin host, or null when there is no origin or the host is unknown.
function trackersForUrl(url) {
  const tracker = url && HOST_TRACKERS[hostOf(url)];
  return tracker ? [tracker] : null;
}

// The hosts whose guide pull request work uses, whatever tracks the issues. A company's own server is
// taken by its name (github.example.com).
function originHosts(url) {
  if (!url) return [];
  const host = hostOf(url);
  const known = HOST_TRACKERS[host] || (/(^|\.)(github|gitlab|bitbucket)\./.exec(host) || [])[2];
  return known ? [known] : [];
}

// Facts the relevance rules read. `trackers` is null when unknown (the rules then ask for a decision),
// an array otherwise (possibly empty when the project has no tracker).
function detectProject(cwd, retired, io = diskIo(cwd), workspaces) {
  const dirs = packageDirs(io);
  const manifests = packageJsons(io, dirs);
  const packages = manifests.map(({ pkg }) => pkg);
  const deps = dependencyNames(packages);
  if (workspaces) {
    workspaces.dirs = dirs.slice(1);
    workspaces.ui = manifests.filter(({ dir, pkg }) => dir &&
      UI_DEPS.some((name) => Object.hasOwn(pkg.dependencies || {}, name) || Object.hasOwn(pkg.devDependencies || {}, name))).map(({ dir }) => dir);
  }
  const configured = retired && retired.trackers !== undefined;
  // `undefined` means this reader could not work the origin out, so no host's guide can be ruled out.
  const origin = io.origin();
  const trackers = configured ? retired.trackers : trackersForUrl(origin);
  const trackerSource = configured ? `configured in ${RETIRED_FILE}` : (trackers ? 'git origin' : 'not detected');
  return {
    trackers,
    trackerSource,
    host: originHosts(origin),
    ...(origin === undefined ? { hostUnknown: true } : {}),
    playwright: playwrightDeclared(packages, io)
      || PLAYWRIGHT_CONFIGS.some((f) => io.exists(f)),
    prisma: PRISMA_DEPS.some((d) => deps.has(d)) || PRISMA_FILES.some((f) => io.exists(f.split(path.sep).join('/'))),
    ui: UI_DEPS.some((d) => deps.has(d)),
    stackKnown: STACK_MANIFESTS.some((f) => io.exists(f)),
  };
}

// ---- relevance ----

// What a template path depends on: 'tracker:<name>', 'playwright', 'prisma', 'ui', 'mcp', or null (generic).
function topicOf(rel) {
  const n = rel.split(path.sep).join('/');
  if (MCP_TEMPLATES.includes(n)) return 'mcp';
  const skill = /^\.agents\/skills\/([^/]+)\//.exec(n);
  if (skill && TRACKER_SKILLS[skill[1]]) return `tracker:${TRACKER_SKILLS[skill[1]]}`;
  if (skill && SKILL_TOPICS[skill[1]]) return SKILL_TOPICS[skill[1]];
  const commandSkill = /^\.codex\/skills\/nitm-([^/]+)\//.exec(n);
  const stem = commandSkill ? commandSkill[1] : path.posix.basename(n).split('.')[0].replace(/^nitm-/, '');
  return STEM_TOPICS[stem] || null;
}

// 'add' applies to the project; 'irrelevant' does not (never added); 'review' cannot be decided from the
// project yet (never added until someone decides).
function relevanceOf(rel, facts) {
  const topic = topicOf(rel);
  if (!topic) return { status: 'add', reason: '' };
  if (topic === 'mcp') return { status: 'irrelevant', reason: 'empty MCP template, no servers configured' };
  if (topic.startsWith('tracker:')) {
    const tracker = topic.slice('tracker:'.length);
    if (facts.host?.includes(tracker)) return { status: 'add', reason: '' };
    if (facts.trackers === null) {
      return { status: 'review', reason: `tracker not detected; set "trackers" in ${RETIRED_FILE}` };
    }
    if (facts.trackers.includes(tracker)) return { status: 'add', reason: '' };
    return { status: 'irrelevant', reason: `project tracker is ${facts.trackers.join(', ') || 'none'}` };
  }
  const detected = { playwright: facts.playwright, prisma: facts.prisma, ui: facts.ui }[topic];
  if (detected) return { status: 'add', reason: '' };
  if (facts.partial) return { status: 'review', reason: 'a stack manifest could not be read' };
  if (topic === 'ui' && !facts.stackKnown) return { status: 'review', reason: 'no stack manifest found' };
  return { status: 'irrelevant', reason: TOPIC_NOTES[topic] };
}

// ---- thin wrappers ----

// The wrapper's kind and the sources it must link to: its snippet, then a same-named skill.
function wrapperSources(rel) {
  const n = rel.split(path.sep).join('/');
  const kind = WRAPPER_KINDS.find((k) => n.startsWith(k.dir + '/') &&
    (!n.slice(k.dir.length + 1).includes('/') || k.dir === '.claude/commands' && /^nitm\/[^/]+\.md$/.test(n.slice(k.dir.length + 1))));
  if (!kind) return null;
  const base = path.posix.basename(n);
  let name = base.replace(/\.(agent|instructions|prompt)\.md$/, '').replace(/\.mdc$/, '').replace(/\.md$/, '');
  if (kind.snippets === 'prompt-snippets') name = name.replace(/^nitm-/, '');
  // The deployment guide is the project's root DEPLOY.md, not a snippet.
  const root = name === 'deployment' ? 'DEPLOY.md' : null;
  const snippet = root || `.claude/${kind.snippets}/${name}.md`;
  const skill = `.agents/skills/${name}/SKILL.md`;
  return [{ rel: snippet, needle: root || `${kind.snippets}/${name}.md` }, { rel: skill, needle: skill, skillId: inventory.skills.global.includes(name) ? name : null }];
}

function bodyOf(content) {
  if (!content.startsWith('---\n')) return content;
  const end = content.indexOf('\n---', 3); // the closing delimiter; empty frontmatter ("---\n---") included
  return end < 0 ? content : content.slice(end + 4);
}

// `targets` are the sources that exist in the project, each as { rel, needle }.
// thin: links a source, with at most one short summary line, a few key points and no table or other policy
// text; inlined: more prose, a table or too many key points outside the link; diverged: links no existing source.
function auditWrapper(content, targets) {
  const linked = targets.find((t) => bodyOf(content).includes(t.needle)
    || (t.skillId && bodyOf(content).includes('`' + t.skillId + '` skill')));
  if (!linked) return { status: 'diverged', reason: `does not link ${targets.map((t) => t.rel).join(' or ')}` };
  const prose = [];
  let bullets = 0;
  // "Agent Dispatch" names the agent to activate and "Arguments" the command syntax: both are activation metadata.
  let metadata = false;
  for (const raw of bodyOf(content).split('\n')) {
    const line = raw.trim();
    if (/^#+\s/.test(line)) { metadata = /^#+\s+(agent dispatch|arguments)\b/i.test(line); continue; }
    if (metadata || line === '$ARGUMENTS') continue;
    if (!line || line.startsWith('>') || line.includes(linked.needle)
      || (linked.skillId && line.includes('`' + linked.skillId + '` skill'))) continue;
    if (/^([-*]|\d+\.)\s/.test(line)) { bullets++; continue; }
    if (/:$/.test(line) && line.split(/\s+/).length <= 3) continue; // a label such as "Key points:"
    prose.push(line);
  }
  const summaryOnly = prose.length === 1 && prose[0].split(/\s+/).length <= MAX_SUMMARY_WORDS;
  if (prose.length > 0 && !summaryOnly) {
    return { status: 'inlined', reason: `${prose.length} line(s) of policy text or table outside the link` };
  }
  if (bullets > MAX_KEY_POINTS) {
    return { status: 'inlined', reason: `${bullets} key points (max ${MAX_KEY_POINTS}); move the rest into the source` };
  }
  return { status: 'thin', reason: '' };
}

// Wrappers among the planned entries that exist in the project and are not thin. Read-only: the caller
// reports them and proposes moving the inlined content into the snippet.
function auditWrappers(cwd, plan, reader, unchecked = []) {
  const out = [];
  for (const e of plan) {
    if (e.action === 'retired') continue;
    const setting = /^\.opencode\/(agents|commands|rules)\/([^/]+)\.md$/.exec(e.rel.split(path.sep).join('/'));
    if (setting && inventory.settings.global[setting[1]].includes(setting[2])) continue;
    const sources = wrapperSources(e.rel);
    const file = path.join(cwd, e.rel);
    if (reader && sources) {
      const read = (rel) => {
        const state = reader.read(rel.split(path.sep).join('/'));
        if (state.kind === 'unreadable') unchecked.push(rel);
        return state;
      };
      const wrapper = read(e.rel);
      if (wrapper.kind !== 'file') continue;
      const states = sources.map((source) => ({ source, state: read(source.rel) }));
      if (states.some(({ state }) => state.kind === 'unreadable')) continue;
      const targets = states.filter(({ state }) => state.kind === 'file').map(({ source }) => source);
      const result = targets.length
        ? auditWrapper(wrapper.buf.toString('utf8'), targets)
        : { status: 'diverged', reason: `no ${sources[0].rel} or ${sources[1].rel} to link` };
      if (result.status !== 'thin') out.push({ rel: e.rel, status: result.status, reason: result.reason });
      continue;
    }
    if (!sources || !fs.existsSync(file)) continue;
    const targets = sources.filter((s) => fs.existsSync(path.join(cwd, s.rel)));
    const result = targets.length
      ? auditWrapper(fs.readFileSync(file, 'utf8'), targets)
      : { status: 'diverged', reason: `no ${sources[0].rel} or ${sources[1].rel} to link` };
    if (result.status !== 'thin') out.push({ rel: e.rel, status: result.status, reason: result.reason });
  }
  return out;
}

module.exports = {
  RETIRED_FILE,
  TRACKERS,
  MAX_KEY_POINTS,
  readRetired,
  parseRetired,
  retiredFor,
  detectProject,
  workspaceDirs,
  trackersForUrl,
  topicOf,
  relevanceOf,
  wrapperSources,
  auditWrapper,
  auditWrappers,
};
