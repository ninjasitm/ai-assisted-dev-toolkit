'use strict';

// Engine-backed setup steps shared by install, patch and upgrade:
//   roadmapStep  has the verified engine create or safely refresh the docs/roadmap.json and
//                docs/roadmap.md pair (FR-6). The engine never overwrites conflicting content.
//   detectInheritedDcp  reports Dynamic Context Pruning registrations in project, user or
//                OPENCODE_CONFIG files with the owner's remediation; it never edits any of them.

const fs = require('fs');
const os = require('os');
const path = require('path');
const engineMod = require('./engine.js');

// The oldest release `upgrade` runs. Older ones ignore flags and records this release relies on.
const MIN_VERSION = '7.0.0';

// Bounded report of the engine's roadmap bootstrap. write=false is the engine's read-only dry run.
function roadmapStep(cwd, engine, { write, run = engineMod.runEngine } = {}) {
  if (!engine || engine.status !== 'verified') {
    return { status: 'deferred', reason: engine ? engine.reason : 'no engine', wrote: [] };
  }
  const args = ['roadmap', 'bootstrap', '--root', cwd];
  if (write) args.push('--write');
  const r = run(engine, args, { cwd });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch (_) { /* reported below */ }
  if (!out || typeof out !== 'object') return { status: 'failed', code: r.status, reason: 'engine returned no JSON outcome', wrote: [] };
  return {
    status: r.status === 0 ? 'ok' : 'needs-resolution',
    code: r.status,
    outcome: out.outcome,
    roadmap: out.status,
    wrote: Array.isArray(out.wrote) ? out.wrote : [],
    actions: Array.isArray(out.requiredActions) ? out.requiredActions.slice(0, 10) : [],
    findings: Array.isArray(out.findings) ? out.findings.length : 0,
    message: typeof out.message === 'string' ? out.message : undefined,
  };
}

// ---- Usage statistics: the engine decides; setup only asks and says. ----

const ANALYTICS = 'npx nitm-ai-assisted-dev-toolkit engine run -- analytics';

// The engine turns them on only for a user who never had settings. Whatever goes wrong, setup goes on.
function statisticsStep(cwd, engine, { write, run = engineMod.runEngine } = {}) {
  const off = (why) => `Usage statistics are off (${why}). Turn them on with: ${ANALYTICS} on`;
  if (!engine || engine.status !== 'verified') return off("the engine can't run here");
  let out;
  try {
    const r = run(engine, ['analytics', 'setup', '--root', cwd, ...(write ? [] : ['--dry-run'])], { cwd, timeout: 20000 });
    out = JSON.parse(r.stdout);
    if (r.status !== 0 || typeof out.enabled !== 'boolean') out = null;
  } catch (_) { out = null; }
  if (!out) return off("they couldn't be set up, for example because this folder isn't a Git repository");
  if (!out.enabled) return off('setup leaves an earlier choice as it is');
  return `Usage statistics ${out.changed && !write ? 'would be turned on' : 'are on'}. They stay on this computer. Turn them off with: ${ANALYTICS} off. Erase them with: ${ANALYTICS} erase`;
}

// ---- Inherited DCP registrations (FR-9): report with the owner's remediation; never edit. ----

