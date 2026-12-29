'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

test('OpenCode accepts installed global content (no model call)', { timeout: 60000 }, async (t) => {
  if (process.env.NITM_RUNTIME_SMOKE !== '1') return t.skip('not run: set NITM_RUNTIME_SMOKE=1 to opt in');
  if (process.platform !== 'linux') return t.skip('socket ownership check requires Linux /proc');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-runtime-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const project = path.join(dir, 'install');
  const serverDir = path.join(dir, 'server');
  for (const d of [home, project, serverDir, path.join(home, '.config'), path.join(home, '.local/share'), path.join(home, '.cache'), path.join(home, '.local/state'), path.join(dir, 'runtime')]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH, HOME: home, TMPDIR: dir,
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_CACHE_HOME: path.join(home, '.cache'), XDG_STATE_HOME: path.join(home, '.local/state'),
    XDG_RUNTIME_DIR: path.join(dir, 'runtime'), NO_PROXY: '*', no_proxy: '*',
  };
  const version = spawnSync('opencode', ['--version'], { cwd: project, env, encoding: 'utf8', timeout: 10000 });
  if (version.error?.code === 'ENOENT') return t.skip('not run: opencode binary unavailable');
  const match = (version.stdout || '').trim().match(/^(?:opencode\s+)?v?(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?$/);
  assert.ok(version.status === 0 && match && Number(match[1]) >= 2,
    `OpenCode version unsupported by CLI: ${JSON.stringify((version.stdout || '').trim())}`);
  const cli = path.join(__dirname, '../bin/cli.js');
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf8', timeout: 20000 });
  const preview = run(['install', '--mode', 'global', '--dry-run']);
  assert.equal(preview.status, 0, preview.stderr + preview.stdout);
  const token = preview.stdout.match(/Review token:\s*([a-f0-9]{64})/);
  assert.ok(token, preview.stdout);
  const install = run(['install', '--mode', 'global', '--expect', token[1]]);
  assert.equal(install.status, 0, install.stderr + install.stdout);
  const root = path.join(home, '.config/opencode');
  const ruleGlob = path.join(root, 'rules/*.md');
  assert.ok(fs.existsSync(path.join(root, 'rules/agent-conduct.md')));
  // The CLI deliberately does not edit config: simulate the separately approved loader.
  const config = path.join(root, 'opencode.json');
  fs.writeFileSync(config, JSON.stringify({ instructions: [ruleGlob] }));
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  env.OPENCODE_PASSWORD = crypto.randomBytes(24).toString('hex');
  const child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: serverDir, env, stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  try {
    const owned = () => {
      if (child.exitCode !== null || child.signalCode !== null) return false;
      try {
        const sockets = new Set(fs.readdirSync(`/proc/${child.pid}/fd`).flatMap((fd) => {
          try { return [fs.readlinkSync(`/proc/${child.pid}/fd/${fd}`).match(/^socket:\[(\d+)\]$/)?.[1]]; } catch { return []; }
        }));
        return fs.readFileSync('/proc/net/tcp', 'utf8').split('\n').some((line) => {
          const fields = line.trim().split(/\s+/);
          return fields[1] === `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}` && fields[3] === '0A' && sockets.has(fields[9]);
        });
      } catch { return false; }
    };
    const get = (endpoint) => new Promise((resolve, reject) => {
      if (!owned()) return reject(new Error('server socket not owned by child'));
      const req = http.get({ host: '127.0.0.1', port, path: endpoint, auth: `opencode:${env.OPENCODE_PASSWORD}`, timeout: 2000, agent: false }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try { if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`); resolve(JSON.parse(data)); } catch (e) { reject(e); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('request timeout')));
      req.on('error', reject);
    });
    const deadline = Date.now() + 20000;
    let found = false;
    while (Date.now() < deadline) {
      assert.equal(child.exitCode, null, 'server exited early');
      try {
        const info = await get('/api/info');
        assert.equal(info.pid, child.pid);
        const [skills, agents, commands, sources] = await Promise.all(['/api/skill', '/api/agent', '/api/command', '/api/config'].map(get));
        found = skills.data.some((x) => x.id === 'gh-cli' && x.path === path.join(root, 'skills/gh-cli/SKILL.md')) &&
          agents.data.some((x) => x.id === 'planner') && commands.data.some((x) => x.name === 'ponytail') &&
          sources.some((x) => x.path === config && x.info?.instructions?.includes(ruleGlob));
        if (found) break;
      } catch (e) {
        if (e.code === 'ERR_ASSERTION') throw e;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(found, 'installed global skill, agent, command or loader source not observed before deadline');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(timer);
  }
});
