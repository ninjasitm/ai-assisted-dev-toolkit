'use strict';

// upgrade-review: turns the files an upgrade held back into merge drafts, one summary and one approval.
// Prepare writes only to a private state folder. Apply writes exactly the reviewed drafts.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { brotliDecompressSync } = require('node:zlib');
const { hostCommand } = require('./host-command.js');
const { ownPaths } = require('./project-path.js');
const { crlfDigest, preserveCRLF } = require('./template-origin.js');
const { upgradeHandoff: RECORD, data } = require('./earlier-upgrade.js');

const SRC = path.join(__dirname, '..', 'src');
const PLACEHOLDER = /\{\{([A-Za-z0-9_]+)\}\}/g;
const MARKERS = /^(<{7} yours|>{7} new release)$/m;
const PAGE = '```json\n';
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
// What was reviewed; the choices are added by the first apply.
const tokenOf = (state) => sha(JSON.stringify({ ...state, token: undefined, choices: undefined }));
const clean = (text) => String(text).replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, ' ');
const lf = (text) => text.replace(/\r\n/g, '\n');
// The name a rule has in every tool: testing.md, testing.mdc and testing.instructions.md.
const ruleName = (key) => path.posix.basename(key).replace(/(\.(instructions|prompt|agent))?\.mdc?$/, '');
const byRule = (a, b) => ruleName(a).localeCompare(ruleName(b)) || a.localeCompare(b);

function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  let result;
  try { result = spawnSync(...hostCommand('git', args, { cwd, env, maxBuffer: 64 * 1024 * 1024 })); } catch (error) { result = { error }; }
  if (result.error) throw new Error('upgrade-review needs git (for git merge-file). Install Git and run it again; nothing was written.');
  return result;
}

function readRecord(root, cli) {
  const state = cli.pathState(root, RECORD);
  if (state.kind === 'missing') return null;
  if (state.kind !== 'file' || state.nlink !== 1 || !ownPaths(root)(RECORD)) throw new Error(`${RECORD} is linked or not a plain file. Nothing was written.`);
  const text = state.buf.toString('utf8');
  const start = text.indexOf(PAGE) + PAGE.length;
  const end = text.indexOf('\n```', start);
  let parsed;
  try { parsed = JSON.parse(text.slice(start, end)); } catch (_) { /* refused below */ }
  if (start < PAGE.length || !Array.isArray(parsed?.files) || parsed.files.some((entry) => typeof entry?.path !== 'string'))
    throw new Error(`${RECORD} holds no readable list. Nothing was written.`);
  return { state, parsed, replace: (value) => text.slice(0, start) + data(value) + text.slice(end) };
}

