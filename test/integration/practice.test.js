'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const contain = require('../../bin/practice/contain.js');

const root = path.resolve(__dirname, '../..');
const token = {
  openrouter: 'sk-or-integration-sentinel',
  anthropic: 'sk-ant-integration-sentinel',
  openai: 'sk-integration-sentinel',
};
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ESRCH') throw e; return ''; } };
const fixture = path.join(__dirname, 'practice-opencode.js');

function unavailable() {
  if (process.platform !== 'linux') return 'Linux namespaces are required';
  if (Number(process.versions.node.split('.')[0]) < 25) return 'Node.js 25 or newer is required';
  const problem = contain.supported() || contain.prerequisites();
  if (problem) return problem.message;
  for (const binary of ['go', 'rg']) {
    if (spawnSync(binary, [binary === 'go' ? 'version' : '--version'], { stdio: 'ignore' }).status !== 0) return `${binary} is required`;
  }
  const probe = spawnSync('/usr/bin/bwrap', ['--unshare-all', '--ro-bind', '/', '/', '--', '/usr/bin/true'], { stdio: 'pipe', encoding: 'utf8' });
  if (probe.status !== 0) return `bubblewrap could not create namespaces: ${probe.stderr.trim() || probe.error?.code || probe.status}`;
  return '';
}

function family(pid) {
  const task = `/proc/${pid}/task`;
  let threads;
  try { threads = fs.readdirSync(task); } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ESRCH') throw e;
    return [pid];
  }
  const children = threads.flatMap((tid) => read(`${task}/${tid}/children`).trim().split(/\s+/).filter(Boolean).map(Number));
  return [pid, ...children.flatMap(family)];
}

function birth(pid) {
  const stat = read(`/proc/${pid}/stat`).split(') ').at(-1).split(' ');
  return stat[0] === 'Z' ? undefined : stat[19];
}

