'use strict';

const { parseJsonc } = require('./v7-setup.js');
const { createHash } = require('node:crypto');
const { accessSync, constants, readFileSync } = require('node:fs');
const path = require('node:path');
const globalCommands = ['autonomously', 'factory', 'implement', 'review-pr', 'review-staged', 'specify', 'tasks'];
const PROJECT_CONFIGS = ['.opencode/opencode.jsonc', '.opencode/opencode.json', 'opencode.jsonc', 'opencode.json'];
const GLOBAL_CONFIGS = ['opencode.json', 'opencode.jsonc'];
const TEMPLATE_CONFIG = PROJECT_CONFIGS[0];
const sha = (value) => createHash('sha256').update(value).digest('hex');

function sourceValues(type = 'repo', source = path.join(__dirname, '..', 'src', type)) {
  return values(readFileSync(path.join(source, TEMPLATE_CONFIG), 'utf8'));
}

function entries(scope, type, raw = sourceValues(type)) {
  const project = Object.fromEntries(Object.entries(raw).map(([name, text]) => [name, JSON.parse(text)]));
  if (scope !== 'global') return project;
  const names = globalCommands;
  return Object.fromEntries(names.map((name) => [`nitm:${name}`, {
    description: project[`nitm:${name}`].description,
    template: `Read and follow \`.claude/prompt-snippets/${name}.md\` if it exists; otherwise read and follow \`~/.config/opencode/nitm/commands/${name}.md\`.\n\n$ARGUMENTS`,
  }]));
}

// Insert at the opening brace: existing bytes, including comments and trailing
// commas, remain in their original order.
function update(text, incoming, known = {}, encoded = {}) {
  let root, commands;
  try {
    root = parseJsonc(text);
    if (root.kind !== 'object') throw new Error('root is not an object');
    const matches = root.pairs.filter(([key]) => key === 'commands');
    if (matches.length > 1 || (matches[0] && matches[0][1].kind !== 'object'))
      throw new Error('commands is not one object');
    commands = matches[0]?.[1];
  } catch (error) {
    return { text, problem: `Cannot edit OpenCode JSONC: ${error.message}`, manual: incoming, kept: [] };
  }
  const kept = [], additions = [], replacements = [];
  const plainProperty = (node) => /^"(?:[^"\\]|\\.)*"[ \t\r\n]*:[ \t\r\n]*$/.test(text.slice(node.keyStart, node.start));
  const matchesKnown = (name, raw) => {
    const earlier = known[name];
    return typeof earlier === 'function' ? earlier(raw) : earlier?.includes(raw);
  };
  const triviaEnd = (start) => {
    let i = start;
    for (;;) {
      if (/\s/.test(text[i] || '')) { i++; continue; }
      if (text.startsWith('//', i)) { const end = text.indexOf('\n', i + 2); i = end < 0 ? text.length : end; continue; }
      if (text.startsWith('/*', i)) { i = text.indexOf('*/', i + 2) + 2; continue; }
      return i;
    }
  };
  const remove = [];
  for (const name of Object.keys(known)) {
    if (Object.hasOwn(incoming, name)) continue;
    const matches = commands?.pairs.filter(([key]) => key === name) || [];
    if (!matches.length) continue;
    const node = matches[0][1];
    if (matches.length !== 1 || !plainProperty(node) || !matchesKnown(name, text.slice(node.start, node.end))) { kept.push(name); continue; }
    remove.push(name);
  }
  if (remove.length) {
    const name = remove[0], pairs = commands.pairs;
    const index = pairs.findIndex(([key]) => key === name), node = pairs[index][1];
    const after = triviaEnd(node.end);
    const before = index ? triviaEnd(pairs[index - 1][1].end) : -1;
    const comma = text[after] === ',' ? after : before;
    const edits = [{ start: node.keyStart, end: node.end, value: '' }];
    if (comma >= 0 && text[comma] === ',') edits.push({ start: comma, end: comma + 1, value: '' });
    for (const edit of edits.sort((a, b) => b.start - a.start))
      text = text.slice(0, edit.start) + text.slice(edit.end);
    const remaining = { ...known };
    delete remaining[name];
    const next = update(text, incoming, remaining, encoded);
    return { ...next, kept: [...new Set([...kept, ...next.kept])] };
  }
  for (const [name, value] of Object.entries(incoming)) {
    const desired = encoded[name] ?? JSON.stringify(value);
    const matches = commands?.pairs.filter(([key]) => key === name) || [];
    if (!matches.length) { additions.push(`${JSON.stringify(name)}: ${desired}`); continue; }
    if (matches.length !== 1 || !plainProperty(matches[0][1])) { kept.push(name); continue; }
    const node = matches[0][1], current = text.slice(node.start, node.end);
    if (current === desired) continue;
    if (matchesKnown(name, current)) replacements.push({ start: node.start, end: node.end, value: desired });
    else kept.push(name);
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const indent = (/\n([ \t]{1,16})\S/.exec(text) || [null, '  '])[1];
  if (additions.length) {
    if (commands) {
      const at = commands.start + 1;
      const value = `${eol}${indent}${indent}${additions.join(`,${eol}${indent}${indent}`)}${commands.pairs.length ? ',' : ''}`;
      replacements.push({ start: at, end: at, value });
    } else {
      const at = root.start + 1;
      const value = `${eol}${indent}\"commands\": {${eol}${indent}${indent}${additions.join(`,${eol}${indent}${indent}`)}${eol}${indent}}${root.pairs.length ? ',' : ''}`;
      replacements.push({ start: at, end: at, value });
    }
  }
  for (const edit of replacements.sort((a, b) => b.start - a.start))
    text = text.slice(0, edit.start) + edit.value + text.slice(edit.end);
  try { parseJsonc(text); } catch (error) {
    throw new Error(`OpenCode JSONC edit would be invalid: ${error.message}`);
  }
  return { text, problem: null, kept };
}