// The private folder of this project, outside it.
function stateDir(root) {
  const base = path.resolve(os.homedir(), '.local', 'state'); // where the toolkit's other private state is
  const inside = (dir) => dir === root || dir.startsWith(root + path.sep);
  if (inside(base)) throw new Error('The state folder would be inside the project. Nothing was written.');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  let dir = fs.realpathSync(base);
  for (const [i, name] of ['nitm-ai-assisted-dev-toolkit', 'upgrade-review', sha(root).slice(0, 32)].entries()) {
    dir = path.join(dir, name);
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const found = fs.lstatSync(dir);
    if (!found.isDirectory() || (i && process.platform !== 'win32' && found.mode & 0o077)) throw new Error(`Unsafe state folder: ${dir}`);
  }
  if (inside(dir)) throw new Error('The state folder would be inside the project. Nothing was written.');
  return dir;
}
function put(dir, key, content) {
  const file = path.join(dir, key);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const bytes = Buffer.from(content);
  if (readOwn(file)?.equals(bytes)) return;
  const temp = `${file}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file); // whole or not at all
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
function readOwn(file) {
  try { return fs.lstatSync(file).isFile() ? fs.readFileSync(file) : null; } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

// The drafts hold copies of project files; they go once nothing is left to review.
const discard = (dir) => fs.rmSync(dir, { recursive: true, force: true });

// A project file that can be merged, or why not.
function readProject(root, key, cli, own) {
  if (!own(key)) return { reason: 'link, mount or another repository on the way' };
  const state = cli.pathState(root, key);
  if (state.kind === 'missing') return { reason: 'missing' };
  if (state.kind !== 'file' || state.nlink !== 1) return { reason: 'link or not a plain file' };
  const text = state.buf.toString('utf8');
  if (text.includes('\0') || !Buffer.from(text).equals(state.buf)) return { reason: 'not UTF-8 text' };
  const crlf = text.includes('\r\n');
  if (lf(text).includes('\r') || (crlf && !crlfDigest(state.buf))) return { reason: 'mixed line endings' };
  return { state, crlf, text: lf(text) };
}

// A project line that is this template line, split at its placeholders, with values in them.
const lineOf = (parts) => new RegExp(`^${parts.map((part, i) => (i % 2 ? '(.+?)' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}$`);

// Which project lines fill the old template's placeholder lines, and every value they show.
function match(key, old, mine, values, unsure) {
  const template = new Set(old.split('\n'));
  const theirs = mine.split('\n');
  const found = new Map();
  for (const line of template) {
    const parts = line.split(PLACEHOLDER);
    // A line with next to no text of its own would match anything.
    if (parts.length < 2 || parts.filter((_, i) => !(i % 2)).join('').replace(/\s/g, '').length < 3) continue;
    const pattern = lineOf(parts);
    const candidates = new Set();
    theirs.forEach((candidate, at) => {
      const hit = (candidate === line || !template.has(candidate)) && pattern.exec(candidate);
      if (!hit) return;
      candidates.add(candidate);
      hit.slice(1).forEach((value, i) => {
        const name = parts[i * 2 + 1];
        if (value.includes('{{') || !value.trim()) return;
        if (!values.has(name)) values.set(name, new Map());
        if (!values.get(name).has(value)) values.get(name).set(value, `${key}:${at + 1}`);
      });
    });
    if (candidates.size === 1) found.set(line, [...candidates][0]);
    // Nothing says which line is meant, so these names get no value anywhere.
    else if (candidates.size > 1) parts.forEach((name, i) => { if (i % 2) unsure.add(name); });
  }
  return found;
}

// Whether a value can stand where this line has its placeholder without breaking inline code, a table or a link.
function fits(value, line, at) {
  if (value.includes('`') || (value.includes('|') && line.trimStart().startsWith('|'))) return false;
  const before = line.slice(0, at);
  if (/\]\([^)]*$/.test(before)) return !/[\s()<>]/.test(value); // a link's address
  return !(/\[[^\]]*$/.test(before) && /[[\]]/.test(value)); // a link's text
}

// The old and new templates with the project's values in them.
function fill(file, values, unsure) {
  const before = new Set(file.old.split('\n'));
  const inserted = [];
  const old = file.old.split('\n').map((line) => file.found.get(line) ?? line).join('\n');
  const neu = file.neu.split('\n').map((line) => {
    if (before.has(line)) return file.found.get(line) ?? line;
    const used = [];
    const filled = line.replace(PLACEHOLDER, (all, name, at) => {
      if (unsure.has(name) || values.get(name)?.size !== 1) return all;
      const [[value, source]] = values.get(name);
      if (!fits(value, line, at)) return all;
      used.push({ name, value, source });
      return value;
    });
    inserted.push(...used.map((use) => ({ ...use, line: filled })));
    return filled;
  }).join('\n');
  return { old, neu, inserted };
}

function merge(dir, mine, old, neu) {
  const work = fs.mkdtempSync(path.join(dir, 'work-'));
  try {
    for (const [name, text] of [['mine', mine], ['old', old], ['new', neu]]) put(work, name, text);
    const result = git(work, ['-c', 'merge.conflictStyle=merge', 'merge-file', '-p', '-L', 'yours', '-L', 'old release', '-L', 'new release', 'mine', 'old', 'new']);
    if (result.status === null || result.status > 127) throw new Error(`git merge-file failed: ${String(result.stderr).trim()}`);
    return { text: result.stdout.toString('utf8'), conflicted: result.status > 0 };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// Nonblank lines, with how often each appears.
function counts(text) {
  const out = new Map();
  for (const line of text.split('\n')) if (line.trim()) out.set(line, (out.get(line) || 0) + 1);
  return out;
}
const times = (map, line) => map.get(line) || 0;
function compare(file) {
  const [template, old, neu, mine, draft] = [file.template, file.old, file.neu, file.mine, file.draft].map(counts);
  return {
    // Theirs is whatever the old template does not have as it stands, the lines they filled in included.
    dropped: [...mine.keys()].filter((l) => Math.min(times(mine, l) - times(template, l), times(mine, l) - times(draft, l)) > 0),
    returned: [...old.keys()].filter((l) => Math.min(times(old, l), times(draft, l)) > times(mine, l)),
    notTaken: [...neu.keys()].filter((l) => times(neu, l) > Math.max(times(old, l), times(draft, l))),
    removed: [...template.keys()].reduce((sum, l) => sum + Math.max(0, Math.min(times(template, l), times(mine, l)) - times(draft, l)), 0),
  };
}
function rewritten(old, mine) {
  // Fences and rules match anything, so only lines with words say what was kept.
  const words = (text) => new Map([...counts(text)].filter(([line]) => /[\p{L}\p{N}]/u.test(line)));
  const before = words(old), after = words(mine);
  const total = [...before.values()].reduce((a, b) => a + b, 0);
  const kept = [...before].reduce((sum, [line, n]) => sum + Math.min(n, times(after, line)), 0);
  return kept < total / 10;
}

// Enough of a value to recognise it; the diffs have all of it.
const brief = (value) => (value.length > 60 ? `${value.slice(0, 60).trimEnd()}…` : value);

// A heading that only names its section. One that reads like a rule is listed with the rest.
const titleOnly = (line) => /^#{1,6}\s/.test(line.trim()) && line.trim().split(/\s+/).length <= 7 &&
  !/\b(must|never|always|only|no|not|don't|require[ds]?|mandatory|approv\w*|ask|before|after|forbidden|avoid)\b|[.!]|\{\{/i.test(line);

// The project's lines that are certainly an old toolkit line with only its values filled in, with those values.
// Anything less certain counts as written by the user. `seen` are all the project's distinct lines.
function filledIn(file, seen) {
  const out = new Map();
  const old = file.old.split('\n');
  file.template.split('\n').forEach((line, i) => {
    const parts = line.split(PLACEHOLDER);
    // Without words of its own, a template line proves nothing about who wrote the text.
    if (old[i] === line || (parts.filter((_, j) => !(j % 2)).join('').match(/[\p{L}\p{N}]/gu) || []).length < 3) return;
    const values = lineOf(parts).exec(old[i])?.slice(1);
    // A placeholder at the end takes any added words too: a long value must be found on another line as well.
    const value = (text) => text.trim().split(/\s+/).length <= 4 || seen.filter((other) => other.includes(text)).length > 1;
    if (values?.every(value)) out.set(old[i], values);
  });
  return out;
}

// Lines under their file, each path once.
const byFile = (map) => [...map].sort(([a], [b]) => byRule(a, b))
  .flatMap(([file, list]) => [`${file}:`, ...list.map((line) => `- ${line.trim().replace(/^-\s+/, '')}`)]);
const total = (map) => [...map.values()].reduce((sum, list) => sum + list.length, 0);

// File names under their folder.
function folders(list) {
  const out = new Map();
  for (const { path: key } of list) {
    const folder = path.posix.dirname(key);
    out.set(folder, [...(out.get(folder) || []), path.posix.basename(key)]);
  }
  return [...out].sort(([a], [b]) => a.localeCompare(b))
    .map(([folder, names]) => `- ${folder === '.' ? '(top)' : `${folder}/`}: ${names.sort().join(', ')}`);
}

function summarize(state, files) {
  const of = (kind) => files.filter((file) => file.kind === kind).sort((a, b) => byRule(a.path, b.path));
  const out = [];
  const section = (title, rows, count = rows.length) => {
    if (rows.length) out.push(`## ${title} (${count})`, ...rows.map(clean), '');
  };

  const merged = [...of('merged'), ...of('same'), ...of('declined')].sort((a, b) => byRule(a.path, b.path));
  const seen = [...new Set(merged.flatMap((file) => file.mine.split('\n')))];
  // Each maps a file to its lines.
  const own = new Map(), gone = new Map(), still = new Map(), returned = new Map(), notTaken = new Map(), wrote = new Map();
  const values = new Map(), unfilled = new Map();
  const add = (map, key, item) => map.set(key, (map.get(key) || new Set()).add(item));
  const list = (map, file, line) => map.set(file, [...(map.get(file) || []), line]);
  let removed = 0;
  for (const file of merged) {
    const found = compare(file);
    removed += found.removed;
    const filled = filledIn(file, seen);
    for (const line of found.dropped) {
      const used = filled.get(line);
      list(!used ? own : used.every((value) => file.draft.includes(value)) ? still : gone, file.path, line);
    }
    for (const line of found.returned) list(returned, file.path, line);
    for (const line of found.notTaken) if (!titleOnly(line)) list(notTaken, file.path, line);
    const draft = counts(file.draft), mine = counts(file.mine), old = counts(file.old), neu = counts(file.neu);
    for (const line of draft.keys()) if (![mine, old, neu].some((known) => known.has(line))) list(wrote, file.path, line);
    for (const use of file.inserted)
      if (times(draft, use.line) > times(mine, use.line)) add(values, `${use.name} = ${brief(use.value)} (from ${use.source})`, file.path);
    for (const [, name] of file.draft.matchAll(PLACEHOLDER)) if (!file.mine.includes(`{{${name}}}`)) add(unfilled, name, file.path);
  }
  const rows = (map) => [...map].map(([key, files]) => `- ${key.trim()} — ${[...files].join(', ')}`);
  const lineSection = (title, map) => section(title, byFile(map), total(map));
  lineSection('Lines you wrote that the drafts drop', own);
  const filledCount = total(gone) + total(still);
  section('Toolkit lines you had filled in, removed or reworded by the release', [
    ...(gone.size ? ['Their value no longer appears in the file:', ...byFile(gone)] : []),
    ...(still.size ? ['Their value still appears in the file:', ...byFile(still)] : []),
  ], filledCount);
  lineSection('Deleted toolkit lines that return', returned);
  lineSection('New release wording left out: your version of that passage stays', notTaken);
  lineSection('Lines your agent wrote', wrote);
  section('Placeholders left unfilled', [...unfilled].map(([name, list]) => `- {{${name}}} in ${[...list].join(', ')}`));
  section('Values inserted', rows(values));
  out.push(`Old toolkit lines removed: ${removed} (old release text that the merged files no longer have).`, '');

  const names = (title, list) => section(title, folders(list), list.length);
  names('Merged', of('merged'));
  if (of('same').length) out.push(`## No change: your file already is the merge (${of('same').length})`, '');
  names('Your version stays, though the release has new lines', of('declined'));
  // Nothing changes in these, so the release's lines are counted, not listed.
  section('Keep yours: mostly rewritten', of('keep').map((file) =>
    `- ${file.path}: your version stays; ${compare(file).notTaken.length} new-release lines not taken; diff: diffs/${file.path}.diff`));
  names('Unresolved conflicts', of('conflict'));
  section('By hand', of('hand').map((file) => `- ${file.path}: ${file.reason}`));
  const kept = of('kept').map((file) => `- ${file.path}${file.newPath ? `, now ${file.newPath}` : ''}`);
  section('Kept, not reviewed', kept.length ? ["Approving keeps these as they are; edits in an old command file don't reach its new one.", ...kept] : [], kept.length);

  const change = of('merged').length, stay = ['same', 'declined', 'keep', 'kept'].reduce((sum, kind) => sum + of(kind).length, 0);
  const open = of('conflict').length, hand = of('hand').length, dropped = total(own);
  const opening = [`${change} file${change === 1 ? ' changes' : 's change'} and ${stay} stay${stay === 1 ? 's as it is' : ' as they are'}.`,
    hand || open ? `${[hand && `${hand} need${hand === 1 ? 's' : ''} a proposal by hand`, open && `${open} still ha${open === 1 ? 's a conflict' : 've conflicts'}`].filter(Boolean).join(' and ')}.` : '',
    dropped ? `${dropped} of the lines you wrote ${dropped === 1 ? 'is' : 'are'} dropped, listed directly below.` : 'None of the lines you wrote are dropped.',
    filledCount ? `${filledCount} toolkit line${filledCount === 1 ? ' you had filled in is' : 's you had filled in are'} removed or reworded by the release.` : ''];
  return `${[`# Upgrade review to ${state.to} (${state.layout})`, '', opening.filter(Boolean).join(' '), '', ...out].join('\n').trim()}\n`;
}

function readArchive() {
  const file = path.join(__dirname, 'earlier-template-text.json.br');
  try { return JSON.parse(brotliDecompressSync(fs.readFileSync(file))); } catch (error) {
    throw new Error(`${file} is missing or damaged (${error.message}). Reinstall the toolkit release; nothing was written.`);
  }
}

function prepare(root, type, cli) {
  const record = readRecord(root, cli);
  if (!record?.parsed.files.length) {
    discard(stateDir(root));
    return console.log(`No files to review in ${RECORD}: nothing to review.`);
  }
  git(root, ['--version']);
  const archive = readArchive();
  const shipped = new Map(cli.templateFiles(type).map((rel) => [cli.installName(rel).split(path.sep).join('/'), path.join(SRC, type, rel)]));
  const own = ownPaths(root);
  const dir = stateDir(root);
  let previous = new Map();
  try { previous = new Map(JSON.parse(readOwn(path.join(dir, 'state.json'))).files.map((file) => [file.path, file])); } catch (_) { /* first run */ }

  const values = new Map(), unsure = new Set(), sources = new Map();
  // Every old file the project still has tells what its values are.
  const source = (version, key) => {
    const id = `${version}:${key}`;
    if (!sources.has(id)) {
      const project = readProject(root, key, cli, own);
      const old = lf(archive.blobs[archive.versions[version][type][key]]);
      sources.set(id, { ...project, old, found: project.reason ? new Map() : match(key, old, project.text, values, unsure) });
    }
    return sources.get(id);
  };
  for (const version of new Set(record.parsed.files.map((entry) => entry.version))) {
    if (Object.hasOwn(archive.versions, version)) for (const key of Object.keys(archive.versions[version][type] || {}).sort()) source(version, key);
  }

  const files = record.parsed.files.map((entry) => {
    const key = entry.path;
    const as = (kind, more) => ({ path: key, kind, ...more });
    const hand = (reason) => as('hand', { reason });
    if (path.posix.isAbsolute(key) || path.win32.isAbsolute(key)) return hand('global file, outside this project');
    if (key.includes('\\') || key.split('/').some((part) => ['', '.', '..', '.git'].includes(part))) return hand('not a plain project path');
    if (entry.stillShipped === false || entry.newPath) return as('kept', { newPath: entry.newPath });
    if (entry.reason) return hand(entry.reason);
    if (!Object.hasOwn(archive.versions, entry.version)) return hand('unknown version');
    if (!Object.hasOwn(archive.versions[entry.version][type] || {}, key) || !shipped.has(key)) return hand('not a template of both releases');
    const project = source(entry.version, key);
    if (project.reason) return hand(project.reason);
    const release = lf(fs.readFileSync(shipped.get(key), 'utf8'));
    const mine = project.text, before = project.state.sha256;
    // Values found elsewhere may change between runs; that alone must not discard resolved work.
    const inputs = sha(JSON.stringify([before, entry.version, project.old, release]));
    const last = previous.get(key);
    const edited = last?.inputs === inputs ? readOwn(path.join(dir, 'drafts', key)) : null;
    const filled = (edited && last.filled) || fill({ ...project, neu: release }, values, unsure);
    const { old, neu, inserted } = filled;
    let draft, keep = false;
    if (edited) {
      draft = lf(edited.toString('utf8'));
      keep = last.keep;
    } else if (last?.draft === before) {
      draft = mine; // already applied
    } else {
      const result = merge(dir, mine, old, neu);
      keep = result.conflicted && rewritten(old, mine);
      draft = keep ? mine : result.text;
    }
    const bytes = preserveCRLF(Buffer.from(draft), project.crlf);
    const text = { template: project.old, old, neu, mine, draft, inserted, bytes: project.state.buf };
    let kind = MARKERS.test(draft) ? 'conflict' : draft !== mine ? 'merged' : keep ? 'keep'
      : compare(text).notTaken.length ? 'declined' : 'same'; // declined: unchanged, though the release has more
    let reason;
    if (kind !== 'conflict' && key.endsWith('.json')) {
      try { JSON.parse(draft); } catch (_) { [kind, reason] = ['hand', 'merged JSON does not parse']; }
    }
    put(dir, `drafts/${key}`, bytes);
    return as(kind, { reason, before, mode: project.state.mode, draft: sha(bytes), inputs, keep, filled, text });
  });

  fs.rmSync(path.join(dir, 'diffs'), { recursive: true, force: true });
  fs.rmSync(path.join(dir, 'yours'), { recursive: true, force: true });
  for (const file of files) {
    if (!['merged', 'keep', 'declined'].includes(file.kind)) continue;
    // Where the file stays as it is, the diff shows what the release would have been.
    const unchanged = file.kind !== 'merged';
    put(dir, `yours/${file.path}`, file.text.bytes);
    if (unchanged) put(dir, `release/${file.path}`, file.text.neu);
    const other = `${unchanged ? 'release' : 'drafts'}/${file.path}`;
    const diff = git(dir, ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-color', '--no-ext-diff', '--', `yours/${file.path}`, other]);
    put(dir, `diffs/${file.path}.diff`, diff.stdout);
  }
  fs.rmSync(path.join(dir, 'release'), { recursive: true, force: true });

  const state = { schema: 1, root, layout: type, to: cli.packageVersion(), record: record.parsed.files,
    files: files.map(({ text, ...file }) => file) };
  const open = files.filter((file) => file.kind === 'conflict');
  if (!open.length) state.token = tokenOf(state);
  const summary = summarize(state, files.map(({ text, ...file }) => ({ ...file, ...text })));
  put(dir, 'summary.md', summary);
  put(dir, 'state.json', JSON.stringify(state));
  console.log(summary);
  console.log(`Drafts, diffs and this summary: ${dir}`);
  if (open.length) {
    console.log(`${open.length} drafts still have conflict markers. Resolve them, then run this again:`);
    for (const file of open) console.log(`  ${path.join(dir, 'drafts', file.path)}`);
    process.exitCode = 1;
    return;
  }
  if (files.every((file) => file.kind === 'same')) console.log('No decision is needed: apply with --expect.');
  console.log(`Review token: ${state.token}`);
}

// Replaces one reviewed file, only while it is still what was reviewed. The mode stays.
function replace(root, key, reviewed, content, cli) {
  const file = path.join(root, ...key.split('/'));
  const temp = `${file}.nitm-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(temp, reviewed.mode);
    if (!cli.sameState(reviewed, cli.pathState(root, key))) throw new Error(`${key} changed. Run upgrade-review again.`);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// Removes the emptied list, with a copy among the backups. Skills still listed keep it.
function removeRecord(root, record, state, backups, cli, copy = state.buf) {
  if (record.skills?.length) return;
  const backup = path.join(root, backups || backupFolder(root), ...RECORD.split('/'));
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.writeFileSync(backup, copy, { flag: 'wx', mode: state.mode });
  cli.unlinkReviewed(root, RECORD, state);
}

// A new folder for this run's backups; an existing one is never reused.
function backupFolder(root) {
  const own = ownPaths(root);
  if (!own('.nitm/backups')) throw new Error('.nitm/backups is linked or not this project\'s own. Nothing was written.');
  fs.mkdirSync(path.join(root, '.nitm', 'backups'), { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
  for (let n = 1; ; n++) {
    const key = `.nitm/backups/upgrade-review-${stamp}${n > 1 ? `-${n}` : ''}`;
    try {
      fs.mkdirSync(path.join(root, key));
      return key;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

function apply(root, flags, type, cli) {
  const dir = stateDir(root);
  const record = readRecord(root, cli);
  let state;
  try { state = JSON.parse(readOwn(path.join(dir, 'state.json'))); } catch (_) { /* refused below */ }
  if (!record?.parsed.files.length) {
    // An apply interrupted after its last entry still has its token here.
    if (record && state?.token === flags.expect) removeRecord(root, record.parsed, record.state, null, cli);
    discard(dir);
    return console.log(`No files left in ${RECORD}: nothing to apply.`);
  }
  if (!state || state.token !== flags.expect || tokenOf(state) !== flags.expect || state.root !== root ||
      state.layout !== type || state.to !== cli.packageVersion())
    throw new Error('The token does not match the last review. Run upgrade-review again; nothing was written.');
  const named = (list, key) => list.some((name) => key === name || key.startsWith(`${name}/`));
  const skip = flags.skipPath || [], keep = flags.keep || [];
  for (const name of [...skip, ...keep])
    if (!state.files.some((file) => named([name], file.path))) throw new Error(`"${name}" is not on the list. Nothing was written.`);
  const reviewed = new Set(state.record.map((entry) => JSON.stringify(entry)));
  const extra = record.parsed.files.find((entry) => !reviewed.has(JSON.stringify(entry)));
  if (extra) throw new Error(`The entry for ${clean(extra.path)} is not the one reviewed. Run upgrade-review again; nothing was written.`);
  const choices = { skip: [...new Set(skip)].sort(), keep: [...new Set(keep)].sort() };
  if (state.choices && JSON.stringify(state.choices) !== JSON.stringify(choices)) {
    const given = [...state.choices.skip.map((name) => `--skip-path ${name}`), ...state.choices.keep.map((name) => `--keep ${name}`)];
    throw new Error(`This token was first applied with ${given.join(' ') || 'no --skip-path or --keep'}. Repeat those, or run upgrade-review again to choose differently; nothing was written.`);
  }

  // Everything is checked before the first write.
  const listed = new Set(record.parsed.files.map((entry) => entry.path));
  const own = ownPaths(root);
  const work = [];
  for (const file of state.files) {
    if (!listed.has(file.path)) continue; // done earlier
    const held = named(skip, file.path), kept = named(keep, file.path);
    if (held && kept) throw new Error(`${file.path} is both skipped and kept. Nothing was written.`);
    if (held) continue;
    if (kept) { work.push({ file }); continue; }
    if (!['merged', 'same', 'keep', 'declined'].includes(file.kind)) continue;
    const now = own(file.path) ? cli.pathState(root, file.path) : { kind: 'unsafe' };
    if (now.kind !== 'file' || now.nlink !== 1) throw new Error(`${file.path} changed. Run upgrade-review again; nothing was written.`);
    const bytes = readOwn(path.join(dir, 'drafts', file.path));
    if (!bytes || sha(bytes) !== file.draft) throw new Error(`The draft of ${file.path} changed. Run upgrade-review again; nothing was written.`);
    if (now.sha256 === file.draft) work.push({ file });
    else if (now.sha256 === file.before && now.mode === file.mode) work.push({ file, now, bytes });
    else throw new Error(`${file.path} changed. Run upgrade-review again; nothing was written.`);
  }

  put(dir, 'state.json', JSON.stringify({ ...state, choices })); // before the first write, for a retry
  const backups = work.some((item) => item.bytes) ? backupFolder(root) : null;
  const files = [...record.parsed.files];
  let current = record.state, wrote = 0;
  for (const { file, now, bytes } of work) {
    if (bytes) {
      const backup = path.join(root, backups, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.writeFileSync(backup, now.buf, { flag: 'wx', mode: now.mode });
      replace(root, file.path, now, bytes, cli);
      wrote++;
    }
    files.splice(files.findIndex((entry) => entry.path === file.path), 1);
    replace(root, RECORD, current, record.replace({ ...record.parsed, files }), cli);
    current = cli.pathState(root, RECORD);
  }
  console.log(`Wrote ${wrote} files${backups ? `; backups in ${backups}` : ''}. Removed ${work.length} from the list.`);
  for (const entry of files) console.log(`Still listed: ${clean(entry.path)}`);
  if (files.length) return;
  removeRecord(root, record.parsed, current, backups, cli, record.state.buf); // the copy is the list as it was
  discard(dir);
}

function cmdUpgradeReview(cwd, flags) {
  const cli = require('./cli.js');
  const stray = flags._.slice(1);
  if (stray.length) throw new Error(`Unknown option for upgrade-review: ${stray[0]}`);
  if (flags.repo && flags.monorepo) throw new Error('Use either --repo or --monorepo, not both.');
  if (flags.dryRun && flags.expect !== undefined)
    throw new Error('--expect applies the review and cannot be combined with --dry-run. Nothing was written.');
  if (flags.expect === undefined && (flags.skipPath || flags.keep)) throw new Error('--skip-path and --keep need --expect <token>. Nothing was written.');
  const root = fs.realpathSync(cwd);
  const type = cli.detectType(root, flags);
  return flags.expect === undefined ? prepare(root, type, cli) : apply(root, flags, type, cli);
}

module.exports = { cmdUpgradeReview };
