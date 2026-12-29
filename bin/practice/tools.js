'use strict';
// The fixed operations, offered to OpenCode as a local MCP server. Each takes typed fields, none a command line.
// Usage: node tools.js <practice> <state> <nitm> <pinned node> [--already-contained] [--trace <file>]
// --already-contained is for the preflight only, whose own sandbox does not allow a second one inside it.

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const contain = require('./contain');
const profile = require('./profile');
const repository = require('./git');
const { STOP_FILE } = require('./session');
const { ToolRefusal } = profile;

const [practice, state, engine, node] = process.argv.slice(2, 6);
const contained = !process.argv.includes('--already-contained');
const traceAt = process.argv.indexOf('--trace');
const trace = traceAt > 0 ? process.argv[traceAt + 1] : '';
const ENGINE_LIMIT = 70000; // above the engine's own 64 KiB, so its JSON is never cut
const MAX_FILE = 4 << 20;
const MAX_WAITING = 32;
const WAIT = '45s';
const PRIVATE = [path.join(state, 'opencode')]; // OpenCode's own folders and the way to this program
const HOLD = 2000; // milliseconds; session.js looks every 100

/** Runs one program to its end, keeping at most limit bytes: the first, or with tail the last. */
function run([command, ...args], { env, cwd = practice, input, limit, tail = false, timeout = 60000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let kept = Buffer.alloc(0);
    let cut = false;
    const keep = (d) => {
      kept = Buffer.concat([kept, d]);
      if (kept.length > limit) { cut = true; kept = tail ? kept.subarray(-limit) : kept.subarray(0, limit); }
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.stdin.on('error', () => {}); // it may end without reading
    child.stdin.end(input);
    let late = false;
    const timer = setTimeout(() => { late = true; child.kill('SIGKILL'); }, timeout);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const note = `${cut ? `\n[output cut to its ${tail ? 'last' : 'first'} ${limit} bytes]` : ''}${late ? '\n[stopped: took too long]' : ''}`;
      resolve({ code, out: kept.toString('utf8') + note });
    });
  });
}

function runEngine(args, input) {
  const env = { HOME: state, PATH: '/usr/bin:/bin' };
  const command = contained ? contain.wrap(['/opt/nitm', ...args], { programs: { '/opt/nitm': engine }, write: [practice, state], hide: PRIVATE.filter((d) => fs.existsSync(d)), cwd: practice, env, trace }) : [engine, ...args];
  return run(command, { env: contained ? {} : env, input, limit: ENGINE_LIMIT });
}

function git(args, { write = false } = {}) {
  const command = repository.command(practice, args, write === true);
  const folders = write === true ? { write: [practice] } : { read: [practice], write: write === 'objects' ? [`${practice}/.git/objects`] : [] };
  const env = repository.ENV;
  return run(contained ? contain.wrap(command, { ...folders, cwd: practice, env, trace }) : command, { env: contained ? {} : env, limit: repository.LIMIT });
}

