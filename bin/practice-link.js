'use strict';

// The parts an exercise needs on this computer, and the chat relay (bin/practice/relay.js) with them. Everything is
// found here, by absolute path; nothing comes from the page but its messages and, once, an API key. Nothing is ever
// downloaded: a missing part is a sentence that says what to do.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const OPS = ['exercise.check', 'exercise.prepare', 'exercise.start', 'exercise.send', 'exercise.reply', 'exercise.cancel', 'exercise.stop', 'exercise.events'];
const MIN_NODE = 25;
// One model per provider, in the order a key is looked for in the environment. key: how a typed one is recognized.
const MODELS = [
  { provider: 'anthropic', key: /^sk-ant-/, model: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6 from Anthropic' },
  { provider: 'openrouter', key: /^sk-or-/, model: 'anthropic/claude-sonnet-5.6', name: 'Claude Sonnet 5.6 through OpenRouter' },
  { provider: 'openai', key: /^sk-/, model: 'gpt-5.6', name: 'GPT-5.6 from OpenAI' },
];
// OpenCode does not ship OpenRouter's list, and may not fetch it here.
const PROVIDERS = { openrouter: { models: { 'anthropic/claude-sonnet-5.6': { name: 'Claude Sonnet 5.6', limit: { context: 200000, output: 32000 } } } } };
const DENY_EDIT = [{ action: 'edit', resource: '*', effect: 'deny' }];
// The roles the factory skill sends work to. What each one does is in the brief it is given.
const AGENTS = {
  lead: { mode: 'primary', description: 'Works with the user on the practice task and sends work to the others.' },
  planner: { mode: 'subagent', description: 'Writes the spec and the plan of a job.' },
  implementer: { mode: 'subagent', description: 'Writes the code and tests of a job.' },
  reviewer: { mode: 'subagent', description: 'Checks, reviews and approves. Changes no files.', permissions: DENY_EDIT },
};
const SKILLS = ['factory'];

class Missing extends Error {}

// Programs of that name on PATH, where they really are. A relative entry would find one in whatever folder is open.
function programs(name, env) {
  const found = [];
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    try {
      const file = fs.realpathSync(path.join(dir, name));
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile() && !found.includes(file)) found.push(file);
    } catch (_) { /* next */ }
  }
  return found;
}

// Its version, run with an empty environment and a folder of its own.
function version(file, protectedLaunch = false) {
  const line = protectedLaunch ? require('./practice/contain.js').launch([file, '--version']).line : [file, '--version'];
  return new Promise((resolve) => {
    let home;
    try { home = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-version-')); } catch (_) { return resolve(''); }
    const env = { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: home };
    for (const name of ['CONFIG', 'DATA', 'STATE', 'CACHE']) env[`XDG_${name}_HOME`] = home;
    return execFile(line[0], line.slice(1), { env, cwd: home, timeout: 6000, killSignal: 'SIGKILL', maxBuffer: 4096 }, (error, out) => {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      resolve(error ? '' : (/^(?:opencode )?v?(\d{1,4}\.\d{1,4}\.\d{1,4})$/.exec(String(out).trim()) || [])[1] || '');
    });
  });
}

async function findNode(env) {
  const major = (v) => Number(String(v).split('.')[0]);
  if (!process.versions.bun && !process.versions.electron && major(process.versions.node) >= MIN_NODE) return fs.realpathSync(process.execPath);
  for (const file of programs('node', env)) if (major(await version(file)) >= MIN_NODE) return file;
  throw new Missing(`Exercises need Node.js ${MIN_NODE} or newer. Install it, then start this app again.`);
}

async function findOpenCode(env) {
  const { VERSION } = require('./practice/session.js');
  const [file] = programs('opencode', env);
  const get = `Install it with \`npm install -g @opencode/cli@${VERSION}\`, then start this app again.`;
  if (!file) throw new Missing(`Exercises need OpenCode ${VERSION}. ${get}`);
  const found = await version(file, true);
  if (found !== VERSION) throw new Missing(`Exercises need OpenCode ${VERSION}${found ? `, and this computer has ${found}` : ''}. ${get}`);
  return file;
}

function findRipgrep(env) {
  const kept = path.join(env.XDG_CACHE_HOME || path.join(env.HOME || os.homedir(), '.cache'), 'opencode', 'bin', 'ripgrep'); // OpenCode's own copy
  let names = [];
  try { names = fs.readdirSync(kept).sort().reverse(); } catch (_) { /* none */ }
  const [file] = programs('rg', { PATH: [env.PATH, ...names.map((n) => path.join(kept, n))].join(path.delimiter) });
  if (!file) throw new Missing('Exercises need ripgrep. On Ubuntu: `sudo apt install ripgrep`.');
  return file;
}

/**
 * engine: () => { file, cleanup }, a verified private copy. The others are for checks: env, contained, and anything
 * createRelay() takes. Returns { handle(op, data), close, drop }; drop is what still can be done while the process exits.
 */
function createPractice({ engine, env = process.env, contained = true, ...more }) {
  let parts = null;
  let relay = null;
  let copy = null;
  let closed = false;

  const valid = (key) => typeof key === 'string' && /^[\x21-\x7e]{8,512}$/.test(key);
  const { KEY_VARIABLES } = require('./practice/profile.js');
  const given = () => MODELS.find((m) => valid(env[KEY_VARIABLES[m.provider]]));

  async function find() {
    const ripgrep = findRipgrep(env);
    const node = await findNode(env);
    const opencode = await findOpenCode(env);
    if (closed) throw new Error('closed');
    copy = copy || engine();
    return { node, opencode, ripgrep, engine: fs.realpathSync(copy.file), toolkit: path.join(__dirname, '..', 'src', 'repo') };
  }

  async function check() {
    try {
      const contain = require('./practice/contain.js');
      const no = contain.supported() || contain.prerequisites();
      if (no) return { ok: false, code: no.code, message: no.message };
      parts = parts || await find();
      if (contained) {
        const test = await contain.selfTest({ node: parts.node, engine: parts.engine });
        if (!test.ok) return test;
      }
      const known = given();
      return { ok: true, key: Boolean(known), model: known ? known.name : '' };
    } catch (error) {
      if (error instanceof Missing) return { ok: false, code: 'missing', message: error.message };
      if (error.code === 'namespaces_blocked') return { ok: false, code: 'namespaces_blocked', message: require('./practice/contain.js').blocked() };
      return { ok: false, code: 'failed', message: 'Exercises can’t start: the safety check could not run.' };
    }
  }

  async function handle(op, data) {
    if (closed || !OPS.includes(op)) return { ok: false, code: 'unknown_operation' };
    if (op === 'exercise.check') return check();
    if (!relay) {
      if (!parts) return { ok: false, code: 'not_checked' };
      relay = require('./practice/relay.js').createRelay({ ...parts, agents: AGENTS, skills: SKILLS, providers: PROVIDERS, contained, ...more });
    }
    if (op !== 'exercise.start') return relay.handle(op, data);
    const { key, ...rest } = data && typeof data === 'object' ? data : {};
    const use = key === undefined ? given() : MODELS.find((m) => m.key.test(key));
    if (!use) return { ok: false, code: 'key' };
    return relay.handle(op, { ...rest, provider: use.provider, model: use.model, key: key === undefined ? env[KEY_VARIABLES[use.provider]] : key });
  }

  const drop = () => { if (copy) copy.cleanup(); copy = null; };
  async function close() {
    closed = true;
    try { if (relay) await relay.close(); } finally { drop(); }
  }
  return { handle, close, drop };
}

module.exports = { createPractice, OPS };
