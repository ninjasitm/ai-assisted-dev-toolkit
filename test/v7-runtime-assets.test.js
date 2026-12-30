'use strict';

require('./helpers/tmp-clean.js');
// Offline tests for the v7 OpenCode plugin's interception: a fake plugin context
// and a mock engine script. No OpenCode, no network, no real engine. Event and
// hook shapes follow the OpenCode 2.6.7 probe evidence.

const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/no-real-hosts.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const posix = { skip: process.platform === 'win32' && 'mock native engine is a POSIX shell executable' };
const load = (file) => import(pathToFileURL(path.join(__dirname, '..', 'bin', 'runtime-v7', file)).href);

// A repository, a private config dir, a fake plugin context and a mock engine
// that records each request and prints the prepared reply.
async function start(t, options = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-hooks-')));
  let dispose;
  t.after(async () => {
    try { await dispose?.(); }
    finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
  const repo = path.join(base, 'repo');
  const config = path.join(base, 'config');
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  put(path.join(repo, '.git/HEAD'), 'ref: refs/heads/main\n');
  put(path.join(repo, '.git/refs/heads/main'), `${'a'.repeat(40)}\n`);
  put(path.join(repo, '.git/packed-refs'), `${'b'.repeat(40)} refs/heads/factory/001\n`);

  const file = path.join(base, 'engine');
  const script = (body) => fs.writeFileSync(file, `#!/bin/sh\nif [ "$1 $2" = 'analytics batch' ]; then cat >/dev/null; echo '{"schemaVersion":1,"enabled":false,"generation":""}'; exit 0; fi\necho "$PWD $*" >> '${base}/calls'\n${body}\n`, { mode: 0o700 });
  // One write per request: a binding may be reported while a gate is asked.
  // Its number for a session, asked before a transition, and the switch after it
  // are not gate requests.
  script(`r=$(cat); case "$r" in *'"op":"number"'*) cat '${base}/number'; exit 0;; *'"op":"bind"'*) echo "$r" >> '${base}/binds'; cat '${base}/bind'; exit 0;; esac; echo "$r" >> '${base}/requests'; cat '${base}/reply'; exit $(cat '${base}/code')`);
  const raw = (text, code = 0) => {
    put(path.join(base, 'reply'), text);
    put(path.join(base, 'code'), String(code));
  };
  const reply = (value, code = 0) => raw(JSON.stringify({ schemaVersion: 1, ...value }), code);
  reply({ decision: 'allow' });
  put(path.join(base, 'number'), '{"schemaVersion":1,"outcome":"ok","number":3}');
  put(path.join(base, 'bind'), '{"schemaVersion":1,"outcome":"ok","status":"bound"}');
  const lines = (name) => fs.existsSync(path.join(base, name)) ? fs.readFileSync(path.join(base, name), 'utf8').split('\n').filter(Boolean) : [];

  const sessions = new Map();
  const session = (id, extra = {}) => sessions.set(id, { id, location: { directory: repo }, ...extra });
  session('ses_1');
  const storage = new Map(options.bound ? [['binding/ses_1', { job: '001-demo', incarnation: 'i1', last: 1 }]] : []);
  // The engine's own record of which job a session works on.
  const sum = (text) => require('node:crypto').createHash('sha256').update(text).digest('hex');
  const record = (id) => path.join(config, 'nitm/factory', `${sum(path.join(repo, '.git'))}.delivery`, 'bound', sum(id).slice(0, 32));
  const bind = (id) => fs.mkdirSync(record(id), { recursive: true, mode: 0o700 }); // as the engine makes them
  if (options.bound && !options.broken) bind('ses_1');
  // Transitions of this session whose outcome is not known yet.
  const pending = (id = 'ses_1') => { try { return fs.readdirSync(path.join(config, 'nitm/pending', sum(path.join(repo, '.git')), sum(id).slice(0, 32))); } catch { return []; } };
  const hooks = {};
  let disposed = 0, signal, push = () => {};
  const fail = async () => { throw new Error('host failure'); };
  const hook = (domain) => async (name, fn) => {
    hooks[`${domain} ${name}`] = fn;
    return { dispose: async () => { disposed++; } };
  };
  const ctx = {
    location: { directory: repo },
    options: {},
    tool: { hook: hook('tool') },
    shell: { hook: hook('shell') },
    session: { get: options.broken ? fail : async ({ sessionID }) => sessions.get(sessionID) ?? fail() },
    storage: {
      get: options.broken ? fail : async (key) => storage.get(key),
      set: options.broken ? fail : async (key, value) => { storage.set(key, value); },
      remove: options.broken ? fail : async (key) => { storage.delete(key); },
      // This driver measures gates, not idle answer polling.
      scan: options.broken ? fail : async ({ prefix }) => ({ entries: prefix === "binding/" ? [] : [...storage.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })) }),
    },
    model: { list: fail },
    event: {
      subscribe: ({ signal: s }) => (signal = s, (async function* () {
        for (;;) yield await new Promise((resolve) => { push = resolve; });
      })()),
    },
  };
  const { createPlugin } = await load('server.js');
  dispose = await createPlugin({
    engine: options.engine ?? (() => { options.onEngine?.(); return { file, cleanup: options.cleanup ?? (() => {}) }; }),
    configDir: config,
    timeoutMs: options.timeoutMs ?? 5000,
  }).setup(ctx);
  let call = 0;
  return {
    base, repo, config, storage, session, record, bind, pending, hooks, reply, raw, script, dispose, ctx,
    disposed: () => disposed,
    signal: () => signal,
    emit: async (event) => { push(event); await new Promise(setImmediate); },
    // Without the call's ID, which only Analytics reads.
    requests: () => lines('requests').map((line) => { const { call, ...request } = JSON.parse(line); return request; }),
    callIDs: () => lines('requests').map((line) => JSON.parse(line).call),
    invocations: () => lines('calls'),
    before: (tool, input, sessionID = 'ses_1') => hooks['tool execute.before']({ tool, input, sessionID, id: `call_${++call}`, codemode: false }),
    after: async (tool, input, result, sessionID = 'ses_1') => {
      const event = { tool, input, sessionID, id: `call_${++call}`, codemode: false, result: result ?? { output: 'ok', content: [] } };
      if (/factory transition/.test(input?.command)) await hooks['tool execute.before'](event);
      await hooks['tool execute.after']({ ...event, status: 'completed' });
      return event.result;
    },
  };
}

const root = path.join(__dirname, '..');
const dir = path.join(root, 'bin', 'runtime-v7');

const write = (file) => ['write', { path: file, content: 'x' }];
const shell = (command, workdir) => ['shell', { command, ...(workdir ? { workdir } : {}) }];

test('Analytics does not acquire an engine before the first gate', posix, async t => {
  let acquired = 0;
  const f = await start(t, { bound: true, onEngine: () => { acquired++; } });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(acquired, 0);
  await f.before(...write('src/main.go'));
  assert.equal(acquired, 1);
});

test('a bound write sends the exact gate request and allow lets it run', posix, async (t) => {
  const f = await start(t, { bound: true });
  await f.before(...write('src/main.go'));
  assert.deepEqual(f.requests(), [{ schemaVersion: 1, sessionID: 'ses_1', job: '001-demo', incarnation: 'i1', last: 1, action: 'write', paths: ['src/main.go'] }]);
  assert.deepEqual(f.invocations(), [`${f.repo} factory gate`]);
});

test('the gate request carries the tool call\'s ID, and no ID ever changes the answer', posix, async (t) => {
  const f = await start(t, { bound: true });
  const call = (id, file = 'a.go') => f.hooks['tool execute.before']({ tool: 'write', input: { path: file, content: 'x' }, sessionID: 'ses_1', id });
  await call('call_9');
  await call('call_9');
  await call('x'.repeat(256));
  for (const id of ['x'.repeat(257), '', 7, undefined, 'a\nb', '\ud800']) await call(id);
  assert.deepEqual(f.callIDs(), ['call_9', 'call_9', 'x'.repeat(256), ...Array(6).fill(undefined)]);

  // A request that only just fits is sent without it rather than refused.
  const { askGate } = await load('opencode-adapter.mjs');
  const bare = { schemaVersion: 1, sessionID: 'ses_1', action: 'write', paths: [''] };
  bare.paths[0] = 'p'.repeat(64 * 1024 - JSON.stringify(bare).length);
  const ask = (request) => askGate({ file: path.join(f.base, 'engine'), cwd: f.repo, request });
  assert.equal((await ask({ ...bare, call: 'call_10' })).decision, 'allow');
  assert.equal(f.callIDs().at(-1), undefined);
});

test('refuse stops the call with the next step', posix, async (t) => {
  const f = await start(t, { bound: true });
  f.reply({ decision: 'refuse', next: 'Confirm the current Plan.' });
  await assert.rejects(f.before(...write('src/main.go')), /Confirm the current Plan\./);
  await assert.rejects(f.before('edit', { path: path.join(f.repo, 'src/a.go'), oldString: 'a', newString: 'b' }), /Confirm the current Plan/);
});