if (process.argv[2] !== '--pinned-models') test('browser through the Go app, practice-link and contained relay', { timeout: 300000 }, async (t) => {
  const { setupFactsLink } = require('../../bin/setup-facts-link.js');
  const reason = unavailable();
  if (reason) {
    if (process.platform === 'linux' && process.env.CI) assert.fail(reason);
    t.skip(reason);
    return;
  }
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'practice-app-')));
  const at = (name) => path.join(base, name);
  const env = { PATH: `${at('tools')}${path.delimiter}${process.env.PATH}`, HOME: at('home'), TMPDIR: at('tmp'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LANG: 'C.UTF-8' };
  for (const k of ['CONFIG', 'DATA', 'STATE', 'CACHE']) env[`XDG_${k}_HOME`] = at(k.toLowerCase());
  for (const key of ['GOCACHE', 'GOROOT', 'GOTOOLCHAIN', 'GOPROXY']) if (process.env[key]) env[key] = process.env[key];
  let child, link;
  const servers = [];
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const ended = once(child, 'exit');
      child.kill('SIGKILL');
      await ended;
    }
    if (link) await link.close();
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    fs.rmSync(base, { recursive: true, force: true });
  });
  for (const n of ['tools', 'project', 'home', 'config', 'data', 'state', 'cache', 'tmp']) fs.mkdirSync(at(n));
  fs.writeFileSync(at('outside'), 'not part of the practice repository');
  const q = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(at('tools/opencode'), `#!/bin/sh\nexec ${q(process.execPath)} ${q(fixture)} ${q(base)} "$@"\n`, { mode: 0o755 });

  execFileSync('go', ['build', '-p', '2', '-o', at('nitm'), './cmd/nitm'], { env, cwd: root, timeout: 210000 });
  fs.writeFileSync(at('project/own.txt'), 'own project\n');
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: at('project'), env, encoding: 'utf8' });
  git('init', '-q', '-b', 'main'); git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');

  const calls = [];
  const endpoints = {};
  for (const provider of Object.keys(token)) {
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push({ provider, key: req.headers.authorization, body });
      res.writeHead(204).end();
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    endpoints[provider] = `http://127.0.0.1:${server.address().port}/v1`;
  }
  fs.writeFileSync(at('providers.json'), JSON.stringify(endpoints));

  const output = [];
  const errors = [];
  let protocolError;
  async function waitFor(label, condition, ms = 15000) {
    const end = Date.now() + ms;
    do {
      const result = await condition();
      if (result) return result;
      if (protocolError || child.exitCode !== null) break;
      await sleep(40);
    } while (Date.now() < end);
    assert.fail(`${label}: ${read(at('fixture-error')) || errors.join('') || 'timed out'}`);
  }
  const { createBrowserTransport } = await import('../../internal/factoryui/web/app/browser.js');
  const bodies = [];
  async function openPage(pageGone) {
    let url;
    protocolError = false;
    child = spawn(at('nitm'), ['factory', 'ui'], { cwd: at('project'), env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.on('data', (chunk) => errors.push(chunk.toString()));
    link = setupFactsLink(child, { root: at('project'), definitions: '0'.repeat(64),
      facts: () => ({}), onError: () => { protocolError = true; },
      // Private requests on this pipe carry the typed key to the relay, not to the terminal.
      onLine: (m) => { output.push(JSON.stringify(m)); if (m.url) { link.hello(); url = new URL(m.url); } },
      practice: { engine: () => ({ file: at('nitm'), cleanup() {} }), env, poll: 30, pageGone },
    });
    await waitFor('app URL', () => url);
    const tab = createBrowserTransport({ fetch: async (target, opts) => {
      const res = await fetch(url.origin + target, { ...opts, headers: { ...opts.headers, Origin: url.origin } });
      bodies.push(await res.clone().text());
      return res;
    } });
    await tab.pair(url.hash.slice(1));
    return tab;
  }
  // The app-kill check must complete before the relay would stop for an absent page.
  let page = await openPage(60000);
  await t.test('WSL 1 explains the refusal before starting anything', async (t) => {
    // The Go app sees Linux; the Node safety check sees a WSL 1 kernel.
    t.mock.method(os, 'release', () => '4.4.0-19041-Microsoft');
    const launch = t.mock.method(contain, 'launch', () => { throw new Error('unexpected OpenCode launch'); });
    const report = await page.evals();
    assert.equal(report.exercise.status, 'ready');
    const { evals } = await import('../../internal/factoryui/web/app/views/evals.js');
    const html = evals({ load: { report, error: '' }, tab: 'exercises', open: new Set(), choice: new Map() });
    const why = /This is WSL 1\. Exercises need WSL 2\./;
    assert.match(html, why);
    assert.doesNotMatch(html, /data-exercise="start"/);
    await assert.rejects(page.exercise({ action: 'start', tier: 1, prompt: '1a', key: token.openai }),
      { status: 409, code: 'unsupported', message: why });
    assert.deepEqual((await page.evals()).practice, []);
    assert.equal(fs.existsSync(at('config/nitm/practice')), false);
    assert.equal(launch.mock.callCount(), 0);
    assert.deepEqual(calls, []);
  });
  const picker = await page.evals();
  assert.equal(picker.exercise.status, 'ready');
  assert.equal(picker.picker.unsupported, undefined);

  const news = async () => (await page.exerciseNews(0)).current;
  const hasText = (r, s) => r.chat.messages.some((m) => m.text?.includes(s));
  const secrets = Object.values(token);
  const clean = (text, surface) => {
    for (const key of secrets) {
      assert.equal(text.includes(key), false, `${surface} contains a provider key`);
      assert.equal(text.includes(Buffer.from(key).toString('base64')), false, `${surface} contains a base64 provider key`);
    }
  };
  const scan = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.env')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) scan(p);
      else if (e.isFile()) clean(read(p), e.name);
    }
  };
  for (const [provider, end] of [['openrouter', 'stop'], ['anthropic', 'crash'], ['openrouter', 'app killed'], ['openai', 'closed page']]) {
    await t.test(`${provider}: ${end}`, async () => {
      const first = calls.length;
      const run = (await page.exercise({ action: 'start', tier: 1, prompt: '1a', key: token[provider] })).exercise.current;
      assert.equal(run.state, 'running');
      const id = run.id;
      const started = await waitFor('stand-in chat and operation results', async () => {
        const current = await news();
        if (current.state === 'finished') assert.fail(JSON.stringify(current.chat.messages));
        return hasText(current, 'Stand-in received text.') && current;
      });
      assert.ok(hasText(started, 'The provider rejected the API key.'));
      const pids = family(process.pid).flatMap((pid) => {
        if (pid === process.pid || pid === child.pid) return [];
        const command = read(`/proc/${pid}/cmdline`);
        clean(command, 'command line');
        const start = birth(pid);
        return start ? [{ pid, start, command }] : [];
      });
      for (const suffix of [fixture, 'setInterval(() => {}, 60000)', '/practice/tools.js', '/practice/bridge.js']) {
        assert.ok(pids.some((p) => p.command.includes(suffix)), `did not see live ${path.basename(suffix)}`);
      }
      const jobs = at('config/nitm/practice/jobs');
      const noProcesses = () => pids.every(({ pid, start }) => birth(pid) !== start);
      scan(jobs);
      assert.match(fs.readFileSync(path.join(jobs, id, 'state/server-env-names'), 'utf8'), /^\s*$/);
      const send = (messageID, text) => page.exercise({ action: 'send', id, messageID, text });
      if (end === 'stop') {
        for (const [i, text] of ['!not-a-shell-command', '/not-a-command'].entries()) {
          await send(`text-${i}`, text);
          assert.deepEqual(JSON.parse(calls.at(-1).body), { text });
        }
        await page.exercise({ action: 'stop', id });
      } else if (end === 'crash') {
        await send('crash', 'Close the stand-in');
      } else if (end === 'app killed') {
        const unrelated = path.join(jobs, 'deadcafe'.repeat(4));
        const crashed = path.join(jobs, id);
        fs.mkdirSync(unrelated, { mode: 0o700 });
        fs.writeFileSync(path.join(unrelated, 'keep'), 'not owned by the exercise', { mode: 0o600 });
        const closed = once(child, 'close');
        assert.equal(child.kill('SIGKILL'), true);
        assert.deepEqual(await closed, [null, 'SIGKILL']);
        await waitFor('no exercise processes after killing the app', noProcesses);
        assert.equal(fs.existsSync(crashed), true, 'the killed app cannot clean up its folder');
        page = await openPage(2500);
        const recovered = await page.evals();
        assert.equal(recovered.exercise.current, null);
        assert.equal(recovered.practice.find((r) => r.id === id)?.state, 'partial');
        const { evalSheet } = await import('../../internal/factoryui/web/app/views/evals.js');
        assert.match(evalSheet(recovered, `practice:${id}`, new Set()), />Stopped partway</);
        assert.deepEqual(fs.readdirSync(jobs), [path.basename(unrelated)]);
        assert.equal(fs.readFileSync(path.join(unrelated, 'keep'), 'utf8'), 'not owned by the exercise');
        fs.rmSync(unrelated, { recursive: true });
      } else {
        // Polling now would tell the relay that the page was still open.
        await waitFor('processes after page absence', noProcesses);
      }
      if (end !== 'app killed') {
        const finished = await waitFor('exercise to finish', async () => {
          const current = await news();
          return current.state === 'finished' && current;
        });
        if (end === 'closed page') assert.ok(hasText(finished, 'page was closed'));
        if (end === 'crash') assert.ok(hasText(finished, 'stopped by itself'));
        assert.equal(hasText(finished, 'can’t confirm that every program'), false);
      }
      await waitFor('no live stand-in or operation descendants', noProcesses);
      assert.deepEqual(fs.readdirSync(jobs), []);
      const round = calls.slice(first);
      assert.ok(round.length > 0);
      for (const call of round) {
        assert.equal(call.provider, provider);
        assert.equal(call.key === `Bearer ${token[provider]}`, true, 'provider authentication differed');
        clean(call.body, 'provider body');
      }
      scan(at('home')); scan(at('config')); scan(at('project')); scan(at('state')); scan(at('data')); scan(at('cache')); scan(at('tmp'));
      clean(bodies.join(''), 'browser responses'); clean(output.join(''), 'app output'); clean(errors.join(''), 'app errors');
      assert.equal(git('status', '--porcelain', '--ignored'), '');
    });
  }
});

