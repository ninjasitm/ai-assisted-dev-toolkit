'use strict';

// Runs the Claude Code hook as Claude does: one process per event, JSON on stdin.
// The home, configuration and engine are private to the test. `account` stands for
// the home the operating system names, which the hook uses for the engine alone.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const PLUGIN = path.join(__dirname, '..', '..', 'plugins', 'nitm-setup');
const VERSION = require('../../package.json').version;
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const target = `${{ linux: 'linux', darwin: 'darwin', win32: 'windows' }[process.platform]}-${{ x64: 'amd64', arm64: 'arm64' }[process.arch]}`;

function setup(t, { hooks = true, engine = true } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-claude-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(base, 'home'), repo = path.join(base, 'repo');
  // Where the engine keeps its records on this system.
  const appdata = path.join(home, 'AppData', 'Roaming');
  const config = process.platform === 'win32' ? appdata
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config');
  const put = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
  put(path.join(repo, '.git/HEAD'), 'ref: refs/heads/main\n');
  put(path.join(repo, '.git/refs/heads/main'), `${'a'.repeat(40)}\n`);
  put(path.join(repo, '.toolkit-version'), `${VERSION}\n`);
  if (hooks !== null) put(path.join(repo, '.nitm/toolkit.json'), JSON.stringify({ hooks }));
  fs.mkdirSync(path.join(config, 'nitm'), { recursive: true, mode: 0o700 }); // as the engine makes it

  const common = sha(path.join(repo, '.git'));
  const short = (id) => sha(id).slice(0, 32);
  const record = (id) => path.join(config, 'nitm/factory', `${common}.delivery/bound`, short(id));
  const bind = (id = 'main') => fs.mkdirSync(record(id), { recursive: true });
  const pending = (id = 'main') => { try { return fs.readdirSync(path.join(config, 'nitm/pending', common, short(id))); } catch { return []; } };

  // A stand-in engine: records each request, answers from files named after what was asked.
  const install = (bytes, version = VERSION) => {
    const file = path.join(home, '.nitm/engines', version, target, sha(bytes), process.platform === 'win32' ? 'nitm.exe' : 'nitm');
    // As the installer does: folders and file private to the user.
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    put(file, bytes, 0o700);
    return file;
  };
  const script = (extra = '') => `#!/bin/sh
r=$(cat); echo "$PWD|$*|$r" >> '${base}/calls'
${extra}
case "$r" in *'"op":"number"'*) f=number;; *'"op":"bind"'*) f=bind;; *'"op":"own"'*) f=own;; *'"op":"look"'*) f=look;; *'"action":"binding"'*) f=binding;; *'"bound":'*) f=session;; *) f=gate;; esac
cat "${base}/reply-$f"; [ -f "${base}/code-$f" ] && exit $(cat "${base}/code-$f"); exit 0
`;
  const reply = (name, value, code = 0) => {
    put(path.join(base, `reply-${name}`), typeof value === 'string' ? value : JSON.stringify({ schemaVersion: 1, ...value }));
    if (code) put(path.join(base, `code-${name}`), String(code)); else fs.rmSync(path.join(base, `code-${name}`), { force: true });
  };
  reply('gate', { decision: 'allow' });
  reply('binding', { decision: 'allow', job: '001-demo', incarnation: 'i1' });
  reply('number', { outcome: 'ok', number: 3 });
  reply('bind', { outcome: 'ok', status: 'bound' });
  reply('own', { outcome: 'ok', status: 'owner' });
  reply('look', { outcome: 'ok', status: 'none' });
  reply('session', { outcome: 'ok' });
  const file = engine ? install(script()) : null;
  const calls = () => {
    let text = '';
    try { text = fs.readFileSync(path.join(base, 'calls'), 'utf8'); } catch { /* never run */ }
    return text.split('\n').filter(Boolean).map((line) => {
      const [cwd, args, ...rest] = line.split('|');
      return { cwd, args, ...JSON.parse(rest.join('|')) };
    });
  };

  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config, APPDATA: appdata, CLAUDE_PROJECT_DIR: repo };
  for (const name of ['OPENCODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) delete env[name];
  const code = (mode, options) => ['--input-type=module', '-e',
    `import { main } from ${JSON.stringify(pathToFileURL(path.join(PLUGIN, 'lib/claude.mjs')).href)}; await main(${JSON.stringify(mode)}, ${JSON.stringify({ home, ...options })})`];
  let id = 0;
  const common_ = (name, extra) => ({ session_id: 'main', transcript_path: '/x.jsonl', cwd: repo, permission_mode: 'default', hook_event_name: name, ...extra });
  const send = (mode, input, options, extraEnv) => {
    const r = spawnSync(process.execPath, code(mode, options), { cwd: repo, env: { ...env, ...extraEnv }, input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', timeout: 30000 });
    const out = r.stdout.trim() ? JSON.parse(r.stdout) : {};
    const own = out.hookSpecificOutput ?? {};
    return { status: r.status, stderr: r.stderr, stdout: r.stdout, denied: own.permissionDecision === 'deny' ? own.permissionDecisionReason : undefined, said: own.additionalContext, event: own.hookEventName };
  };
  const event = (name, tool_name, tool_input, extra) => common_(name, { tool_name, tool_input, tool_use_id: extra?.tool_use_id ?? `toolu_${++id}`, ...extra });
  return {
    base, home, repo, config, record, bind, pending, put, install, script, reply, calls, file, env, event, code,
    before: (tool, input, extra, options) => send('event', event('PreToolUse', tool, input, extra), options),
    after: (tool, input, response, extra) => send('event', event('PostToolUse', tool, input, { tool_response: response, ...extra })),
    failed: (tool, input, error, extra) => send('event', event('PostToolUseFailure', tool, input, { error, ...extra })),
    start: (source = 'startup', extra) => send('event', common_('SessionStart', { source, ...extra })),
    raw: (input, extraEnv) => send('event', input, {}, extraEnv),
    // The background waiter; `done` resolves to its exit.
    watch(name = 'Stop', options = {}) {
      const child = spawn(process.execPath, code('watch', { pollMs: 20, ...options }), { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.stdin.end(JSON.stringify(common_(name, name === 'Stop' ? { stop_hook_active: false } : { source: 'resume' })));
      const done = new Promise((resolve) => child.on('close', (status) => resolve({ status, stderr })));
      t.after(() => { child.kill('SIGKILL'); return done; });
      return { child, done };
    },
  };
}

module.exports = { setup, PLUGIN, VERSION, sha, target };