// Receipts of test runs, for the engine: <state>/test-runs/<n>.json, counting from 1 without gaps. The agent's tools
// cannot reach this folder, and it is not in the container of the tests.
const RUNS = path.join(state, 'test-runs');
fs.mkdirSync(state, { recursive: true, mode: 0o700 });
try { fs.mkdirSync(RUNS, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }

// The SHA-256 of every file of a snapshot, by its path with "/".
function digests(dir) {
  const files = {};
  const walk = (at, name) => {
    for (const n of fs.readdirSync(at)) {
      const p = path.join(at, n); const as = name ? `${name}/${n}` : n;
      if (fs.lstatSync(p).isDirectory()) walk(p, as);
      else files[as] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  walk(dir, '');
  return files;
}

// Whole or not at all. It throws when it cannot be written, and the operation then gives no result.
function writeReceipt(exit, files) {
  if (!fs.lstatSync(RUNS).isDirectory()) throw new Error('the test run could not be recorded');
  let n = fs.readdirSync(RUNS).length + 1;
  const beside = path.join(state, `test-run-${crypto.randomUUID()}`);
  try {
    // Its path is nothing the agent needs to know.
    const fd = fs.openSync(beside, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify({ v: 1, exit, files })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // Publish the whole receipt without replacing another connection's receipt.
    for (;; n += 1) {
      try { fs.linkSync(beside, path.join(RUNS, `${n}.json`)); break; }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
  } catch { throw new Error('the test run could not be recorded'); } finally { fs.rmSync(beside, { force: true }); }
}

async function runTests() {
  const dir = profile.snapshot(practice, path.join(state, 'snaps'));
  try {
    const files = digests(dir); // before the run, of exactly what runs: the container has it read-only
    const line = contained ? contain.testCommand(node, dir) : [node, '--permission', `--allow-fs-read=${dir}`, '--test', '--test-isolation=none', 'test.js'];
    const r = await run(line, { cwd: dir, env: {}, limit: 4000, tail: true, timeout: 30000 });
    writeReceipt(Number.isInteger(r.code) ? r.code : 1, files);
    return r;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The bytes the toolkit's command reads with "< file".
function fileBytes(p) {
  const fd = fs.openSync(path.join(practice, repository.literalPath(practice, p)), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (fs.fstatSync(fd).size > MAX_FILE) throw new ToolRefusal('refused: the file is too large');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

// The files Factory's "Project rules" step compares with .nitm/manifest.json.
const RULE_FILES = ['.claude/prompt-snippets/implement.md', '.claude/rules-snippets/documentation.md', '.claude/rules-snippets/fit-review.md',
  '.claude/rules-snippets/subagent-workflow.md', '.claude/rules-snippets/ui-accessibility.md', 'templates/feature-spec.template.md'];
function ruleDigests() {
  const line = (f) => {
    if (!fs.lstatSync(path.join(practice, f), { throwIfNoEntry: false })) return `absent  ${f}\n`;
    return `${crypto.createHash('sha256').update(fileBytes(f)).digest('hex')}  ${f}\n`;
  };
  return { code: 0, out: RULE_FILES.map(line).join('') };
}

const text = (maxLength, more) => ({ type: 'string', maxLength, ...more });
const job = text(80, { pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$' });
const TOOLS = {
  date: { description: 'Current date and time in UTC.', properties: {}, required: [], run: () => ({ code: 0, out: `${new Date().toISOString()} UTC\n` }) },
  run_tests: { description: 'Run test.js of the practice project.', properties: {}, required: [], run: () => runTests() },
  factory_transition: { description: 'nitm factory transition, with one JSON request.', properties: { request: text(65536) }, required: ['request'],
    run: ({ request }) => {
      try { JSON.parse(request); } catch { throw new ToolRefusal('refused: the request is not valid JSON'); }
      return runEngine(['factory', 'transition'], request);
    } },
  // Beside the others: a person may take a while.
  factory_wait: { description: `nitm factory wait <job>. Answers "timeout" after ${WAIT}.`, properties: { job }, required: ['job'], beside: true,
    run: (a) => runEngine(['factory', 'wait', a.job, '--timeout', WAIT]) },
  evidence_ref: { description: 'nitm evidence ref for one file.', required: ['kind', 'ref', 'revision'],
    properties: { kind: text(20, { enum: ['test', 'verification', 'review', 'approval', 'operation', 'artifact', 'request'] }), ref: text(300), revision: text(128, { pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' }) },
    run: ({ kind, ref, revision }) => runEngine(['evidence', 'ref', '--root', practice, `--kind=${kind}`, `--ref=${ref}`, `--revision=${revision}`], fileBytes(ref)) },
  rule_digests: { description: 'sha256sum of the six files in Factory\'s "Project rules" step.', properties: {}, required: [], run: () => ruleDigests() },
  roadmap_status: { description: 'nitm roadmap status', properties: {}, required: [], run: () => runEngine(['roadmap', 'status', '--root', practice]) },
  roadmap_sync: { description: 'nitm roadmap sync; "write" adds --write.', properties: { write: { type: 'boolean' } }, required: [],
    run: ({ write }) => runEngine(['roadmap', 'sync', '--root', practice, ...(write ? ['--write'] : [])]) },
  ...repository.OPERATIONS,
};

function valid(schema, value) {
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (schema.type === 'array') return Array.isArray(value) && value.length <= schema.maxItems && value.every((v) => valid(schema.items, v));
  return typeof value === 'string' && value.length <= schema.maxLength && (!schema.enum || schema.enum.includes(value)) && (!schema.pattern || new RegExp(schema.pattern).test(value));
}

let stopped = false;
async function perform(tool, args) {
  if (stopped) throw new ToolRefusal('refused: a safety checkpoint stopped the exercise');
  try {
    profile.checkpoint(practice);
    repository.assertRepository(practice);
    const r = await tool.run(args, { git, practice });
    return `exit ${r.code}\n${r.out}`;
  } catch (e) {
    if (e instanceof profile.StopSession && !stopped) {
      stopped = true;
      fs.writeFileSync(path.join(state, STOP_FILE), '', { flag: 'wx', mode: 0o600 }); // existence alone requests a stop
      // No answer until then: an agent that is told at once could still use its own tools in between.
      await new Promise((ok) => setTimeout(ok, HOLD));
    }
    throw e;
  }
}

let waiting = 0;
let last = Promise.resolve();
async function call(name, args) {
  const tool = Object.prototype.hasOwnProperty.call(TOOLS, name) && TOOLS[name];
  if (!tool) throw new ToolRefusal('unknown operation');
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new ToolRefusal('refused: wrong arguments');
  const known = (k) => Object.prototype.hasOwnProperty.call(tool.properties, k);
  if (Object.entries(args).some(([k, v]) => !known(k) || !valid(tool.properties[k], v)) || tool.required.some((k) => !Object.prototype.hasOwnProperty.call(args, k))) throw new ToolRefusal('refused: wrong arguments');
  if (waiting >= MAX_WAITING) throw new ToolRefusal('refused: too many operations at once');
  waiting += 1;
  try {
    if (tool.beside) return await perform(tool, args);
    // One at a time, in the order they came.
    const mine = last.then(() => perform(tool, args));
    last = mine.catch(() => {});
    return await mine;
  } finally { waiting -= 1; }
}

fs.mkdirSync(path.join(state, 'snaps'), { recursive: true, mode: 0o700 });
// Names only, so the preflight can report what OpenCode hands this process.
fs.writeFileSync(path.join(state, 'server-env-names'), Object.keys(process.env).sort().join(' '));

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m === null || typeof m !== 'object' || m.id === undefined) return;
  const reply = (body) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, ...body })}\n`);
  const params = m.params || {};
  if (m.method === 'initialize') return reply({ result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'practice', version: '1' } } });
  if (m.method === 'ping') return reply({ result: {} });
  if (m.method === 'tools/list') {
    return reply({ result: { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: { type: 'object', properties: t.properties, required: t.required, additionalProperties: false } })) } });
  }
  if (m.method === 'tools/call') {
    return void call(params.name, params.arguments === undefined ? {} : params.arguments).then(
      (out) => reply({ result: { content: [{ type: 'text', text: out }] } }),
      (e) => reply({ result: { isError: true, content: [{ type: 'text', text: e instanceof ToolRefusal ? e.message : 'The practice operation could not complete.' }] } }));
  }
  return reply({ error: { code: -32601, message: 'no such method' } });
});