function values(text) {
  const root = parseJsonc(text);
  const commands = root.pairs?.filter(([key]) => key === 'commands') || [];
  if (root.kind !== 'object' || commands.length > 1 || (commands[0] && commands[0][1].kind !== 'object'))
    throw new Error('expected a config object with one commands object');
  const out = {};
  for (const [name, node] of commands[0]?.[1].pairs || []) {
    if (!/^nitm:[a-z0-9-]+$/.test(name)) continue;
    out[name] = Object.hasOwn(out, name) ? null : text.slice(node.start, node.end);
  }
  return out;
}

function configWritable(snap, file) {
  if (snap.kind !== 'file') return snap.kind === 'missing';
  if ((snap.mode & 0o222) === 0) return false;
  try {
    if (file) accessSync(file, constants.W_OK);
    return true;
  } catch (_) { return false; }
}

// A root config gets the commands; the separate project defaults must not define them again.
function withoutCommands(template) {
  const command = parseJsonc(template).pairs.find(([key]) => key === 'commands')?.[1];
  if (!command) return template;
  const end = /^[ \t\r\n]*,/.exec(template.slice(command.end))?.[0].length || 0;
  if (!end) throw new Error('Packaged OpenCode commands must precede another setting.');
  const start = template.lastIndexOf('\n', command.keyStart - 1) + 1;
  return template.slice(0, start) + template.slice(command.end + end).replace(/^\r?\n/, '');
}

function addMissingSettings(text, template) {
  const root = parseJsonc(text);
  const have = new Set(root.pairs.map(([key]) => key));
  const missing = parseJsonc(template).pairs.filter(([key]) => key !== 'commands' && !have.has(key));
  if (!missing.length) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const additions = missing.map(([, node]) => template.slice(node.keyStart, node.end).replace(/\r?\n/g, eol));
  const at = root.start + 1;
  return text.slice(0, at) + eol + '\t' + additions.join(`,${eol}\t`) + (root.pairs.length ? ',' : '') + text.slice(at);
}