// Only these package names are DCP registrations. Matching is by exact canonical name, never by
// substring, so unrelated plugins and any other string in a config cannot match.
const DCP_PACKAGES = Object.freeze([
  '@tarquinen/opencode-dcp', 'opencode-dcp',
  '@tarquinen/opencode-dynamic-context-pruning', 'opencode-dynamic-context-pruning',
]);
// What is printed in place of any URL, path or git specifier that names DCP: never the raw text.
const NON_REGISTRY_ENTRY = '[non-registry plugin specifier, redacted]';
const MAX_CONFIG_BYTES = 1 << 20;
const MAX_JSONC_DEPTH = 64;
const JSONC_NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const JSONC_LITERAL = /(?:true|false|null)/y;
const REGISTRY_SPEC = /^((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*)(?:@[^\s/?#:]*)?$/i;

// Reads JSONC: comments, trailing commas and a leading BOM. Objects and arrays become tagged nodes
// so keys stay in document order; every other value is opaque. Throws SyntaxError on anything else.
function parseJsonc(text, { strict = false } = {}) {
  let i = !strict && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const fail = (what) => { throw new SyntaxError(`invalid JSONC: ${what} at offset ${i}`); };
  const ws = () => {
    for (;;) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
      if (!strict && c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
      if (!strict && c === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) fail('unterminated comment');
        i = end + 2;
        continue;
      }
      return;
    }
  };
  const string = () => {
    if (text[i] !== '"') fail('expected string');
    let j = i + 1;
    while (j < text.length && text[j] !== '"') {
      if (text[j] === '\\') j++;
      j++;
    }
    if (j >= text.length) fail('unterminated string');
    let value;
    try { value = JSON.parse(text.slice(i, j + 1)); } catch (_) { fail('invalid string'); }
    i = j + 1;
    return value;
  };
  // Nodes carry their source span so a config can be edited without rewriting the rest of it.
  const value = (depth) => {
    if (depth > MAX_JSONC_DEPTH) fail('nesting too deep');
    ws();
    const start = i;
    const node = read(depth);
    node.start = start;
    node.end = i;
    return node;
  };
  const read = (depth) => {
    const c = text[i];
    if (c === '"') return { kind: 'string', value: string() };
    if (c === '{') {
      i++;
      const pairs = [];
      for (;;) {
        ws();
        if (text[i] === '}') { i++; return { kind: 'object', pairs }; }
        const keyStart = i;
        const key = string();
        ws();
        if (text[i] !== ':') fail('expected :');
        i++;
        const child = value(depth + 1);
        child.keyStart = keyStart;
        pairs.push([key, child]);
        ws();
        if (text[i] === ',') { i++; ws(); if (strict && text[i] === '}') fail('trailing comma'); continue; }
        if (text[i] === '}') { i++; return { kind: 'object', pairs }; }
        fail('expected , or }');
      }
    }
    if (c === '[') {
      i++;
      const items = [];
      for (;;) {
        ws();
        if (text[i] === ']') { i++; return { kind: 'array', items }; }
        items.push(value(depth + 1));
        ws();
        if (text[i] === ',') { i++; ws(); if (strict && text[i] === ']') fail('trailing comma'); continue; }
        if (text[i] === ']') { i++; return { kind: 'array', items }; }
        fail('expected , or ]');
      }
    }
    JSONC_LITERAL.lastIndex = i;
    let m = JSONC_LITERAL.exec(text);
    if (m) { i += m[0].length; return { kind: 'other' }; }
    JSONC_NUMBER.lastIndex = i;
    m = JSONC_NUMBER.exec(text);
    if (m) { i += m[0].length; return { kind: 'other' }; }
    return fail('unexpected token');
  };
  const root = value(0);
  ws();
  if (i !== text.length) fail('trailing content');
  return root;
}

// Plugin specifiers from the top-level "plugin" or "plugins" key only. A tuple form ["name", options] or an
// object form { "package": "name" } contributes its name; options are never read.
function pluginSpecs(root) {
  if (!root || root.kind !== 'object') return [];
  const out = [];
  for (const [key, node] of root.pairs) {
    if (key !== 'plugin' && key !== 'plugins') continue;
    const items = node.kind === 'array' ? node.items : [node];
    for (const item of items) {
      // "name", ["name", options] or { "package": "name", "options": {} }.
      let spec = item.kind === 'array' ? item.items[0] : item;
      if (item.kind === 'object') spec = (item.pairs.find(([name]) => name === 'package') || [])[1];
      if (spec && spec.kind === 'string') out.push(spec.value);
    }
  }
  return out;
}

// Canonical identity of one specifier, or null when it is not DCP. A returned value is either a
// fixed DCP package name or NON_REGISTRY_ENTRY; the specifier text itself is never returned.
function dcpIdentity(spec) {
  const s = spec.trim();
  if (!s) return null;
  const m = REGISTRY_SPEC.exec(s);
  if (m) {
    const name = m[1].toLowerCase();
    return DCP_PACKAGES.includes(name) ? name : null;
  }
  // URL, path or git specifier: only its final path segment is compared (userinfo, query and
  // fragment never reach the output).
  const last = s.split(/[?#]/)[0].replace(/\/+$/, '').split(/[\\/:]/).pop().replace(/\.git$/i, '').replace(/@[^@]*$/, '').toLowerCase();
  return DCP_PACKAGES.some((p) => p.split('/').pop() === last) ? NON_REGISTRY_ENTRY : null;
}

function dcpLocations({ cwd, home, env }) {
  const xdg = env.XDG_CONFIG_HOME || (home && path.join(home, '.config'));
  const list = [];
  for (const name of ['opencode.jsonc', 'opencode.json']) {
    list.push({ owner: 'project', file: path.join(cwd, '.opencode', name) });
    list.push({ owner: 'project', file: path.join(cwd, name) });
    if (xdg) list.push({ owner: 'user', file: path.join(xdg, 'opencode', name) });
  }
  if (env.OPENCODE_CONFIG) list.push({ owner: 'environment', file: path.resolve(cwd, env.OPENCODE_CONFIG) });
  return list;
}

const DCP_REMEDIATION = {
  project: 'project configuration (yours): remove the entry yourself; install and patch keep customized files and never edit it',
  user: 'user or global configuration (operator-owned): remove the entry there yourself; the toolkit never edits it',
  environment: 'file named by OPENCODE_CONFIG (operator-owned): remove the entry there yourself; the toolkit never edits it',
};

// Read-only. `found` lists registrations with canonical `entries` only (see dcpIdentity); `unchecked`
// lists locations that exist but could not be read and parsed, so absence is never claimed for them.
function detectInheritedDcp(cwd, { home = os.homedir(), env = process.env } = {}) {
  const found = [];
  const unchecked = [];
  const seen = new Set();
  for (const loc of dcpLocations({ cwd, home, env })) {
    if (seen.has(loc.file)) continue;
    seen.add(loc.file);
    let st;
    try { st = fs.statSync(loc.file); } catch (ex) {
      if (ex.code === 'ENOENT' || ex.code === 'ENOTDIR') continue;
      unchecked.push({ ...loc, reason: ex.code || 'unreadable' });
      continue;
    }
    if (!st.isFile()) { unchecked.push({ ...loc, reason: 'not a regular file' }); continue; }
    if (st.size > MAX_CONFIG_BYTES) { unchecked.push({ ...loc, reason: 'too large to check' }); continue; }
    let root;
    try { root = parseJsonc(fs.readFileSync(loc.file, 'utf8')); } catch (ex) {
      unchecked.push({ ...loc, reason: ex instanceof SyntaxError ? 'unparseable JSONC' : (ex.code || 'unreadable') });
      continue;
    }
    const entries = [...new Set(pluginSpecs(root).map(dcpIdentity).filter(Boolean))];
    if (entries.length) found.push({ ...loc, entries, remediation: DCP_REMEDIATION[loc.owner] });
  }
  return { found, unchecked };
}

module.exports = {
  MIN_VERSION,
  DCP_PACKAGES, NON_REGISTRY_ENTRY,
  roadmapStep, statisticsStep, detectInheritedDcp,
  parseJsonc, dcpIdentity,
};