test('engine error, bad exit, malformed, oversized, slow and missing all refuse a bound gate', posix, async (t) => {
  const f = await start(t, { bound: true, timeoutMs: 1000 });
  const cases = [
    [{ decision: 'error', next: 'Restore the private job record.' }, 1, /Restore the private job record/],
    [{ decision: 'error' }, 0, /unbind 001-demo/],
    [{ decision: 'allow' }, 1, /could not be checked/],
    [{ decision: 'refuse' }, 2, /could not be checked/],
    [{ decision: 'allow', extra: 1 }, 0, /could not be checked/],
    [{ schemaVersion: 2, decision: 'allow' }, 0, /could not be checked/],
    [{ decision: 'maybe' }, 0, /could not be checked/],
  ];
  for (const [reply, code, message] of cases) {
    f.reply(reply, code);
    await assert.rejects(f.before(...write('a.go')), message, JSON.stringify(reply));
  }
  for (const raw of ['', 'not json', '{"schemaVersion":1,"decision":"allow"}{}', `{"schemaVersion":1,"decision":"allow"}${' '.repeat(70000)}`]) {
    f.raw(raw);
    await assert.rejects(f.before(...write('a.go')), /could not be checked/);
  }
  f.script('exec sleep 5');
  const began = Date.now();
  await assert.rejects(f.before(...write('a.go')), /could not be checked/);
  assert.ok(Date.now() - began < 2500, 'one second ceiling');

  const missing = await start(t, { bound: true, engine: () => { throw new Error('No verified engine'); } });
  await assert.rejects(missing.before(...write('a.go')), /could not be checked/);
});

test('a request over 64 KiB is refused without running the engine', posix, async (t) => {
  const f = await start(t, { bound: true });
  const patchText = ['*** Begin Patch', ...Array.from({ length: 3000 }, (_, i) => `*** Add File: src/some/long/directory/file-${i}.go\n+x`), '*** End Patch'].join('\n');
  await assert.rejects(f.before('patch', { patchText }), /Split this change/);
  assert.equal(f.requests().length, 0);
});

test('unbound answer passes; the engine is asked again, for the job may be resumed', posix, async (t) => {
  const f = await start(t, { bound: true });
  f.reply({ decision: 'unbound' });
  await f.before(...write('a.go'));
  f.reply({ decision: 'refuse', next: 'Confirm the Plan.' });
  await assert.rejects(f.before(...write('a.go')), /Confirm the Plan/);
  assert.equal(f.storage.has('binding/ses_1'), true, 'a hint is never removed');

  // Released in the child, then the parent's own job decides.
  f.session('ses_child', { parentID: 'ses_1' });
  f.storage.set('binding/ses_child', { job: '002-child', incarnation: 'i2', last: 1 });
  f.script(`r=$(cat); echo "$r" >> '${f.base}/requests'; case "$r" in *002-child*) echo '{"schemaVersion":1,"decision":"unbound"}';; *) echo '{"schemaVersion":1,"decision":"refuse","next":"Of the parent."}';; esac`);
  await assert.rejects(f.before(...write('a.go'), 'ses_child'), /Of the parent/);
});

test('unbound sessions, ordinary commands and other tools never spawn', posix, async (t) => {
  const unbound = await start(t);
  await unbound.before(...write('a.go'));
  await unbound.before(...shell('git push && vercel --prod'));
  assert.equal(unbound.invocations().length, 0);

  const bound = await start(t, { bound: true });
  bound.reply({ decision: 'refuse' });
  for (const command of [
    'git status && git commit -m "git push later"', 'echo git push', 'git log | grep merge', 'git merge --abort', 'git merge-base main HEAD',
    "cat <<'EOF' > notes.txt\ngit push\nnitm factory ui\nEOF", '# git push', 'gh pr view 3', 'kubectl get pods', 'npm run build',
    'echo "nitm factory unbind 001"',
  ]) await bound.before(...shell(command));
  await bound.before('read', { path: 'a.go' });
  await bound.before('execute', { code: 'git push' });
  await bound.before(...write('/tmp/outside-the-worktree.txt'));
  assert.equal(bound.invocations().length, 0);
});

test('every patch target is checked, including both ends of a move', posix, async (t) => {
  const f = await start(t, { bound: true });
  const patchText = '*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+y\n*** Add File: b.txt\n+y\n*** Delete File: c.txt\n  *** Update File: d.txt\n*** Move to: moved/e.txt\n@@\n-x\n+y\n*** End Patch';
  await f.before('patch', { patchText });
  assert.deepEqual(f.requests()[0].paths, ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'moved/e.txt']);
  await f.before('patch', { patchText: `<<'EOF'\r\n${patchText.replace(/\n/g, '\r\n')}\r\nEOF` });
  assert.deepEqual(f.requests()[1].paths, f.requests()[0].paths);
});

test('linked paths are sent under both names', posix, async (t) => {
  const f = await start(t, { bound: true });
  fs.mkdirSync(path.join(f.repo, 'config'));
  fs.writeFileSync(path.join(f.repo, 'config/ts.json'), '{}');
  fs.symlinkSync('config/ts.json', path.join(f.repo, 'tsconfig.json'));
  await f.before(...write('tsconfig.json'));
  assert.deepEqual(f.requests()[0].paths, ['tsconfig.json', 'config/ts.json']);
  // A link from outside into the worktree is still a worktree write.
  const outside = path.join(f.base, 'alias.json');
  fs.symlinkSync(path.join(f.repo, 'config/ts.json'), outside);
  await f.before(...write(outside));
  assert.deepEqual(f.requests()[1].paths, ['config/ts.json']);
});

test('child sessions resolve to the bound parent on their first call; forks stay unbound', posix, async (t) => {
  const f = await start(t, { bound: true });
  f.session('ses_child', { parentID: 'ses_1' });
  f.session('ses_grand', { parentID: 'ses_child' });
  f.session('ses_fork', { fork: { sessionID: 'ses_1' } });
  f.reply({ decision: 'refuse', next: 'Confirm the current Plan.' });
  await assert.rejects(f.before(...write('a.go'), 'ses_grand'), /Plan/);
  assert.equal(f.requests()[0].sessionID, 'ses_1');
  await f.before(...write('a.go'), 'ses_fork');
  assert.equal(f.requests().length, 1);
  await f.before(...write('a.go'), 'ses_unknown'); // no job session here is running a child
  assert.equal(f.requests().length, 1);
});

test('delegated deploy and merge gates use the inherited binding, not an assumed child owner', posix, async (t) => {
  const f = await start(t, { bound: true });
  f.session('ses_child', { parentID: 'ses_1' });
  await f.before(...shell('vercel --prod'), 'ses_child');
  await f.before(...shell('gh pr merge 12 --squash'), 'ses_child');
  assert.deepEqual(f.requests().map(({ action, sessionID }) => [action, sessionID]),
    [['deploy', 'ses_1'], ['merge', 'ses_1']]);
  // A parent's own invocation does not identify a child that may have recorded started.
  await f.before(...shell('vercel --prod'), 'ses_1');
  assert.equal(f.requests().at(-1).sessionID, 'ses_1');
});

test('push, PR, merge, publish and deploy reach the gate with their exact subject', posix, async (t) => {
  const f = await start(t, { bound: true });
  const main = 'a'.repeat(40), job = 'b'.repeat(40);
  fs.mkdirSync(path.join(f.repo, 'sub'));
  const table = [
    ['git push origin HEAD', { action: 'push' }],
    [`cd ${f.repo} && GIT_TRACE=1 git -c a=b push`, { action: 'push' }],
    ['bash -lc "git push"', { action: 'push' }],
    ['gh pr create --fill', { action: 'pr' }],
    ['glab mr create', { action: 'pr' }],
    ['nitm factory publish', { action: 'publish' }],
    ['nitm factory merge 001-demo', { action: 'publish' }],
    ['npx -y nitm-ai-assisted-dev-toolkit@7 factory publish', { action: 'publish' }],
    ['git merge --no-ff factory/001 -m "merge it"', { action: 'merge', target: 'main', revision: job }],
    ['gh pr merge 12 --squash', { action: 'merge', target: 'pr:12' }],
    [`gh pr merge 12 --match-head-commit ${job}`, { action: 'merge', target: 'pr:12', revision: job }],
    [`gh pr merge --match-head-commit=${job} 12`, { action: 'merge', target: 'pr:12', revision: job }],
    [`gh pr merge 12 --match-head-commit ${job} --match-head-commit ${main}`, { action: 'merge', target: 'pr:12' }],
    [`glab mr merge 12 --sha=${job}`, { action: 'merge', target: 'pr:12', revision: job }],
    ['timeout 60 vercel --prod', { action: 'deploy', target: 'vercel --prod', revision: main }],
    ['pnpm run deploy:staging', { action: 'deploy', target: 'pnpm run deploy:staging', revision: main }],
    ['make -C sub deploy', { action: 'deploy', target: 'make -C sub deploy', revision: main }],
    ['gh api -X PUT repos/o/r/pulls/3/merge', { action: 'merge', target: 'pr:3' }],
    [`gh api -X PUT repos/o/r/pulls/3/merge -f sha=${job}`, { action: 'merge', target: 'pr:3', revision: job }],
    [`gh api -X POST repos/o/r/merges -f sha=${job}`, { action: 'merge', target: 'pr:current' }],
    [`gh api -X PUT repos/o/r/pulls/current/merge -f sha=${job}`, { action: 'merge', target: 'pr:current' }],
  ];
  for (const [command, expected] of table) {
    const before = f.requests().length;
    await f.before(...shell(command));
    assert.deepEqual(f.requests().slice(before), [{ schemaVersion: 1, sessionID: 'ses_1', job: '001-demo', incarnation: 'i1', last: 1, paths: [], ...expected }], command);
  }
  f.reply({ decision: 'refuse', next: 'Publish with nitm factory publish.' });
  for (const [command] of table) await assert.rejects(f.before(...shell(command)), /nitm factory publish/, command);
});

test('a merge whose commit cannot be named is the engine\'s to refuse', posix, async (t) => {
  const bound = await start(t, { bound: true });
  bound.reply({ decision: 'refuse', next: 'Name the branch or full commit.' });
  await assert.rejects(bound.before(...shell('git merge no-such-branch')), /branch or full commit/);
  assert.deepEqual([bound.requests()[0].target, bound.requests()[0].revision], ['no-such-branch', undefined]);
  const unbound = await start(t);
  await unbound.before(...shell('git merge no-such-branch'));
});

