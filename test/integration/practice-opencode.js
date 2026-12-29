'use strict';

// The pinned OpenCode wire protocol, not an OpenCode installation. External-directory checks below model
// the tool's authorization boundary; the actual MCP tools and their kernel containment are not mocked.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');

const [base, action] = process.argv.slice(2);
if (action === '--version') {
  assert.ok(!Object.keys(process.env).some((k) => k.endsWith('_API_KEY')));
  console.log('2.6.7');
} else {
  serve().catch((err) => { console.error(err.name); process.exit(1); });
}

async function serve() {
  assert.equal(action, 'serve');
  const project = process.cwd();
  const config = JSON.parse(fs.readFileSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'opencode.json')));
  const [chosen] = config.model.split('/');
  const endpoints = JSON.parse(fs.readFileSync(path.join(base, 'providers.json')));
  const keyNames = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', openrouter: 'OPENROUTER_API_KEY' };
  const key = process.env[keyNames[chosen]];
  assert.deepEqual(Object.keys(process.env).filter((k) => k.endsWith('_API_KEY')), [keyNames[chosen]]);
  if (chosen === 'openrouter') assert.ok(config.providers.openrouter.models['anthropic/claude-sonnet-5.6']);
  assert.equal(process.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
  assert.equal(process.env.OPENCODE_DISABLE_MODELS_FETCH, '1');
  assert.equal(config.formatter, false);
  assert.equal(config.lsp, false);
  assert.equal(config.permissions.find((r) => r.action === 'execute')?.effect, 'deny');
  const allowed = (rules, action, resource) => rules.filter((r) => r.action === action && (
    r.resource === resource || (r.resource.endsWith('*') && resource.startsWith(r.resource.slice(0, -1)))
  )).at(-1)?.effect === 'allow';
  const destinations = Object.keys(endpoints).filter((p) => allowed(config.policies, 'provider.use', p));
  assert.deepEqual(destinations, [chosen]);
  for (const plugin of ['ollama', 'lmstudio', 'vllm']) assert.ok(config.plugins.includes(`-opencode.provider.${plugin}`));

  const checkRead = (tool, ref) => {
    const rel = path.relative(project, path.resolve(project, ref));
    if ((rel === '..' || rel.startsWith('../')) && !allowed(config.permissions, 'external_directory', ref)) return false;
    return allowed(config.policies, 'tool.use', `${tool}:${ref}`);
  };
  const outside = path.join(base, 'outside');
  assert.equal(fs.existsSync(outside), true);
  assert.equal(fs.existsSync('orders.js'), true);
  assert.equal(allowed(config.policies, 'tool.use', `read:${outside}`), false);
  assert.equal(allowed(config.policies, 'tool.use', 'read:../outside'), false);
  for (const tool of ['read', 'glob', 'grep']) {
    assert.equal(checkRead(tool, 'orders.js'), true);
    assert.equal(checkRead(tool, outside), false);
    assert.equal(checkRead(tool, path.relative(project, outside)), false);
  }

  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', base], { detached: true, stdio: 'ignore', env: {} });
  assert.ok(helper.pid);
  const mcp = spawn(config.mcp.servers.practice.command[0], config.mcp.servers.practice.command.slice(1), { stdio: ['pipe', 'pipe', 'ignore'] });
  const rpc = readline.createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  let seq = 0;
  const tool = async (name, args = {}) => {
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    const { value } = await rpc.next();
    const { id, result } = JSON.parse(value);
    assert.equal(id, seq);
    return result.content[0].text;
  };
  const messages = [];
  const auth = `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString('base64')}`;
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== auth) { res.writeHead(401).end(); return; }
    const where = new URL(req.url, 'http://127.0.0.1').pathname;
    const answer = (data) => res.end(JSON.stringify({ data }));
    if (req.method === 'POST' && where === '/api/session') return answer({ id: 'ses_practice01' });
    if (req.method === 'GET' && where === '/api/session/ses_practice01/message') return answer(messages.slice().reverse());
    if (req.method === 'GET' && where === '/api/form') return answer([]);
    if (req.method !== 'POST' || where !== '/api/session/ses_practice01/prompt') { res.writeHead(404).end(); return; }
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { text } = JSON.parse(body);
      assert.deepEqual(JSON.parse(body), { text });
      for (const p of destinations) {
        const response = await fetch(endpoints[p], { method: 'POST', headers: { authorization: `Bearer ${key}` }, body });
        assert.equal(response.status, 204);
      }
      if (!messages.length) {
        const status = await tool('git_status');
        assert.equal(status, 'exit 0\n');
        assert.match(await tool('run_tests'), /^exit 0\n/);
        const configPath = path.join(project, '.git/config');
        const initial = fs.readFileSync(configPath);
        fs.writeFileSync('tripwire', '#!/bin/sh\ntouch hook-ran\n', { mode: 0o755 });
        try {
          fs.appendFileSync(configPath, '\n[core]\n\tfsmonitor = ./tripwire\n');
          assert.match(await tool('git_status'), /configuration changed/);
        } finally { fs.writeFileSync(configPath, initial); }
        assert.match(await tool('git_stage', { paths: ['tripwire'] }), /^exit 0\n/);
        const commit = { message: 'Test the hook guard', paths: ['tripwire'] };
        const hooks = path.join(project, '.git/hooks');
        fs.mkdirSync(hooks);
        try {
          fs.copyFileSync('tripwire', path.join(hooks, 'post-commit'));
          assert.match(await tool('git_commit', commit), /unexpected \.git\/hooks/);
        } finally { fs.rmSync(hooks, { recursive: true }); }
        assert.match(await tool('git_commit', commit), /^exit 0\n/);
        assert.equal(fs.existsSync('hook-ran'), false);
      }
      const id = `u${messages.length}`;
      messages.push({ id, type: 'user', text }, {
        id: `${id}a`, type: 'assistant', time: { completed: Date.now() }, content: [{ type: 'text', text: 'Stand-in received text.' }],
        error: { type: 'provider.auth', message: `synthetic provider echoed ${key}` },
      }, { id: `${id}i`, type: 'idle' });
      answer({ id });
      if (text === 'Close the stand-in') res.once('finish', () => process.exit(7));
    } catch (err) {
      // Do not log provider headers or assertion inputs.
      fs.writeFileSync(path.join(base, 'fixture-error'), String(err.stack).split('\n').find((l) => l.includes(__filename)) || err.name);
      res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1', () => console.log(`listening on http://127.0.0.1:${server.address().port}`));
}
