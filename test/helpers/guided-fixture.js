'use strict';

// An isolated home and project with stub host tools, for the guided installer tests.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const toolStub = require('./tool-stub.js');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const VERSION = require('../../package.json').version;
const SPEC = `nitm-ai-assisted-dev-toolkit@${VERSION}`;

// opencode answers --version and edits its global config; npm answers `view` from $STUB_NPM.
const HOSTS = {
  opencode: `const fs = require('fs'), path = require('path'), args = process.argv.slice(2);
fs.appendFileSync(path.join(process.env.STUB, 'calls.log'), 'opencode ' + args.join(' ') + '\\n');
if (args[0] === '--version') { console.log('2.6.7'); process.exit(0); }
if (process.env.STUB_FAIL === 'opencode') process.exit(1);
const cfg = path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json');
const config = fs.existsSync(cfg) ? JSON.parse(fs.readFileSync(cfg)) : {};
config.plugins = (config.plugins || []).filter((p) => p !== args[2]);
if (args[1] === 'add') config.plugins.push(args[2]);
fs.mkdirSync(path.dirname(cfg), { recursive: true });
fs.writeFileSync(cfg, JSON.stringify(config));`,
  npm: `const fs = require('fs'), path = require('path'), args = process.argv.slice(2);
fs.appendFileSync(path.join(process.env.STUB, 'calls.log'), 'npm ' + args.join(' ') + '\\n');
if (process.env.STUB_NPM === 'offline') { console.error('npm error code ENOTFOUND'); process.exit(1); }
if (process.env.STUB_NPM === 'missing') { console.error('npm error code E404'); process.exit(1); }
console.log(args[1].split('@').pop());`,
};

function fixture(t, hosts = ['opencode']) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-guided-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  const stub = path.join(root, 'stub');
  for (const dir of [home, project, bin, stub]) fs.mkdirSync(dir, { mode: 0o700 });
  // Only the stubs, node and git: no real host, npm or OpenChamber is found.
  if (process.platform !== 'win32') {
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    const git = (process.env.PATH || '').split(path.delimiter).map((dir) => path.join(dir, 'git')).find((file) => fs.existsSync(file));
    if (git) fs.symlinkSync(git, path.join(bin, 'git'));
  }
  for (const host of [...hosts, 'npm']) toolStub(bin, host, HOSTS[host]);
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'), CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), PATH: bin, STUB: stub };
  for (const key of ['OPENCODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) delete env[key];
  const run = (args, extra = {}, options = {}, node = []) => {
    const r = spawnSync(process.execPath, [...node, CLI, ...args], { cwd: project, encoding: 'utf8', env: { ...env, ...extra }, ...options });
    return { ...r, out: r.stdout + r.stderr };
  };
  const read = (rel) => fs.readFileSync(path.join(project, rel), 'utf8');
  const config = () => JSON.parse(read('.nitm/toolkit.json'));
  const calls = () => {
    const log = path.join(stub, 'calls.log');
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  };
  // Every file below a directory with its content hash, to prove that nothing was written.
  const snapshot = (dir = root) => {
    const found = [];
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (full === stub) continue;
        if (entry.isDirectory()) { found.push(`${path.relative(dir, full)}/`); walk(full); }
        else if (entry.isFile()) found.push(`${path.relative(dir, full)} ${require('node:crypto').createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
      }
    };
    walk(dir);
    return found.sort();
  };
  return { root, home, project, bin, stub, env, cli: run, read, config, calls, snapshot };
}

// The injected terminal: both ends report a TTY and the answers arrive on stdin. Works on Windows too.
function inTerminal(f, args, answers, extra) {
  const shim = path.join(f.root, 'tty.js');
  fs.writeFileSync(shim, "require('tty').isatty = () => true;\n");
  return f.cli(args, extra, { input: answers }, ['--require', shim]);
}

module.exports = { fixture, inTerminal, ROOT, CLI, VERSION, SPEC };