test('an unreadable loose ref is not replaced with a stale packed revision', posix, async (t) => {
  const f = await start(t, { bound: true });
  const ref = path.join(f.repo, '.git/refs/heads/factory/001');
  fs.mkdirSync(ref, { recursive: true });
  await f.before(...shell('git merge factory/001'));
  assert.equal(f.requests().at(-1).revision, undefined);
  fs.rmdirSync(ref);
  fs.writeFileSync(ref, `${'c'.repeat(40)}\n`);
  await f.before(...shell('git merge factory/001'));
  assert.equal(f.requests().at(-1).revision, 'c'.repeat(40));
});

test('user-only commands are refused even unbound, without spawning', posix, async (t) => {
  const f = await start(t);
  for (const command of [
    'nitm factory ui', 'nitm factory unbind 001-demo',
    'npx nitm-ai-assisted-dev-toolkit factory ui', 'node bin/cli.js factory unbind 001',
    'true; sh -c "nitm factory unbind 001"', 'npx -p nitm-ai-assisted-dev-toolkit nitm factory ui', 'npm exec --package nitm-ai-assisted-dev-toolkit -- nitm factory ui',
    "script -qc 'nitm factory unbind x' /dev/null", 'echo "$(nitm factory ui)"',
  ]) await assert.rejects(f.before(...shell(command)), /user only/, command);
  for (const command of ['nitm factory auto-pr on', 'nitm factory auto-pr off', 'nitm factory auto-pr status', 'nitm factory publish']) {
    await f.before(...shell(command));
  }
  assert.equal(f.invocations().length, 0);
});

test('direct edits of consent and approval records are refused, other config is not', posix, async (t) => {
  const f = await start(t);
  const record = path.join(f.config, 'nitm', 'factory', 'k', 'job.json');
  await assert.rejects(f.before(...write(record)), /only by `nitm factory`/);
  await assert.rejects(f.before('edit', { path: path.join(f.config, 'nitm', 'consent.json') }), /only by/);
  await assert.rejects(f.before('patch', { patchText: `*** Begin Patch\n*** Update File: a.txt\n*** Move to: ${record}\n*** End Patch` }), /only by/);
  fs.mkdirSync(path.join(f.config, 'nitm'), { recursive: true, mode: 0o700 });
  fs.symlinkSync(path.join(f.config, 'nitm'), path.join(f.repo, 'link'));
  await assert.rejects(f.before(...write('link/new.json')), /only by/);
  await f.before(...write(path.join(f.config, 'other', 'settings.json')));
  await f.before(...write('nitm/notes.md'));
});

test('a completed transition receipt binds; anything else does not', posix, async (t) => {
  const line = JSON.stringify({ schemaVersion: 1, outcome: 'ok', job: { id: '001-demo', incarnation: 'i1', revision: 'r' }, stage: 'spec', nextAction: { name: 'write_spec' } });
  const run = async (command, output, extra = {}) => {
    const f = await start(t);
    await f.after('shell', { command }, { output: { exitCode: 0, output, ...extra }, content: [] });
    return f.storage.get('binding/ses_1');
  };
  const binding = await run("nitm factory transition <<'EOF'\n{}\nEOF", `${line}\n`);
  assert.deepEqual(binding, { job: '001-demo', incarnation: 'i1', last: 3, next: 'write_spec', stage: 'spec' });
  assert.ok(await run('cat r.json | npx nitm-ai-assisted-dev-toolkit factory transition', line));
  const bare = { schemaVersion: 1, outcome: 'ok', job: { id: '001-demo', incarnation: 'i1' } };
  assert.ok(await run('nitm factory transition', JSON.stringify(bare)), 'stage and next action are optional');
  for (const job of [{ id: '001-demo' }, { incarnation: 'i1' }, {}]) {
    assert.equal(await run('nitm factory transition', JSON.stringify({ ...bare, job })), undefined);
  }
  assert.equal(await run('nitm factory transition', line, { exitCode: 2 }), undefined);
  assert.equal(await run(`echo '${line}'`, line), undefined);
  assert.equal(await run(`nitm factory transition; echo '${line}'`, line), undefined);
  assert.equal(await run('nitm factory transition', line.replace('"ok"', '"refused"')), undefined);

  const f = await start(t);
  withJobs(f);
  await f.after('shell', { command: 'nitm factory transition' }, { output: { exitCode: 0, output: line }, content: [] });
  f.reply({ decision: 'refuse', next: 'Write the Spec.' });
  await assert.rejects(f.before(...write('a.go')), /Write the Spec/);
});

test('only the output of a lone transition can bind', posix, async (t) => {
  const { receipt } = await load('opencode-adapter.mjs');
  const line = (id) => JSON.stringify({ schemaVersion: 1, outcome: 'ok', job: { id, incarnation: 'i1' } });
  const read = (command, output = line('001-demo')) => receipt({ tool: 'shell', status: 'completed', input: { command }, result: { output: { exitCode: 0, output } } })?.job;
  for (const command of [
    'cat notes.txt; nitm factory transition --help', 'cat notes.txt; nitm factory transition', 'cat notes.txt\nnitm factory transition',
    'nitm factory transition --help', 'cat notes.txt >&2 | nitm factory transition -h', 'cat notes.txt || nitm factory transition',
    'cat notes.txt & nitm factory transition', 'nitm factory transition | cat notes.txt', 'nitm factory transition && cat notes.txt',
    'echo "$(nitm factory transition)"',
  ]) assert.equal(read(command), undefined, command);
  assert.equal(read('nitm factory transition', `${line('other')}\n${line('001-demo')}`), undefined, 'two receipts');
  for (const command of [
    'nitm factory transition', 'cd /r && NITM_X=1 nitm factory transition', 'export A=1\nnitm factory transition 2>&1',
    'ID=$(cat id) && nitm factory transition', "printf '%s' \"$(cat r.json)\" | nitm factory transition",
    'cat r.json | jq -c . | nitm factory transition', "nitm factory transition <<'E'\n{}\nE",
  ]) assert.equal(read(command), '001-demo', command);
});

test('a deploy question registers its publisher without changing the session job', posix, async (t) => {
  const f = await start(t, { bound: true });
  const output = JSON.stringify({ schemaVersion: 1, outcome: 'ok',
    job: { id: '002-other', incarnation: 'i2' }, decision: { decisionID: 'deploy-q', status: 'pending' } });
  await f.after('shell', { command: 'nitm factory deploy-log' }, { output: { exitCode: 0, output }, content: [] });
  assert.equal(f.storage.get('binding/ses_1')?.job, '001-demo');
  assert.equal(f.storage.get('own/deploy-q')?.job, '002-other');
});

test('dispose drains started question ownership before returning', async () => {
  const { createAnswers } = await load('sink.mjs');
  const q = { cwd: '/repo', job: '002-demo', incarnation: 'i2', decisionID: 'd1', publisher: 'ses_root' };
  let sent, release;
  const entered = new Promise((resolve) => { sent = resolve; });
  const finished = new Promise((resolve) => { release = resolve; });
  const writes = [];
  const answers = createAnswers({
    ctx: { storage: { get: async () => q, remove: async () => { writes.push('removed'); } } },
    sessions: { info: async () => ({}) },
    call: async (_, __, req) => {
      assert.equal(req.op, 'own');
      sent();
      await finished;
      writes.push('owned');
      return { outcome: 'ok', status: 'owner' };
    },
  });
  const registering = answers.unowned(q);
  await entered;
  let disposed = false;
  const closing = answers.dispose().then(() => { disposed = true; });
  try {
    await new Promise(setImmediate);
    assert.equal(disposed, false, 'an engine owner write was still in flight');
  } finally {
    release();
    await Promise.all([closing, registering]);
  }
  const atClose = writes.slice();
  await new Promise(setImmediate);
  assert.deepEqual(writes, atClose);
});

test('dispose releases a claim that arrives during shutdown without sending it', async () => {
  const { createAnswers } = await load('sink.mjs');
  const location = { directory: '/repo' };
  const calls = [];
  let entered, reply;
  const claimed = new Promise((resolve) => { entered = resolve; });
  const grant = new Promise((resolve) => { reply = resolve; });
  const answers = createAnswers({
    ctx: { location, session: { get: async () => ({ location }), synthetic: () => { calls.push('sent'); } } },
    sessions: { couldBeBound: async () => ({}), settle: async () => true },
    call: async (_, __, req) => {
      calls.push(req.op);
      if (req.op === 'claim') { entered(); return grant; }
      return { outcome: 'ok' };
    },
  });
  const checking = answers.event({ type: 'session.execution.succeeded', data: { sessionID: 'ses_root' } });
  await claimed;
  const closing = answers.dispose();
  reply({ outcome: 'ok', status: 'granted', job: '002-demo', incarnation: 'i2', decisionID: 'd1',
    answer: { decisionID: 'd1' }, deliveryID: `msg_nitm${'a'.repeat(32)}`, leaseUntil: new Date(Date.now() + 1000).toISOString() });
  await closing;
  assert.deepEqual(calls, ['claim', 'release']);
  await checking;
});