function planConfig(scope, read, incoming, { owned = entries(scope), source = {}, own = () => true, root,
  template, relevant = () => true, fallback } = {}) {
  const { MAX_FILE_BYTES } = require('./doctor-reader.js');
  const candidates = scope === 'project' ? PROJECT_CONFIGS : GLOBAL_CONFIGS;
  const states = Object.fromEntries(candidates.map((key) => [key, read(key)]));
  let key = candidates.find((candidate) => states[candidate].kind !== 'missing') ||
    (scope === 'project' ? PROJECT_CONFIGS[0] : fallback || 'opencode.jsonc');
  if (scope === 'project' && key === TEMPLATE_CONFIG && states[key].kind === 'file') {
    const rootKey = PROJECT_CONFIGS.slice(2).find((candidate) => states[candidate].kind !== 'missing');
    if (rootKey) try {
      const local = states[key].buf.toString('utf8');
      if ((template && local === withoutCommands(template)) ||
          (!Object.keys(values(local)).length && Object.keys(values(states[rootKey].buf.toString('utf8'))).length))
        key = rootKey;
    } catch (_) { /* An unreadable config is not a reason to change precedence. */ }
  }
  const snap = states[key];
  if (snap.kind === 'missing' && !template && !Object.keys(incoming).some(relevant)) return null;
  const blocked = (reason) => ({ key, snap, incoming: Object.fromEntries(Object.entries(incoming).filter(([name]) => relevant(name))),
    problem: reason, kept: [], changes: {}, states });
  if (snap.kind === 'unsafe' || snap.nlink > 1 || !own(key))
    return blocked(`unsafe OpenCode config (${snap.reason || 'linked or outside the installation root'})`);
  if (!configWritable(snap, root && path.join(root, key))) return blocked('OpenCode config is read-only or not writable');
  const before = snap.buf?.toString('utf8') ?? '{\n}\n';
  if (snap.buf?.length > MAX_FILE_BYTES) return blocked('OpenCode config exceeds the size limit');
  if (snap.buf && !Buffer.from(before).equals(snap.buf)) return blocked('OpenCode config is not UTF-8');
  const { isShippedCommand, isShippedTemplate, crlfDigest } = require('./template-origin.js');
  const known = Object.fromEntries(Object.entries(owned).map(([name, value]) => [name, (raw) =>
    raw === JSON.stringify(value) || raw === source[name] || isShippedCommand(scope, name, sha(raw))]));
  let old;
  try { old = values(before); } catch (error) { return blocked(`Cannot edit OpenCode JSONC: ${error.message}`); }
  // Relevance gates additions, like a regular template file; explicitly deselecting
  // a command is different and can remove its exact owned entry.
  incoming = Object.fromEntries(Object.entries(incoming).filter(([name]) => Object.hasOwn(old, name) || relevant(name)));
  const fresh = snap.kind === 'missing' && template;
  const encoded = Object.fromEntries(Object.entries(incoming).map(([name, value]) =>
    [name, (fresh || old[name] === source[name]) && source[name] !== undefined ? source[name] : JSON.stringify(value)]));
  const proven = template && snap.kind === 'file' &&
    [key, ...PROJECT_CONFIGS.slice(0, 2)].some((file) =>
      isShippedTemplate(file, snap.sha256) || isShippedTemplate(file, crlfDigest(snap.buf)));
  const base = fresh ? template : proven ? addMissingSettings(before, template) : before;
  const result = update(base, incoming, known, encoded);
  if (result.problem) return blocked(result.problem);
  if (Buffer.byteLength(result.text) > MAX_FILE_BYTES) return blocked('Adding or updating the commands would exceed the OpenCode config size limit');
  const next = values(result.text);
  const changes = Object.fromEntries(Object.keys(owned)
    .filter((name) => (old[name] ?? null) !== (next[name] ?? null))
    .map((name) => [name, { before: old[name] ?? null, after: next[name] ?? null }]));
  return { key, snap, states, incoming, kept: result.kept, changes, write: result.text === before ? undefined : Buffer.from(result.text) };
}

function notice(edit) {
  const messages = edit.kept.map((name) => `Kept ${name} for review (customized or not toolkit-owned)`);
  if (edit.problem) messages.push(`${edit.problem}; file left alone. Add these commands manually: ${JSON.stringify(edit.incoming)}`);
  return messages;
}

// Roll back only the entries still in their recorded after state. A command
// edited, removed or replaced by the user since the transaction stays theirs.
function undoEdit(text, changes) {
  const current = values(text);
  const incoming = {}, known = {}, encoded = {}, kept = [];
  for (const [name, change] of Object.entries(changes)) {
    if (!/^nitm:[a-z0-9-]+$/.test(name) ||
        ![change.before, change.after].every((value) => value === null || typeof value === 'string'))
      throw new Error('Invalid recorded OpenCode command change.');
    const raw = current[name];
    if (raw === null || (raw ?? null) !== change.after) {
      if (raw === null || (raw ?? null) !== change.before) kept.push(name);
      continue;
    }
    known[name] = [change.after];
    if (change.before !== null) {
      incoming[name] = {};
      encoded[name] = change.before;
    }
  }
  const next = update(text, incoming, known, encoded);
  if (next.problem) throw new Error(next.problem);
  return { text: next.text, kept: [...new Set([...kept, ...next.kept])] };
}

module.exports = { update, entries, values, sourceValues, planConfig, notice, undoEdit, configWritable, withoutCommands, PROJECT_CONFIGS, GLOBAL_CONFIGS, TEMPLATE_CONFIG };