const exerciseModels = {
  anthropic: 'claude-sonnet-5-6',
  openrouter: 'anthropic/claude-sonnet-5.6',
  openai: 'gpt-5.6',
};

if (process.argv[2] !== '--pinned-models') test('pinned OpenCode sends only the exercise model to each provider', { timeout: 150000 }, (t) => {
  const opencode = process.env.NITM_PRACTICE_OPENCODE;
  if (!opencode || process.platform !== 'linux') return t.skip('set NITM_PRACTICE_OPENCODE to the absolute path of OpenCode 2.6.7 on Linux');
  assert.ok(path.isAbsolute(opencode));
  const rg = execFileSync('/bin/sh', ['-c', 'command -v rg'], { encoding: 'utf8' }).trim();
  const base = fs.mkdtempSync('/tmp/npm-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const command = contain.wrap(['/opt/node', __filename, '--pinned-models'], {
    programs: { '/opt/node': process.execPath, '/opt/opencode': opencode, '/opt/rg': rg },
    read: [path.join(root, 'bin'), __dirname], write: [base], cwd: base,
    env: { HOME: base, TMPDIR: base, PATH: '/usr/bin:/bin' },
  });
  const result = spawnSync(command[0], command.slice(1), { env: {}, encoding: 'utf8', timeout: 140000, killSignal: 'SIGKILL' });
  t.diagnostic(result.stdout || '');
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

// The only server available to OpenCode is this loopback fixture; use each built-in wire format.
function answerModel(res, route, model, tool, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (data, type) => res.write(`${type ? `event: ${type}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
  const args = tool && JSON.stringify(tool);
  if (route === '/v1/messages' || route.startsWith('/v1/messages?')) {
    const event = (type, data) => send({ type, ...data }, type);
    event('message_start', { message: { id: 'msg_fixture', type: 'message', role: 'assistant', content: [], model, usage: { input_tokens: 10, output_tokens: 0 } } });
    event('content_block_start', { index: 0, content_block: tool
      ? { type: 'tool_use', id: 'call_fixture', name: 'subagent', input: {} } : { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: tool ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 3 } });
    event('message_stop', {});
  } else if (route === '/v1/responses') {
    const response = { id: 'resp_fixture', object: 'response', created_at: 0, model, status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } };
    const item = tool ? { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'subagent', arguments: args, status: 'completed' }
      : { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    send({ type: 'response.created', response: { ...response, status: 'in_progress' } });
    send({ type: 'response.output_item.added', output_index: 0, item: tool ? { ...item, arguments: '' } : { ...item, content: [] } });
    if (tool) {
      send({ type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: args });
      send({ type: 'response.function_call_arguments.done', item_id: item.id, output_index: 0, arguments: args });
    } else send({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text });
    send({ type: 'response.output_item.done', output_index: 0, item });
    send({ type: 'response.completed', response: { ...response, output: [item] } });
  } else {
    const chunk = (delta, finish_reason = null) => send({ id: 'fixture', model, object: 'chat.completion.chunk', created: 0, choices: [{ index: 0, delta, finish_reason }] });
    chunk(tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'subagent', arguments: args } }] }
      : { role: 'assistant', content: text });
    chunk({}, tool ? 'tool_calls' : 'stop');
    res.write('data: [DONE]\n\n');
  }
  res.end();
}

