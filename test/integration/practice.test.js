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
const { setupFactsLink } = require('../../bin/setup-facts-link.js');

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

test('browser through the Go app, practice-link and contained relay', { timeout: 300000 }, async (t) => {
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

  // Open exercises only in this private test binary, without changing the release code or its timeout.
  const source = path.join(root, 'internal/engine/practice_exercise.go');
  const code = read(source);
  assert.match(code, /^var exercisesOpen = false$/m);
  fs.writeFileSync(at('practice_exercise.go'), code.replace(/^var exercisesOpen = false$/m, 'var exercisesOpen = true'));
  fs.writeFileSync(at('overlay.json'), JSON.stringify({ Replace: { [source]: at('practice_exercise.go') } }));
  execFileSync('go', ['build', '-p', '2', '-overlay', at('overlay.json'), '-o', at('nitm'), './cmd/nitm'], { env, cwd: root, timeout: 210000 });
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
      assert.ok(hasText(started, 'synthetic provider echoed [hidden]'));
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