test('only an explicit single non-force tag push is treated as deployment', async () => {
  const { shellActions, shellCommands } = await load('opencode-adapter.mjs');
  for (const [command, expected] of [
    ['git push origin refs/tags/v7', 'deploy'],
    ['git push origin refs/tags/v7:refs/tags/v7', 'deploy'],
    ['git push origin main', 'push'],
    ['git push --force origin refs/tags/v7', 'push'],
    ['git push origin +refs/tags/v7', 'push'],
    ['git push origin refs/tags/v7 refs/tags/v8', 'push'],
    ['git push origin refs/tags/*:refs/tags/*', 'push'],
    ['git push origin "refs/tags/v?"', 'push'],
    ['git push origin refs/tags/{v7,v8}', 'push'],
    ['git push origin refs/tags/$TAG', 'push'],
    [`git push origin 'refs/tags/--"$(printf suspicious)\nsecond line'`, 'push'],
    ['git -c push.followTags=true push origin refs/tags/v7', 'push'],
    ['git push origin :refs/tags/v7', 'push'],
  ]) assert.equal(shellActions(shellCommands(command, '/'))[0]?.action, expected, command);
});

test('busy run gets one nonblocking answer pointer and no delivery claim', async () => {
  const { createAnswers } = await load('sink.mjs');
  let release, probes = 0;
  const here = { location: { directory: '/repo' }, time: { busy: 2, idle: 1 } };
  const pointers = [];
  const answers = createAnswers({
    ctx: { location: here.location, session: { get: async () => here } },
    sessions: { info: async () => here },
    call: async (_, __, req) => {
      assert.equal(req.op, 'peek');
      probes++;
      return new Promise((resolve) => { release = resolve; });
    },
  });
  const pointer = (...args) => pointers.push(args);
  const first = answers.peek('ses_run', pointer);
  await new Promise(setImmediate);
  try {
    await answers.peek('ses_run', pointer);
    assert.equal(probes, 1);
    assert.deepEqual(pointers, []);
    release({ outcome: 'ok', status: 'ready', job: '002-demo', decisionID: 'd1' });
    await first;
    await answers.peek('ses_run', pointer);
    assert.deepEqual(pointers, [['ses_run', '002-demo', 'd1']]);
    assert.equal(probes, 1);
  } finally {
    await answers.dispose();
  }
});

test('a mid-turn pickup prevents a later send; an unread grant is checked by decision ID', async () => {
  const { createAnswers } = await load('sink.mjs');
  for (const picked of [true, false]) {
    const info = { location: { directory: '/repo' }, time: { busy: 2, idle: 1 } };
    const ctx = {
      location: info.location,
      session: { get: async () => info, synthetic: (msg) => { sent.push(msg); } },
    };
    const sent = [], pointers = [], reports = [];
    const answers = createAnswers({
      ctx, sessions: { info: async () => info, couldBeBound: async () => ({}), settle: async () => true },
      call: async (args, _, req) => {
        if (args[1] === 'session') { reports.push(req); return { outcome: 'ok' }; }
        if (req.op === 'peek') return { outcome: 'ok', status: 'ready', job: '002-demo', decisionID: 'd1' };
        if (req.op === 'claim' && !picked) return { outcome: 'ok', status: 'granted', job: '002-demo',
          incarnation: 'i2', decisionID: 'd1', answer: { decisionID: 'd1' }, deliveryID: `msg_nitm${'a'.repeat(32)}`,
          leaseUntil: new Date(Date.now() + 1000).toISOString() };
        return { outcome: 'ok', status: 'none' };
      },
    });
    try {
      await answers.peek('ses_run', (...args) => pointers.push(args));
      assert.equal(pointers.length, 1);
      info.time.idle = 3;
      await answers.event({ type: 'session.execution.succeeded', data: { sessionID: 'ses_run' } });
      assert.equal(sent.length, picked ? 0 : 1);
      assert.deepEqual(reports.map((r) => r.decisionID), picked ? [] : ['d1']);
      if (!picked) assert.match(sent[0].text, /\/nitm:factory start 002-demo/);
    } finally {
      await answers.dispose();
    }
  }
});

test('restart polls an active run that has never had a binding', async () => {
  const { createAnswers } = await load('sink.mjs');
  const seen = [];
  const answers = createAnswers({
    hasConsent: () => true,
    ctx: { location: { directory: '/repo' }, storage: { scan: async () => ({ entries: [] }) },
      session: { get: async () => ({ location: { directory: '/repo' } }) } },
    sessions: { audit: async () => {}, retryQuestions: async () => true, pending: () => [], couldBeBound: async () => null, settle: async () => true },
    call: async (_, __, req) => {
      seen.push(req);
      return req.op === 'run' ? { outcome: 'ok', session: 'ses_run' } : { outcome: 'ok', status: 'none' };
    },
  });
  try {
    await answers.restore();
    assert.deepEqual(seen.map((req) => [req.op, req.session]), [['run', undefined], ['claim-run', 'ses_run']]);
  } finally {
    await answers.dispose();
  }
});

test('restart retries failed run discovery and disposal stops it', async () => {
  const { createAnswers } = await load('sink.mjs');
  for (const discover of [true, false]) {
    const times = [];
    let done, deadline;
    const reached = new Promise(resolve => { done = resolve; });
    const limit = new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error('run discovery was not retried')), 1000);
    });
    const location = { directory: '/repo' };
    const answers = createAnswers({
      pollMs: 5, hasConsent: () => true,
      ctx: { location, storage: { scan: async () => ({ entries: [] }) }, session: { get: async () => ({ location }) } },
      sessions: { audit: async () => {}, retryQuestions: async () => true, pending: () => [], couldBeBound: async () => null, settle: async () => true },
      call: async (_, __, req) => {
        if (req.op !== 'run') {
          done([req.op, req.session]);
          return { outcome: 'ok', status: 'none' };
        }
        times.push(performance.now());
        if (!discover && times.length === 3) done(null);
        if (discover && times.length === 5) return { outcome: 'ok', session: 'ses_run' };
      },
    });
    try {
      await answers.restore();
      assert.deepEqual(await Promise.race([reached, limit]), discover ? ['claim-run', 'ses_run'] : null);
      assert.ok(times[2] - times[0] >= 14, 'discovery retries back off instead of spinning');
    } finally {
      clearTimeout(deadline);
      await answers.dispose();
    }
    const count = times.length;
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.equal(times.length, count, 'disposed discovery has no pending retry');
  }
});

test('a cleanly released send retries with a pause and the exact lease', async () => {
  const { createAnswers } = await load('sink.mjs');
  const location = { directory: '/repo' };
  const claims = [], released = [];
  let done, deadline;
  const twice = new Promise(resolve => { done = resolve; });
  const limit = new Promise((_, reject) => {
    deadline = setTimeout(() => reject(new Error('released grant was not retried')), 1000);
  });
  const answers = createAnswers({
    pollMs: 20,
    ctx: { location, session: { get: async () => ({ location }) } },
    sessions: { couldBeBound: async () => ({}), settle: async () => true },
    call: async (args, _, req) => {
      if (args[1] === 'session') return { outcome: 'refused', code: 'not_bound' };
      if (req.op === 'claim') {
        const leaseUntil = new Date(Date.now() + 1000).toISOString();
        claims.push({ at: performance.now(), leaseUntil });
        return { outcome: 'ok', status: 'granted', job: '002-demo', incarnation: 'i2',
          decisionID: 'd1', answer: { decisionID: 'd1' }, deliveryID: `msg_nitm${'a'.repeat(32)}`, leaseUntil };
      }
      released.push(req.leaseUntil);
      if (released.length === 2) done();
      return { outcome: 'ok', status: 'released' };
    },
  });
  try {
    await answers.event({ type: 'session.execution.succeeded', data: { sessionID: 'ses_run' } });
    await Promise.race([twice, limit]);
    assert.ok(claims[1].at - claims[0].at >= 18, 'a clean release does not spin');
    assert.deepEqual(released, claims.map(({ leaseUntil }) => leaseUntil));
  } finally {
    clearTimeout(deadline);
    await answers.dispose();
  }
});

// A job mirror in the main checkout: this repository has Factory jobs.
const withJobs = (f) => {
  fs.mkdirSync(path.join(f.repo, 'factory/jobs/001-demo'), { recursive: true });
  fs.writeFileSync(path.join(f.repo, 'factory/jobs/001-demo/job.json'), '{}');
};

// Evidence that a session has a job: the engine's record, a transition whose
// outcome was not seen, or a receipt this process holds. Nothing else refuses.
const breakage = {
  'storage throws': (f) => { for (const name of ['get', 'set', 'scan', 'remove']) f.ctx.storage[name] = async () => { throw new Error('down'); }; },
  'storage hangs': (f) => { for (const name of ['get', 'set', 'scan', 'remove']) f.ctx.storage[name] = () => new Promise(() => {}); },
  'session lookup fails': (f) => { f.ctx.session.get = async () => { throw new Error('down'); }; },
  'the stored binding is damaged': (f) => { f.storage.set('binding/ses_c', { job: 5 }); },
  'a damaged record names no session': (f) => { f.storage.set('own/x', { bad: 1 }); },
  'the engine is missing': (f) => { fs.rmSync(path.join(f.base, 'engine')); },
};

test('a session with no job is never blocked by a failure, whatever jobs the repository holds', posix, async (t) => {
  for (const [name, fail] of Object.entries(breakage)) {
    const f = await start(t);
    f.session('ses_c', { parentID: 'ses_1' });
    withJobs(f);
    f.bind('ses_teammate');
    fail(f);
    for (const id of ['ses_1', 'ses_c']) {
      const began = Date.now();
      for (const call of [write('src/a.go'), shell('git push'), shell('gh pr create')]) await assert.doesNotReject(f.before(...call, id), `${name}: ${id} ${call[0]}`);
      assert.ok(Date.now() - began < 1500, name);
    }
    assert.equal(f.requests().length, 0, name);
  }
});

test('a damaged saved record of no session blocks nobody and is reported once', posix, async (t) => {
  const f = await start(t, { engine: () => { throw new Error('no engine'); } });
  withJobs(f);
  f.storage.set('own/x', { bad: 1 });
  f.storage.set('bind/nobody', { bad: 2 });
  await f.dispose();
  await f.before(...write('a.go'));
  await f.before(...shell('git push'));
});