async function verifyPinnedModels() {
  const profile = require('../../bin/practice/profile.js');
  const session = require('../../bin/practice/session.js');
  assert.deepEqual(fs.readFileSync('/proc/net/dev', 'utf8').trimEnd().split('\n').slice(2).map((line) => line.trim().split(':')[0]), ['lo']);
  const failures = [];
  for (const [provider, model] of Object.entries(exerciseModels)) {
    const home = fs.mkdtempSync(path.join(process.cwd(), 'p-'));
    const dirs = Object.fromEntries(['home', 'config', 'data', 'state', 'cache', 'tmp', 'run', 'project'].map((d) => [d, path.join(home, d)]));
    for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { mode: 0o700 });
    const calls = [];
    const toolsByPrompt = new Map();
    const endpoint = http.createServer(async (req, res) => {
      if (req.method !== 'POST') return res.writeHead(404).end();
      let raw = '';
      for await (const chunk of req) raw += chunk;
      try {
        const body = JSON.parse(raw);
        const trigger = [...toolsByPrompt.keys()].find((text) => raw.includes(text));
        const tool = toolsByPrompt.get(trigger);
        toolsByPrompt.delete(trigger);
        calls.push({ model: body.model, route: req.url, key: req.headers['x-api-key'] || req.headers.authorization?.replace(/^Bearer /, ''), raw });
        answerModel(res, req.url, body.model, tool, raw.includes('You MUST use this format') ? '## Objective\n- Fixture summary' : 'fixture answer');
      } catch { res.writeHead(400).end(); }
    });
    endpoint.listen(0, '127.0.0.1');
    await once(endpoint, 'listening');
    let server;
    try {
      const providers = { [provider]: { settings: { baseURL: `http://127.0.0.1:${endpoint.address().port}/v1` },
        ...(provider === 'openrouter' ? { models: { [model]: { name: 'Sonnet', limit: { context: 200000, output: 32000 } } } } : {}) } };
      const agents = { lead: { mode: 'primary' }, planner: { mode: 'subagent' } };
      const config = profile.globalConfig({ provider, model, agents, providers });
      config.compaction = { keep: { tokens: 1 } }; // make a few short turns sufficient for manual compaction
      profile.writeProfile(dirs, config);
      server = await session.serve({ opencode: '/opt/opencode', practice: dirs.project, state: dirs.state, ownTable: false,
        env: profile.environment({ dirs, provider, ripgrep: '/opt/rg' }), secrets: { [profile.KEY_VARIABLES[provider]]: token[provider] } });
      const api = async (method, url, data) => {
        const result = await server.request(method, url, data);
        assert.ok(result.status >= 200 && result.status < 300, `${url}: ${JSON.stringify(result.body)}`);
        return result.body?.data;
      };
      const location = { directory: dirs.project };
      const messages = (at) => api('GET', `${at}/message?order=desc&limit=20`);
      const waitFor = async (label, probe) => {
        const deadline = Date.now() + 10000;
        do {
          const found = await probe();
          if (found) return found;
          await sleep(50);
        } while (Date.now() < deadline);
        assert.fail(label);
      };
      const create = async () => `/api/session/${(await api('POST', '/api/session', { agent: 'lead', location })).id}`;
      const prompt = async (at, text) => {
        const { id } = await api('POST', `${at}/prompt`, { text });
        return waitFor('assistant did not go idle after prompt', async () => {
          const items = await messages(at);
          const i = items.findIndex((m) => m.id === id);
          return i > 0 && items.slice(0, i).some((m) => m.type === 'idle') && items.slice(0, i);
        });
      };
      const at = await create();
      await prompt(at, 'Verify the exercise model.');
      // Title generation is asynchronous.
      await sleep(1000);
      assert.ok(calls.length > 0, 'no requests reached the fixture');
      assert.deepEqual(calls.map((c) => c.model), [model], 'one main request and no title');
      await prompt(at, 'Prepare for compaction.');

      const beforeCompact = calls.length;
      await api('POST', `${at}/compact`, {});
      const compact = await waitFor('compaction did not complete', async () =>
        (await messages(at)).find((m) => m.type === 'compaction' && ['completed', 'failed'].includes(m.status)));
      assert.equal(compact.status, 'completed', JSON.stringify(compact));
      assert.ok(calls.length > beforeCompact, 'compaction did not reach the fixture');

      toolsByPrompt.set('Run the fixture planner.', { agent: 'planner', description: 'Run a local planner', prompt: 'planner-fixture-task' });
      await prompt(await create(), 'Run the fixture planner.');
      await waitFor('planner did not reach the fixture', () =>
        calls.some((c) => c.raw.includes('You are a subagent spawned by another session.') && c.raw.includes('planner-fixture-task')));

      const otherModel = { anthropic: 'claude-haiku-5-5', openrouter: 'openai/gpt-6-luna', openai: 'gpt-6-luna-healthcare' }[provider];
      toolsByPrompt.set('Try another fixture model.', { agent: 'planner', description: 'Try a different model', prompt: 'blocked-fixture-task',
        model: `${config.model.slice(0, -(model.length + 1))}/${otherModel}` });
      const blocked = await prompt(await create(), 'Try another fixture model.');
      assert.ok(blocked.some((m) => m.content?.some((c) => c.name === 'subagent' && c.state?.status === 'error')),
        `subagent must reject the alternate model: ${JSON.stringify(blocked)}`);
      for (const call of calls) {
        assert.equal(call.key === token[provider], true, 'expected the selected provider key');
        assert.equal(call.model, model, call.route);
      }
    } catch (error) {
      failures.push(`${provider}: ${error.stack}`);
    } finally {
      if (server) { server.end('fixture done'); await server.over; }
      endpoint.closeAllConnections();
      await new Promise((resolve) => endpoint.close(resolve));
      console.log(`${provider}: ${JSON.stringify(calls.map((c) => [c.route, c.model]))}`);
    }
  }
  assert.deepEqual(failures, []);
}

if (process.argv[2] === '--pinned-models') verifyPinnedModels().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
