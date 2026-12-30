'use strict';

const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync: runChild } = require('child_process');
const toolStub = require('./tool-stub.js');

const spawnSync = (file, args, options) => {
  const result = runChild(file, args, { timeout: 90000, ...options });
  if (result.error) result.error.message += `; ${result.error.code === 'ETIMEDOUT' ? 'timed out; ' : ''}command: ${JSON.stringify([file, ...args])}; signal: ${result.signal || 'none'}`;
  assert.ifError(result.error);
  assert.equal(result.signal, null, `command: ${JSON.stringify([file, ...args])}; signal: ${result.signal}`);
  return result;
};

const SRC = path.join(__dirname, '..', '..', 'src');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version;
const FIXTURE = path.join(__dirname, '..', 'data', 'ponytail-3.0.23.mjs.fixture');
const BOOTSTRAP_SRC = path.join(SRC, 'repo', '.claude', 'prompt-snippets', 'bootstrap.md');
const EXCLUDED = ['factory', 'prisma', 'bkt-cli', 'gh-cli', 'codex'];
const openCode = (bin, version = '2.4.3') => toolStub(bin, 'opencode', `console.log(${JSON.stringify(version)});`);
const keptAgentsNotice = (command, dryRun = false) =>
  `Your AGENTS.md ${dryRun ? 'will be' : 'was'} kept. Plain requests won't follow the toolkit's rules until you run ${command}.`;
const agentsNotices = (out) => out.split(/\r?\n/).filter((line) => line.startsWith('Your AGENTS.md '));
const globalEnv = (home, bin) => ({
  ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
  PATH: bin + path.delimiter + process.env.PATH,
});

function globalFixture(t) {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const env = globalEnv(home, bin);
  const invoke = (extra, ...args) => spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'bin', 'cli.js'), ...args], { cwd: project, env: { ...env, ...extra }, encoding: 'utf8' });
  const token = (r) => { assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout.match(/Review token: ([a-f0-9]{64})/)[1]; };
  const apply = (...args) => invoke({}, ...args, '--expect', token(invoke({}, ...args, '--dry-run')));
  return { d, home, project, invoke, token, apply };
}

function treeHash(root) {
  const hash = crypto.createHash('sha256');
  function visit(dir, rel) {
    for (const name of fs.readdirSync(dir).sort()) {
      const key = rel ? `${rel}/${name}` : name;
      const file = path.join(dir, name), st = fs.lstatSync(file);
      hash.update(`${key}\0${st.mode}\0`);
      if (st.isDirectory()) visit(file, key);
      else if (st.isSymbolicLink()) hash.update(fs.readlinkSync(file));
      else hash.update(fs.readFileSync(file));
    }
  }
  if (fs.existsSync(root)) visit(root, '');
  else hash.update('missing');
  return hash.digest('hex');
}

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-flow-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function sha(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

// Every file and directory under root, with content hashes. Directories end in '/'.
function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(root, p).split(path.sep).join('/');
      if (e.isDirectory()) {
        out[rel + '/'] = '';
        walk(p);
      } else {
        out[rel] = sha(p);
      }
    }
  };
  walk(root);
  return out;
}

function listFiles(root) {
  return Object.keys(snapshot(root)).filter((k) => !k.endsWith('/')).sort();
}

// Runs fn with console output captured and process.exitCode isolated.
function run(fn) {
  const lines = [];
  const log = console.log;
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args) => lines.push(args.join(' '));
  let result;
  let exitCode;
  try {
    result = fn();
  } finally {
    console.log = log;
    exitCode = process.exitCode || 0;
    process.exitCode = prevExit;
  }
  return { result, out: lines.join('\n'), exitCode };
}

// npm stub: `npm view <spec> <field>` returns the given text and is recorded as "<spec> <field>" in .queries.
function fakeNpm(text) {
  const fn = (spec, field) => { fn.queries.push(`${spec} ${field}`); return text; };
  fn.queries = [];
  return fn;
}


module.exports = { spawnSync, SRC, PKG_VERSION, FIXTURE, BOOTSTRAP_SRC, EXCLUDED, openCode, keptAgentsNotice, agentsNotices, globalEnv, globalFixture, treeHash, tmp, sha, snapshot, listFiles, run, fakeNpm };