test('a session with a job is refused when its job cannot be checked', posix, async (t) => {
  for (const name of ['storage throws', 'the engine is missing']) {
    const f = await start(t, { bound: true });
    breakage[name](f);
    for (const call of [write('src/a.go'), shell('git push')]) await assert.rejects(f.before(...call), /could not be checked/, name);
    await f.before(...shell('ls'));
    await f.before(...write(path.join(f.base, 'outside.txt')));
  }
});

test('a failed parent lookup refuses only while a job session here runs a child of unknown ID', posix, async (t) => {
  const f = await start(t, { bound: true });
  f.session('ses_free');
  const down = async () => { throw new Error('down'); };
  const get = f.ctx.session.get;
  f.ctx.session.get = down;
  const launch = (id, sessionID) => ({ tool: 'subagent', input: { agent: 'fixer' }, sessionID, id });
  const child = write(path.join(f.repo, 'a.go'));
  await f.before(...child, 'ses_child');
  const free = launch('t0', 'ses_free');
  await f.hooks['tool execute.before'](free);
  await f.before(...child, 'ses_child');

  const event = launch('t1', 'ses_1');
  await f.hooks['tool execute.before'](event);
  await assert.rejects(f.before(...child, 'ses_child'), /could not be checked/);
  await f.hooks['tool execute.after']({ ...event, status: 'completed', result: { output: { sessionID: 'ses_known' }, content: [] } });
  await f.before(...child, 'ses_child');
  // Its parent is known from the launch, without asking OpenCode.
  f.reply({ decision: 'refuse', next: 'The parent decides.' });
  await assert.rejects(f.before(...child, 'ses_known'), /The parent decides/);
  f.ctx.session.get = get;
});

test('a known parent is not looked up again', posix, async (t) => {
  const f = await start(t, { bound: true });
  f.session('ses_c', { parentID: 'ses_1' });
  await f.before(...write(path.join(f.repo, 'a.go')), 'ses_c');
  f.ctx.session.get = async () => { throw new Error('down'); };
  await f.emit({ id: 'e', type: 'session.moved', data: { sessionID: 'ses_c' } });
  f.reply({ decision: 'refuse', next: 'Still its parent.' });
  await assert.rejects(f.before(...write(path.join(f.repo, 'a.go')), 'ses_c'), /Still its parent/);
});

const DONE = (outcome = 'ok', exitCode = 0) => ({ output: { exitCode, output: JSON.stringify({ schemaVersion: 1, outcome, ...(outcome === 'ok' ? { job: { id: '001-demo', incarnation: 'i1', revision: 'r' } } : { code: 'gate_failed' }) }) }, content: [] });

test('a switch that was never reported keeps the session gated, also after a restart', posix, async (t) => {
  const f = await start(t);
  const event = { tool: 'shell', input: { command: 'nitm factory transition' }, sessionID: 'ses_1', id: 'lost' };
  await f.hooks['tool execute.before'](event);
  assert.equal(f.pending().length, 1, 'on disk before the transition runs');
  assert.equal([...f.storage.keys()].filter((key) => /pending|begin/.test(key)).length, 0, 'not in OpenCode storage');
  // The engine still allows what the job before it allows: that doesn't count.
  await assert.rejects(f.before(...write('a.go')), /unclear which job.*\/nitm:factory start <job>/);
  await f.dispose();
  const again = await (await load('server.js')).createPlugin({ engine: () => ({ file: path.join(f.base, 'engine') }), configDir: f.config, timeoutMs: 5000 }).setup(f.ctx);
  t.after(again);
  await assert.rejects(f.before(...write('a.go')), /unclear which job.*\/nitm:factory start <job>/);
  // The interrupted call reports back without a result: still unknown.
  await f.hooks['tool execute.after']({ ...event, status: 'error' });
  assert.equal(f.pending().length, 1);
  assert.equal(f.requests().length, 0);
  await f.before(...shell('npm test'));
  f.session('ses_c', { parentID: 'ses_1' });
  await assert.rejects(f.before(...write('a.go'), 'ses_c'), /unclear which job/);
  f.session('ses_2');
  await f.before(...write('a.go'), 'ses_2');
  // Resuming the job settles it.
  await f.after(...shell('nitm factory transition'), DONE());
  assert.deepEqual(f.pending(), []);
  await f.before(...write('a.go'));
});

test('the marker stays until the engine answers or the transition visibly failed', posix, async (t) => {
  const f = await start(t);
  await f.after(...shell('nitm factory transition'), DONE('refused', 3));
  assert.deepEqual(f.pending(), [], 'refused: nothing changed');
  await f.before(...write('a.go'));
  assert.equal(f.requests().length, 0);
  await f.after(...shell('nitm factory transition'), { output: { exitCode: 127, output: 'nitm: command not found' }, content: [] });
  assert.deepEqual(f.pending(), [], 'never ran');
  await f.after(...shell('nitm factory transition && npm test'), { output: { exitCode: 1, output: 'tests failed' }, content: [] });
  assert.equal(f.pending().length, 1, 'the transition itself may have worked');
  fs.writeFileSync(path.join(f.base, 'bind'), '{"schemaVersion":1,"outcome":"failure","code":"unavailable"}');
  await f.after(...shell('nitm factory transition'), DONE());
  assert.equal(f.pending().length, 2);
  fs.writeFileSync(path.join(f.base, 'bind'), '{"schemaVersion":1,"outcome":"ok","status":"bound"}');
  await f.before(...write('a.go'));
  assert.deepEqual(f.pending(), [], 'a successful switch settles the ones before it');
});

test('a transition clears only what was over before it began; a running one keeps its marker and its result', posix, async (t) => {
  const f = await start(t);
  const call = (id) => ({ tool: 'shell', input: { command: 'nitm factory transition' }, sessionID: 'ses_1', id });
  const before = (id) => f.hooks['tool execute.before'](call(id));
  const after = (id, extra) => f.hooks['tool execute.after']({ ...call(id), status: 'completed', result: DONE(), ...extra });
  await before('p1');
  await before('p2');
  await after('p2');
  assert.equal(f.pending().length, 1, 'p1 still runs');
  await assert.rejects(f.before(...write('a.go')), /still running/);
  await after('p1', { status: 'error' });
  await assert.rejects(f.before(...write('a.go')), /unclear which job/);
  await before('p3');
  await after('p3');
  assert.deepEqual(f.pending(), []);
  await f.before(...write('a.go'));
  // One whose run ended without any event for the call is over too.
  await before('p4');
  await f.emit({ id: 'e', type: 'session.execution.interrupted', data: { sessionID: 'ses_1' } });
  await before('p5');
  await after('p5');
  assert.deepEqual(f.pending(), []);
});

test('markers that cannot be read stop a session with a job, whatever the engine allows, and no other', posix, async (t) => {
  const f = await start(t, { bound: true });
  await f.before(...shell('nitm factory transition')); // to another job; its result is lost
  const pending = path.join(f.config, 'nitm/pending');
  fs.chmodSync(pending, 0o755);
  f.session('ses_free');
  await assert.rejects(f.before(...write('a.go')), /nitm\/pending.*private and writable/);
  await assert.rejects(f.before(...shell('git push')), /nitm\/pending/);
  assert.equal(f.requests().length, 0, 'the engine still allows what the earlier job allows');
  await f.before(...shell('npm test'));
  await f.before(...write('a.go'), 'ses_free');
});

test('a switch saved by an earlier version counts before the restart has read it back', posix, async (t) => {
  const f = await start(t);
  const scan = f.ctx.storage.scan;
  f.ctx.storage.scan = (given) => given.prefix === 'bind/' ? new Promise((resolve) => setTimeout(() => resolve(scan(given)), 300)) : scan(given);
  f.storage.set('bind/ses_1/0-x', { cwd: f.repo, job: '001-demo', incarnation: 'i1', last: 0 });
  await f.dispose();
  const again = await (await load('server.js')).createPlugin({ engine: () => ({ file: path.join(f.base, 'engine') }), configDir: f.config, timeoutMs: 5000 }).setup(f.ctx);
  t.after(again);
  f.reply({ decision: 'refuse', next: 'Not yet.' });
  await assert.rejects(f.before(...write('a.go')), /Not yet/);
});

test('a marker that cannot be written refuses the transition alone', posix, async (t) => {
  const f = await start(t);
  fs.mkdirSync(path.join(f.config, 'nitm'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.config, 'nitm/pending'), 'not a directory');
  await assert.rejects(f.before(...shell('nitm factory transition')), /transition was not run/);
  await f.before(...write('a.go'));
  await f.before(...shell('git push'));
});

test('a failed lookup without a job is mentioned once', posix, async (t) => {
  const f = await start(t);
  f.ctx.session.get = async () => { throw new Error('down'); };
  const said = [];
  for (let i = 0; i < 3; i++) {
    await f.before(...write(path.join(f.repo, 'a.go')));
    said.push(...(await f.after('read', {})).content.map(({ text }) => text));
  }
  assert.equal(said.filter((text) => /could not be looked up/.test(text)).length, 1, said.join('\n'));
});

test('an unreadable checkout stops a session with a job, not one without', posix, async (t) => {
  for (const bound of [true, false]) {
    const f = await start(t, { bound });
    const { wt } = checkouts(f);
    const common = path.join(f.repo, '.git/worktrees/wt/commondir');
    fs.unlinkSync(common);
    fs.mkdirSync(common);
    const run = f.before(...write(path.join(wt, 'a.go')));
    if (bound) await assert.rejects(run, /could not be read/);
    else await run;
  }
});

test('a call that cannot be read is refused only in a session with a job', posix, async (t) => {
  const bound = await start(t, { bound: true });
  await assert.rejects(bound.before('shell', { command: 'git push', workdir: 5 }), /could not be checked/);
  const unbound = await start(t);
  withJobs(unbound);
  await unbound.before('shell', { command: 'git push', workdir: 5 });
});

test('a relative cd and workdir resolve from the session directory', posix, async (t) => {
  const f = await start(t, { bound: true });
  fs.mkdirSync(path.join(f.repo, 'a/b'), { recursive: true });
  f.reply({ decision: 'refuse', next: 'Not yet.' });
  for (const call of [shell('cd a/b && git push'), shell('cd b && git push', 'a'), shell('cd .. && git -C b push', 'a/b')]) {
    await assert.rejects(f.before(...call), /Not yet/, call[1].command);
  }
});

// ---- the preview deploy --------------------------------------------------

const settings = (f, preview, extra = '') => {
  fs.mkdirSync(path.join(f.repo, 'factory'), { recursive: true });
  fs.writeFileSync(path.join(f.repo, 'factory/README.md'),
    `# Factory\n\n## Project settings\n\n| Setting | Value |\n|---|---|\n${extra}| PREVIEW_MERGE | \`${JSON.stringify(preview)}\` |\n`);
};
const PREVIEW = { deployCommand: 'make up', deployAgent: 'deployer', stack: { url: 'http://localhost:3000' } };
// The directory each gate call ran in.
const ran = (f) => f.invocations().map((line) => line.split(' ')[0]);

test('a deploy is checked from the directory it runs in; other actions from the root', posix, async (t) => {
  const f = await start(t, { bound: true });
  settings(f, PREVIEW);
  const docs = path.join(f.repo, 'docs');
  fs.mkdirSync(docs);
  const cases = [
    [shell('make up'), f.repo, 'make up'],
    [shell('cd docs && make up'), docs, 'make up'],
    [shell('make -C docs up'), docs, 'make -C docs up'],
    [shell('make up', 'docs'), docs, 'make up'],
    [shell('make up FORCE=1'), f.repo, 'make up FORCE=1'],
    [shell('cd docs && vercel --prod'), docs, 'vercel --prod'],
    [shell('cd docs && git push'), f.repo, undefined],
  ];
  for (const [call, cwd, target] of cases) {
    await f.before(...call);
    assert.deepEqual([ran(f).at(-1), f.requests().at(-1).target], [cwd, target], call[1].command);
  }
  f.reply({ decision: 'refuse', next: 'Run it from the root of the main checkout.' });
  for (const call of [shell('cd docs && make up'), shell('make -C docs up')]) {
    await assert.rejects(f.before(...call), /root of the main checkout/);
  }
  const before = f.requests().length;
  for (const command of ['make build', 'make -n up', 'make upgrade']) await f.before(...shell(command));
  assert.equal(f.requests().length, before);
});

test('without an active preview the configured command is an ordinary command', posix, async (t) => {
  const f = await start(t, { bound: true });
  for (const [preview, extra] of [[{ ...PREVIEW, enabled: false }], [PREVIEW, '| MERGE_MODE | push-mr |\n']]) {
    settings(f, preview, extra);
    await f.before(...shell('make up'));
    await f.before('subagent', { agent: 'deployer', description: 'd', prompt: 'p' });
  }
  assert.equal(f.invocations().length, 0);
});

test('launching the configured deploy agent is a deploy; no other agent is', posix, async (t) => {
  const launch = (agent) => ['subagent', { agent, description: 'Deploy preview', prompt: 'Deploy.' }];
  const f = await start(t, { bound: true });
  await f.before(...launch('deployer')); // nothing configured
  settings(f, PREVIEW);
  await f.before(...launch('reviewer'));
  assert.equal(f.invocations().length, 0);
  await f.before(...launch('deployer'));
  assert.deepEqual(f.requests(), [{ schemaVersion: 1, sessionID: 'ses_1', job: '001-demo', incarnation: 'i1', last: 1, paths: [],
    action: 'deploy', target: 'agent:deployer', revision: 'a'.repeat(40) }]);
  assert.deepEqual(ran(f), [f.repo]);
  f.reply({ decision: 'refuse', next: 'Get a current approver verdict first.' });
  await assert.rejects(f.before(...launch('deployer')), /approver verdict/);
  const unbound = await start(t);
  settings(unbound, PREVIEW);
  await unbound.before(...launch('deployer'));
  assert.equal(unbound.invocations().length, 0);
});

test('a compound deployCommand run as written is that deploy', posix, async (t) => {
  const f = await start(t, { bound: true });
  const command = './build.sh && ./up.sh';
  settings(f, { ...PREVIEW, deployCommand: command });
  await f.before(...shell(`  ${command}\n`));
  assert.deepEqual(f.requests().map((r) => [r.action, r.target]), [['deploy', command]]);
  f.reply({ decision: 'refuse', next: 'Get a current approver verdict first.' });
  await assert.rejects(f.before(...shell(command)), /approver verdict/);
  const before = f.requests().length;
  await f.before(...shell(`${command} && echo done`)); // not the configured text
  assert.equal(f.requests().length, before);
});

test('only the launched deploy agent\'s own session deploys under its name, until it ends', posix, async (t) => {
  const f = await start(t, { bound: true });
  settings(f, { ...PREVIEW, deployCommand: undefined });
  for (const id of ['ses_child', 'ses_other']) f.session(id, { parentID: 'ses_1' });
  f.session('ses_grand', { parentID: 'ses_child' });
  const launch = async (call, extra = {}, child = 'ses_child') => {
    const input = { agent: 'deployer', description: 'd', prompt: 'p', ...extra };
    await f.hooks['tool execute.before']({ tool: 'subagent', input, sessionID: 'ses_1', id: call });
    await f.hooks['tool execute.after']({ tool: 'subagent', input, sessionID: 'ses_1', id: call, status: 'completed',
      result: { output: { sessionID: child, status: 'running', output: '' }, content: [] } });
  };
  const target = async (sessionID) => {
    await f.hooks['tool execute.before']({ tool: 'shell', input: { command: 'vercel --prod' }, sessionID, id: 'c' });
    return f.requests().at(-1).target;
  };
  assert.equal(await target('ses_child'), 'vercel --prod', 'before any launch');
  await launch('call_1');
  assert.equal(await target('ses_child'), 'agent:deployer');
  for (const id of ['ses_1', 'ses_other', 'ses_grand']) assert.equal(await target(id), 'vercel --prod', id);
  f.reply({ decision: 'refuse', next: 'Not this preview.' });
  await assert.rejects(target('ses_child'), /Not this preview/, 'the engine still decides each time');
  f.reply({ decision: 'allow' });
  await f.emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_child' } });
  assert.equal(await target('ses_child'), 'vercel --prod', 'ended');

  await launch('call_2');
  await launch('call_3', { agent: 'reviewer', sessionID: 'ses_child' });
  assert.equal(await target('ses_child'), 'vercel --prod', 'continued as another agent');

  f.reply({ decision: 'refuse', next: 'No.' });
  await assert.rejects(launch('call_4'), /No/);
  await f.hooks['tool execute.after']({ tool: 'subagent', input: {}, sessionID: 'ses_1', id: 'call_4', status: 'completed',
    result: { output: { sessionID: 'ses_other' }, content: [] } });
  f.reply({ decision: 'allow' });
  assert.equal(await target('ses_other'), 'vercel --prod', 'a refused launch grants nothing');
});

test('launching the deploy agent from a worktree is asked there, where the engine refuses it', posix, async (t) => {
  const f = await start(t, { bound: true });
  const { wt } = checkouts(f); // puts ses_1 in a worktree
  settings(f, PREVIEW);
  f.reply({ decision: 'refuse', next: 'Only from the main checkout.' });
  await assert.rejects(f.before('subagent', { agent: 'deployer', description: 'd', prompt: 'p' }), /from the main checkout/);
  assert.deepEqual(ran(f), [wt]);
});

// The exchanges the engine's own tests read, driven through the plugin.
test('the shared gate wire cases', posix, async (t) => {
  const calls = { write: (r) => write(r.paths[0]), push: () => shell('git push'),
    merge: (r) => shell(`gh pr merge --squash${r.revision ? ` --match-head-commit ${r.revision}` : ''}`) };
  for (const c of require('./fixtures/v7/gate-wire.json').cases) {
    const f = await start(t, { bound: true });
    f.reply(c.response, c.exit);
    const run = f.before(...calls[c.request.action](c.request));
    if (c.response.next) await assert.rejects(run, (error) => error.message === `nitm: ${c.response.next}`, c.name);
    else await run;
    assert.deepEqual(f.requests(), [{ ...c.request, last: 1 }], c.name);
  }
});

test('the last receipt is only a hint: without it the engine still decides', posix, async (t) => {
  const f = await start(t, { bound: true });
  f.reply({ decision: 'refuse', next: 'Confirm the Plan.' });
  f.ctx.storage.get = async () => { throw new Error('down'); };
  await assert.rejects(f.before(...write('a.go')), /Confirm the Plan/);
  assert.equal(f.requests().at(-1).job, undefined);
});

test('failures outside a recognized gate are silent', posix, async (t) => {
  const f = await start(t, { bound: true, broken: true });
  await f.before(...write('a.go'));
  await f.before(...shell('git push'));
  await f.after('write', { path: 'a.go' });
  await f.hooks['shell create.before']({ env: {} });
  await f.emit({ id: 'evt', type: 'session.compaction.ended', data: { sessionID: 'ses_1' } });
  await f.hooks['tool execute.before']({ tool: 'write', sessionID: 'ses_1', input: null });
  await f.hooks['tool execute.after'](null);
});

test('dispose unregisters hooks, ends the subscription and removes the engine copy', posix, async (t) => {
  let cleaned = 0;
  const f = await start(t, { bound: true, cleanup: () => { cleaned++; } });
  await f.before(...write('a.go'));
  await f.dispose();
  assert.equal(cleaned, 1);
  assert.equal(f.disposed(), 3);
  assert.equal(f.signal().aborted, true);
});

// A linked worktree of the fixture repository, and a second unrelated one.
function checkouts(f) {
  const wt = path.join(f.base, 'wt'), other = path.join(f.base, 'other');
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  put(path.join(f.repo, '.git/worktrees/wt/HEAD'), 'ref: refs/heads/factory/001\n');
  put(path.join(f.repo, '.git/worktrees/wt/commondir'), '../..\n');
  put(path.join(wt, '.git'), `gitdir: ${f.repo}/.git/worktrees/wt\n`);
  put(path.join(other, '.git/HEAD'), 'ref: refs/heads/main\n');
  f.session('ses_1', { location: { directory: wt } });
  return { wt, other };
}

test('a bound session is gated in every checkout of its repository', posix, async (t) => {
  const f = await start(t, { bound: true });
  const { wt } = checkouts(f);
  f.reply({ decision: 'refuse', next: 'Confirm the Spec.' });
  await assert.rejects(f.before(...write(path.join(f.repo, 'src/main.go'))), /Confirm the Spec/);
  assert.deepEqual(f.requests()[0].paths, ['src/main.go'], 'relative to the checkout that holds the file');
  assert.deepEqual(f.invocations(), [`${f.repo} factory gate`]);
  await assert.rejects(f.before(...shell(`git -C ${f.repo} merge factory/001`)), /Confirm the Spec/);
  await assert.rejects(f.before(...shell(`cd ${f.repo} && git push`)), /Confirm the Spec/);

  f.reply({ decision: 'allow' });
  const before = f.requests().length;
  await f.before('patch', { patchText: `*** Begin Patch\n*** Add File: a.go\n+x\n*** Add File: ${f.repo}/b.go\n+x\n*** End Patch` });
  assert.deepEqual(f.requests().slice(before).map((r) => r.paths), [['a.go'], ['b.go']]);
  assert.deepEqual(f.invocations().slice(-2), [`${wt} factory gate`, `${f.repo} factory gate`]);
});

test('an unreadable linked-worktree common directory cannot make its gate disappear', posix, async (t) => {
  const f = await start(t, { bound: true });
  const { wt } = checkouts(f);
  const common = path.join(f.repo, '.git/worktrees/wt/commondir');
  fs.unlinkSync(common);
  fs.mkdirSync(common); // a read fails even on a runner with elevated permissions
  await assert.rejects(f.before(...write(path.join(wt, 'a.go'))), /checkout.*could not be read.*try it again/i);
  assert.equal(f.requests().length, 0);
  fs.rmdirSync(common);
  fs.writeFileSync(common, '../..\n');
  await f.before(...write(path.join(wt, 'a.go')));
  assert.equal(f.requests().length, 1);
});

test('a relative tool target never falls back to the wrong checkout after a failed session lookup', posix, async (t) => {
  const f = await start(t, { bound: true });
  const { wt } = checkouts(f);
  const get = f.ctx.session.get;
  f.ctx.session.get = async () => { throw new Error('session lookup unavailable'); };
  await assert.rejects(f.before(...write('a.go')), /session directory.*could not be read.*try it again/i);
  assert.equal(f.requests().length, 0);
  f.ctx.session.get = get;
  await f.before(...write('a.go'));
  assert.deepEqual(ran(f), [wt]);
});

test('an unreadable preview configuration does not let a custom deploy run unrecognized', posix, async (t) => {
  const f = await start(t, { bound: true });
  const readme = path.join(f.repo, 'factory/README.md');
  fs.mkdirSync(readme, { recursive: true });
  await assert.rejects(f.before(...shell('make up')), /preview settings.*could not be read.*try it again/i);
  fs.rmdirSync(readme);
  settings(f, PREVIEW);
  await f.before(...shell('make up'));
  assert.equal(f.requests().at(-1).action, 'deploy');
});

test('unrelated repositories and plain directories are never gated', posix, async (t) => {
  const f = await start(t, { bound: true });
  const { other } = checkouts(f);
  f.reply({ decision: 'refuse' });
  await f.before(...write(path.join(other, 'a.go')));
  await f.before(...write(path.join(f.base, 'notes.txt')));
  for (const command of [`git -C ${other} push`, `cd ${other} && gh pr create`, `cd ${other} && vercel --prod`]) await f.before(...shell(command));
  await f.before(...shell('git push', other));
  await f.before(...shell(`git --git-dir=${other}/.git push`));
  await f.before(...shell(`cd ${f.base} && git push`));
  assert.equal(f.invocations().length, 0);
  // The repository of the target counts: moving the session elsewhere changes nothing.
  f.storage.set('binding/ses_moved', { job: '001-demo', incarnation: 'i1', last: 1 });
  f.bind('ses_moved');
  f.session('ses_moved', { location: { directory: other } });
  await f.before(...write('a.go'), 'ses_moved');
  assert.equal(f.invocations().length, 0);
  await assert.rejects(f.before(...write(path.join(f.repo, 'a.go')), 'ses_moved'), /not allowed yet/);
});

const HARMLESS = [
  'git push --dry-run', 'git push -n origin main', 'git push -un', 'git push --help', 'git -C . push -h', 'git merge -h', 'git merge --help',
  'gh pr create --help', 'gh pr create --dry-run', 'gh pr merge -h', 'glab mr create --help', 'nitm factory publish --help',
  'npm publish --dry-run', 'pnpm publish --dry-run=true', 'npm run deploy --help', 'make -n deploy', 'make deploy --dry-run',
  'kubectl rollout history deploy/x', 'kubectl rollout status deploy/x', 'kubectl apply --dry-run=client -f x.yml', 'kubectl apply --dry-run -f x.yml',
  'kubectl apply view-last-applied deploy/x', 'kubectl -n prod get pods', 'kubectl diff -f x.yml',
  'helm upgrade api ./chart --dry-run', 'helm install -h', 'terraform apply -help', 'terraform plan', 'wrangler deploy --dry-run',
  'firebase deploy --dry-run', 'vercel --help', 'vercel --version', 'vercel ls', 'vercel --token abc logs', 'netlify deploy --help',
  'sls deploy list', 'gcloud deploy releases list', 'fly help deploy', './deploy.sh --help', 'docker stack deploy --help',
  "echo '$(git push)'", 'echo "\\$(git push)"', 'git commit -m "$(cat <<\'E\'\n1) then git push\nE\n)"', 'echo "$((1+2))"',
  'bash -n deploy.sh', 'bash deploy.sh --help', 'bash build.sh deploy', 'make -C x build', 'gh -R o/r pr view 3',
  'gh api repos/o/r/pulls', 'gh api -X GET repos/o/r/pulls -f state=open', 'gh api -X POST repos/o/r/pulls/3/comments -f body=x',
  'npx --yes wrangler@3 deploy --dry-run', 'sudo -u git ls',
];
const EFFECTIVE = [
  'git push', 'git push -u origin main', 'git push --force-with-lease', 'git push --dry-run --no-dry-run', 'git push -o ci.skip',
  'git merge factory/001', 'gh pr create --fill', 'gh pr create --web', 'gh pr create --title "--help"', 'gh pr create -t x -b "--dry-run"',
  'npm publish', 'npm run deploy', 'npm run deploy -- --help', 'make deploy', 'kubectl apply -f x.yml', 'kubectl -n prod apply -f x.yml',
  'kubectl apply --dry-run=none -f x.yml', 'kubectl rollout restart deploy/x', 'kubectl rollout undo deploy/x', 'helm upgrade api ./chart',
  'helm upgrade api ./chart --version 1.2', 'terraform -chdir=infra apply', 'wrangler deploy', 'firebase deploy', 'vercel', 'vercel --prod',
  'vercel --token abc deploy', 'netlify deploy --prod', 'gcloud app deploy --version v2', './deploy.sh -h prod-host', 'docker stack deploy -c f.yml app',
  'echo "$(git push)"', 'echo "`git push`"', 'echo $(git push)', 'x="$(cd a && git push)"', 'sudo -u me git push', 'nice git push',
  'nice -n 5 git push', 'xargs git push', 'xargs -n 1 git push', 'gh -R o/r pr create', 'gh pr -R o/r create', 'gh --repo=o/r pr merge 3',
  'glab -R o/r mr create', 'glab mr -R o/r merge 4', 'bkt --repo r pr create', 'gh api -X POST repos/o/r/pulls', 'gh api repos/o/r/pulls -f title=x',
  'gh api --method=PUT repos/o/r/pulls/3/merge', 'glab api -XPOST projects/1/merge_requests', 'make -C x deploy',
  'npx --yes wrangler@3 deploy', 'bash deploy.sh', 'bash -o pipefail scripts/deploy.sh', 'sh ./deploy.sh prod',
];

test('help, dry-run and read-only forms are not actions; real ones are', async () => {
  const { shellActions, shellCommands } = await load('opencode-adapter.mjs');
  const actions = (command) => shellActions(shellCommands(command, '/')).length;
  for (const command of HARMLESS) assert.equal(actions(command), 0, `allow: ${command}`);
  for (const command of EFFECTIVE) assert.equal(actions(command), 1, `gate: ${command}`);
});

test('harmless forms run for a bound session while real ones are refused', posix, async (t) => {
  const f = await start(t, { bound: true });
  f.reply({ decision: 'refuse', next: 'Not yet.' });
  for (const command of HARMLESS) await f.before(...shell(command));
  assert.equal(f.invocations().length, 0);
  for (const command of ['git push', 'gh pr create', 'npm publish', 'kubectl rollout restart deploy/x']) {
    await assert.rejects(f.before(...shell(command)), /Not yet/, command);
  }
});

test('an unbound read never waits on a lookup', async (t) => {
  const { createPlugin } = await load('server.js');
  const hooks = {};
  let lookups = 0;
  const hang = () => new Promise(() => {});
  const hook = (domain) => async (name, fn) => (hooks[`${domain} ${name}`] = fn, {});
  const dispose = await createPlugin().setup({
    location: { directory: root },
    options: {},
    tool: { hook: hook('tool') },
    shell: { hook: hook('shell') },
    session: { get: () => (lookups++, hang()) },
    storage: { get: hang, set: hang, remove: hang, scan: hang },
    model: { list: hang },
    event: { subscribe: () => (async function* () { await hang(); })() },
  });
  t.after(dispose);
  const began = Date.now();
  for (const [tool, input] of [['read', { path: 'a' }], ['skill', { id: 'x' }], ['shell', { command: 'ls && git status' }]]) {
    const event = { tool, input, sessionID: 'ses_1', id: tool, status: 'completed', result: { content: [] } };
    await hooks['tool execute.before'](event);
    await hooks['tool execute.after'](event);
  }
  assert.ok(Date.now() - began < 200, `waited ${Date.now() - began} ms`);
  assert.equal(lookups, 1, 'one shared lookup in flight');
});

test('remembered misses are bounded and concurrent lookups are shared', async () => {
  const { createSessions } = await load('opencode-adapter.mjs');
  const reads = [];
  const sessions = createSessions({ session: { get: async () => undefined }, storage: { get: async (key) => { reads.push(key); } } });
  await Promise.all([sessions.resolve('ses_0'), sessions.resolve('ses_0')]);
  assert.equal(reads.length, 1);
  for (let i = 1; i <= 600; i++) await sessions.resolve(`ses_${i}`);
  await sessions.resolve('ses_600');
  assert.equal(reads.length, 601, 'a recent miss is remembered');
  await sessions.resolve('ses_0');
  assert.equal(reads.length, 602, 'an old miss is evicted');
});

test('the package exposes both entries, is offline and nothing activates it', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.exports, { './server': './server.js', './tui': './tui.js' });
  const server = await load('server.js');
  assert.equal(server.default.id, 'nitm.runtime-v7');
  assert.equal((await load('tui.js')).default.id, 'nitm.runtime-v7');
  const { checkRuntimeAssets, runtimeFiles } = require('../scripts/v7-dist.js');
  checkRuntimeAssets(dir);
  assert.ok(runtimeFiles.includes('analytics.mjs'));
  for (const file of runtimeFiles.filter(name => /\.m?js$/.test(name))) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.doesNotMatch(source, /transport\.mjs|index\.mjs|fetch\(|node:https?|node:net|WebSocket|eval\(|new Function|shell:\s*true/, file);
  }
  const config = path.join(root, '.opencode/opencode.jsonc');
  if (fs.existsSync(config)) assert.ok(!fs.readFileSync(config, 'utf8').includes('runtime-v7'));
});

// The hint decides nothing: whatever became of it, the engine is asked, with the
// newest receipt known.
test('a session that could be bound is asked about, whatever happened to its hint', posix, async (t) => {
  const f = await start(t, { bound: true });
  f.reply({ decision: 'refuse', next: 'The engine decides.' });
  const asked = async (message) => {
    await assert.rejects(f.before(...shell('git push')), /The engine decides/, message);
    const { job, last } = f.requests().at(-1);
    return [job, last];
  };
  const other = (job, last) => f.storage.set('binding/ses_1', { job, incarnation: 'i2', last });
  assert.deepEqual(await asked(), ['001-demo', 1]);
  other('002-next', 5);
  assert.deepEqual(await asked('another window switched'), ['002-next', 5]);
  other('001-demo', 3);
  assert.deepEqual(await asked('an older one was saved late'), ['002-next', 5]);
  f.storage.delete('binding/ses_1');
  assert.deepEqual(await asked('the entry vanished'), ['002-next', 5]);
  f.storage.set('binding/ses_1', { job: 5 });
  assert.deepEqual(await asked('damaged'), ['002-next', 5]);
  f.ctx.storage.get = async () => { throw new Error('down'); };
  assert.deepEqual(await asked('storage is down'), ['002-next', 5]);
  await f.before(...shell('ls'));
});

test('the engine\'s own record is enough to ask, and one that vanishes is still asked about', posix, async (t) => {
  const f = await start(t);
  const sum = (text) => require('node:crypto').createHash('sha256').update(text).digest('hex');
  const record = path.join(f.config, 'nitm/factory', `${sum(path.join(f.repo, '.git'))}.delivery`, 'bound', sum('ses_1').slice(0, 32));
  withJobs(f);
  await f.before(...write('a.go'));
  assert.equal(f.requests().length, 0, 'never bound: the engine is not run');
  fs.mkdirSync(record, { recursive: true, mode: 0o700 });
  await f.before(...write('a.go'));
  assert.deepEqual(f.requests(), [{ schemaVersion: 1, sessionID: 'ses_1', action: 'write', paths: ['a.go'] }]);
  fs.rmSync(record, { recursive: true });
  await f.before(...write('a.go'));
  assert.equal(f.requests().length, 2);
});

test('a transition waits for its session\'s number: without one its switch could not be told from an old one', posix, async (t) => {
  const f = await start(t);
  await f.before(...shell('cd . && nitm factory transition'));
  assert.deepEqual(f.invocations(), [`${f.repo} factory delivery`]);
  await f.before(...shell('nitm factory transition --help'));
  assert.equal(f.invocations().length, 1);
  for (const bad of ['', '{"schemaVersion":1,"outcome":"failure"}', '{"schemaVersion":1,"outcome":"ok","number":-1}']) {
    fs.writeFileSync(path.join(f.base, 'number'), bad);
    await assert.rejects(f.before(...shell('nitm factory transition')), /could not be checked/, bad);
  }
});

test('a receipt that could not be saved is retried before the next gate', posix, async (t) => {
  const f = await start(t);
  withJobs(f);
  const save = f.ctx.storage.set;
  f.ctx.storage.set = async () => { throw new Error('disk full'); };
  await f.after(...shell('nitm factory transition'), {
    output: { exitCode: 0, output: JSON.stringify({ schemaVersion: 1, outcome: 'ok', job: { id: '001-demo', incarnation: 'i1', revision: 'r' } }) }, content: [],
  });
  f.reply({ decision: 'refuse', next: 'Not yet.' });
  await assert.rejects(f.before(...shell('git push')), /storage.*try it again/i);
  assert.equal(f.requests().length, 0);
  f.ctx.storage.set = save;
  await assert.rejects(f.before(...shell('git push')), /Not yet/);
  assert.equal(f.requests().at(-1).last, 3);
});

test('a switch the engine did not answer stops gated steps until it does', posix, async (t) => {
  const f = await start(t);
  withJobs(f);
  const answer = (value) => fs.writeFileSync(path.join(f.base, 'bind'), JSON.stringify({ schemaVersion: 1, ...value }));
  answer({ outcome: 'failure', code: 'unavailable' });
  const result = { output: { exitCode: 0, output: JSON.stringify({ schemaVersion: 1, outcome: 'ok', stage: 'build', job: { id: '001-demo', incarnation: 'i1', revision: 'r' } }) }, content: [] };
  await f.after(...shell('nitm factory transition'), result);
  assert.doesNotMatch(JSON.stringify(result.content), /at build/);
  await assert.rejects(f.before(...write('a.go')), /could not be checked/);
  await assert.rejects(f.before(...shell('nitm factory transition')), /could not be checked/);
  assert.equal(f.requests().length, 0);
  answer({ outcome: 'ok', status: 'bound' });
  await f.before(...write('a.go'));
  await f.before(...write('a.go'));
  assert.equal(fs.readFileSync(path.join(f.base, 'binds'), 'utf8').trim().split('\n').length, 4, 'told until answered, then no more');
  assert.equal(f.requests().length, 2);
});

test('failed switch scans and reads refuse before consulting the gate, then recover across pages', posix, async (t) => {
  const f = await start(t, { bound: true });
  const a = 'bind/ses_1/2-a', b = 'bind/ses_1/3-b';
  for (const [key, last] of [[a, 2], [b, 3]]) f.storage.set(key, { cwd: f.repo, job: '002-next', incarnation: 'i2', last });
  const get = f.ctx.storage.get;
  let fault = 'scan';
  f.ctx.storage.scan = async ({ prefix, after }) => {
    if (prefix !== 'bind/ses_1/') return { entries: [] };
    if (fault === 'scan' && after === a) throw new Error('unreadable page');
    const key = after ? b : a;
    return { entries: f.storage.has(key) ? [{ key }] : [], next: after ? undefined : a };
  };
  f.ctx.storage.get = async (key) => {
    if (fault === 'get' && key === b || fault === 'hint' && key === 'binding/ses_1') throw new Error('unreadable switch storage');
    return get(key);
  };
  for (const kind of ['scan', 'get', 'hint']) {
    fault = kind;
    await assert.rejects(f.before(...write('a.go')), /storage.*could not be read.*try it again/i);
    assert.deepEqual(f.requests(), []);
    assert.deepEqual(f.invocations(), []);
  }
  fault = undefined;
  await f.before(...write('a.go'));
  assert.equal(f.invocations().filter((line) => line.endsWith('delivery')).length, 2);
  assert.equal(f.requests().length, 1);
});
