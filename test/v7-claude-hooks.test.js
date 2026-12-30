'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
// The Claude Code hooks of the setup plugin, driven with recorded hook input.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { setup, PLUGIN, VERSION, sha, target } = require('./helpers/claude-hook.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const posix = { skip: process.platform === 'win32' && 'the stand-in engine is a POSIX shell script' };
const TRANSITION = { command: 'nitm factory transition' };
const ok = (extra = {}) => ({ stdout: JSON.stringify({ schemaVersion: 1, outcome: 'ok', job: { id: '001-demo', incarnation: 'i1', revision: 'r' }, stage: 'build', nextAction: { name: 'build' }, ...extra }), stderr: '', interrupted: false, isImage: false });
const write = (f, name = 'src/a.go') => ({ file_path: path.join(f.repo, name), content: 'x' });

// ---- registration ---------------------------------------------------------

test('Claude Code loads the hooks from its own file, without a shell', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, '.claude-plugin/plugin.json'), 'utf8'));
  assert.equal(manifest.hooks, './hooks/claude.json');
  // Codex loads hooks/hooks.json from the same folder by default.
  assert.ok(!fs.existsSync(path.join(PLUGIN, 'hooks/hooks.json')));
  const { hooks } = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks/claude.json'), 'utf8'));
  const all = Object.entries(hooks).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks.map((hook) => ({ event, matcher: group.matcher, ...hook }))));
  for (const hook of all) {
    assert.equal(hook.type, 'command');
    assert.equal(hook.command, 'node');
    assert.deepEqual(hook.args.slice(0, 1), ['${CLAUDE_PLUGIN_ROOT}/hooks/claude.cjs']);
    assert.equal(hook.onFailure, 'continue');
    assert.ok(Number.isInteger(hook.timeout), hook.event);
    assert.equal(hook.if, undefined, 'a filter would miss a project\'s own deploy command');
  }
  const waiting = all.filter(({ args }) => args[1] === 'watch');
  assert.deepEqual(waiting.map(({ event }) => event).sort(), ['SessionStart', 'Stop']);
  for (const hook of all) assert.equal(hook.asyncRewake, hook.args[1] === 'watch' || undefined);
  assert.ok(waiting.every(({ timeout }) => timeout > 600), 'Claude Code stops a waiter at 600 s by default');
  const pre = all.find(({ event }) => event === 'PreToolUse').matcher.split('|');
  for (const tool of ['Bash', 'PowerShell', 'Monitor', 'Edit', 'Write', 'NotebookEdit', 'Agent']) assert.ok(pre.includes(tool), tool);
  assert.ok(!('PreSkillShellCommand' in hooks), 'older versions have not been tested with it');
});

test('the entry script runs from a copy of the plugin folder alone, also under a path with spaces', (t) => {
  const f = setup(t, { engine: false });
  const copy = path.join(f.base, 'plugin cache', 'nitm-setup');
  fs.cpSync(PLUGIN, copy, { recursive: true });
  const run = (input) => spawnSync(process.execPath, [path.join(copy, 'hooks/claude.cjs'), 'event'], { env: f.env, input: JSON.stringify(input), encoding: 'utf8' });
  const event = f.event('PreToolUse', 'Bash', { command: 'nitm factory unbind 001-demo' });
  assert.match(run(event).stdout, /for the user only/);
  fs.writeFileSync(path.join(f.repo, '.nitm/toolkit.json'), '{"hooks":false}');
  const off = run(event);
  assert.deepEqual([off.status, off.stdout, off.stderr], [0, '', '']);
});

// ---- the gate --------------------------------------------------------------

test('a job\'s refusal stops writes and gated commands; an allowed step runs', posix, (t) => {
  const f = setup(t);
  f.bind();
  assert.equal(f.before('Write', write(f), { tool_use_id: 'toolu_9' }).denied, undefined);
  const { cwd, args, ...asked } = f.calls()[0];
  assert.deepEqual([cwd, args], [f.repo, 'factory gate']);
  assert.deepEqual(asked, { schemaVersion: 1, sessionID: 'main', action: 'write', paths: ['src/a.go'], call: 'toolu_9' });
  f.reply('gate', { decision: 'refuse', next: 'Confirm the Spec.' });
  assert.equal(f.before('Write', write(f)).denied, 'nitm: Confirm the Spec.');
  assert.equal(f.before('Edit', { file_path: path.join(f.repo, 'b.go'), old_string: 'a', new_string: 'b' }).denied, 'nitm: Confirm the Spec.');
  assert.equal(f.before('NotebookEdit', { notebook_path: path.join(f.repo, 'n.ipynb'), new_source: '' }).denied, 'nitm: Confirm the Spec.');
  for (const command of ['git push', 'gh pr create', 'npm publish', 'cd src && git push', 'nitm factory publish 001-demo']) assert.ok(f.before('Bash', { command }).denied, command);
  assert.ok(f.before('Monitor', { command: 'git push', description: 'x' }).denied);
  const count = f.calls().length;
  for (const command of ['ls', 'npm test', 'git push --dry-run', 'echo git push']) assert.equal(f.before('Bash', { command }).stdout, '', command);
  assert.equal(f.before('Agent', { subagent_type: 'Explore', prompt: 'x' }).stdout, '');
  assert.equal(f.calls().length, count, 'ordinary commands do not start the engine');
});

test('PowerShell spelling of the same commands is recognised', posix, (t) => {
  const f = setup(t);
  f.bind();
  f.reply('gate', { decision: 'refuse', next: 'No.' });
  for (const command of ['git push', '& "C:\\Program Files\\Git\\bin\\git.exe" push', 'git `\r\n push', '.\\deploy.cmd']) assert.equal(f.before('PowerShell', { command }).denied, 'nitm: No.', command);
  assert.equal(f.before('PowerShell', { command: 'Get-ChildItem C:\\temp' }).denied, undefined);
});

test('without a job nothing is refused and no engine runs, whatever is broken', (t) => {
  for (const engine of [false, true]) {
    const f = setup(t, { engine });
    f.put(path.join(f.repo, 'factory/jobs/001-demo/job.json'), '{}');
    f.bind('teammate');
    for (const [tool, input] of [['Write', write(f)], ['Bash', { command: 'git push' }], ['Bash', { command: 'gh pr create' }], ['Agent', { subagent_type: 'x' }], ['Write', {}], ['Bash', { command: 5 }]]) {
      const r = f.before(tool, input);
      assert.deepEqual([r.status, r.denied], [0, undefined], `${tool} ${JSON.stringify(input)}`);
    }
    assert.equal(f.calls().length, 0);
  }
});

test('with a job, a missing, damaged, slow or unclear engine refuses gated steps only', posix, (t) => {
  const broken = {
    missing: (f) => fs.rmSync(path.join(f.home, '.nitm'), { recursive: true }),
    changed: (f) => fs.appendFileSync(f.file, '\n# changed'),
    'writable by others': (f) => fs.chmodSync(f.file, 0o722),
    'another version': (f) => fs.writeFileSync(path.join(f.repo, '.toolkit-version'), '9.9.9\n'),
    'a version that is a path': (f) => fs.writeFileSync(path.join(f.repo, '.toolkit-version'), '../../../repo/evil\n'),
    'not JSON': (f) => f.reply('gate', 'oops'),
    'another protocol': (f) => f.reply('gate', { decision: 'allow', surprise: 1 }),
    failing: (f) => f.reply('gate', { decision: 'allow' }, 1),
    slow: (f) => { fs.rmSync(path.join(f.home, '.nitm'), { recursive: true }); f.install(f.script('sleep 20')); },
  };
  for (const [name, breakIt] of Object.entries(broken)) {
    const f = setup(t);
    f.bind();
    breakIt(f);
    const began = Date.now();
    assert.match(f.before('Write', write(f)).denied ?? '', /could not be checked/, name);
    assert.ok(Date.now() - began < 8000, `${name}: ${Date.now() - began} ms`);
    assert.equal(f.before('Bash', { command: 'npm test' }).denied, undefined, name);
    assert.equal(f.before('Write', { file_path: path.join(f.base, 'elsewhere.txt'), content: '' }).denied, undefined, name);
  }
});

test('a call that cannot be read is refused only with a job', posix, (t) => {
  const f = setup(t);
  f.bind();
  assert.match(f.before('Write', { content: 'x' }).denied, /could not be read/);
  assert.match(f.before('Bash', { command: 5 }).denied, /could not be read/);
  assert.equal(f.raw('{not json').status, 0);
  assert.equal(f.raw('[]').stdout, '');
  for (const odd of [{ tool_use_id: 5 }, { cwd: {} }, { agent_id: ['a'] }, { tool_input: 'x' }, { tool_name: 7 }, { tool_name: undefined }]) {
    assert.match(f.raw({ ...f.event('PreToolUse', 'Write', write(f)), ...odd }).denied ?? '', /could not be read/, JSON.stringify(odd));
    assert.equal(f.raw({ ...f.event('PreToolUse', 'Write', write(f)), ...odd, session_id: 'other' }).stdout, '', JSON.stringify(odd));
    assert.deepEqual([f.raw({ ...f.event('PostToolUse', 'Write', write(f)), ...odd }).status], [0]);
  }
});

test('a large file is written without a job; above the limit it is refused only with one', posix, (t) => {
  const f = setup(t);
  const big = (mb) => ({ file_path: path.join(f.repo, 'src/a.go'), content: 'x'.repeat(mb << 20) });
  assert.equal(f.before('Write', big(33)).stdout, '');
  f.bind();
  assert.equal(f.before('Write', big(8)).denied, undefined);
  assert.equal(f.calls().at(-1).action, 'write');
  assert.match(f.before('Write', big(33)).denied, /too large.*smaller/);
  // However the pipe cuts it, also into a first piece without the chat's name.
  const { status, stdout } = spawnSync('sh', ['-c', `{ printf '{'; sleep 0.2; printf '"session_id":"ma'; sleep 0.2; cat; } | "$0" "$1" event`, process.execPath, path.join(PLUGIN, 'hooks/claude.cjs')], {
    env: f.env, encoding: 'utf8', maxBuffer: 1 << 20,
    input: JSON.stringify({ session_id: 'main', cwd: f.repo, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: big(33) }).slice('{"session_id":"ma'.length) });
  assert.equal(status, 0);
  assert.match(stdout, /too large/);
  // Text in the file cannot pose as the event.
  assert.match(f.before('Write', { ...big(33), content: `"session_id":"other"${'x'.repeat(33 << 20)}` }).denied, /too large/);
});

test('the private folder is used only while it is private', posix, async (t) => {
  const f = setup(t);
  const own = path.join(f.config, 'nitm/claude'), id = { tool_use_id: 'q' };
  f.bind();
  f.reply('own', { outcome: 'failure', code: 'unavailable' }, 1);
  f.before('Bash', TRANSITION, id);
  f.after('Bash', TRANSITION, ok({ decision: { decisionID: 'd1', status: 'pending' } }), id);
  const dir = path.join(own, fs.readdirSync(own)[0]), saved = path.join(dir, fs.readdirSync(dir).find((name) => name.startsWith('own-')));
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const count = () => f.calls().filter((c) => c.op === 'own').length;
  const asked = (change, undo) => { const before = count(); change(); f.start('resume'); undo(); return count() - before; };
  assert.equal(asked(() => {}, () => {}), 1);
  assert.equal(asked(() => fs.chmodSync(own, 0o755), () => fs.chmodSync(own, 0o700)), 0, 'open to others');
  assert.equal(asked(() => { fs.renameSync(own, `${own}x`); fs.symlinkSync(`${own}x`, own); }, () => { fs.rmSync(own); fs.renameSync(`${own}x`, own); }), 0, 'a link');
  const text = fs.readFileSync(saved);
  const elsewhere = path.join(f.base, 'elsewhere');
  fs.writeFileSync(elsewhere, text);
  assert.equal(asked(() => { fs.rmSync(saved); fs.symlinkSync(elsewhere, saved); }, () => { fs.rmSync(saved, { force: true }); fs.writeFileSync(saved, text); }), 0, 'a linked file');
  assert.equal(asked(() => fs.writeFileSync(saved, `${' '.repeat(1 << 20)}${text}`), () => fs.writeFileSync(saved, text)), 0, 'too large');
  // Folders of chats nobody opened for a month go at the next start.
  const old = path.join(own, 'f'.repeat(32));
  fs.mkdirSync(old, { mode: 0o700 });
  fs.utimesSync(old, 1, 1);
  f.start('resume');
  assert.ok(!fs.existsSync(old));
});

test('running out of time refuses with a job and allows without one', posix, (t) => {
  const f = setup(t);
  f.bind();
  // A hanging engine whose own child keeps its output open costs the hook two seconds by itself.
  fs.rmSync(path.join(f.home, '.nitm'), { recursive: true });
  f.install(f.script('sleep 20'));
  const timed = (options) => {
    const began = Date.now();
    const r = f.before('Write', write(f), {}, options);
    assert.match(r.denied, /could not be checked/);
    assert.equal(r.status, 0);
    return Date.now() - began;
  };
  const engine = timed({});
  const deadline = timed({ deadlineMs: 900 });
  assert.ok(deadline < engine - 500, `the deadline ends it first: ${deadline} and ${engine} ms`);
  const free = setup(t).before('Write', { file_path: '/x', content: '' }, {}, { deadlineMs: 0 });
  assert.deepEqual([free.denied, free.status], [undefined, 0]);
});

test('hooks end without process.exit, which can hang in Node (nodejs/node#64274)', posix, async (t) => {
  const f = setup(t);
  const stuck = path.join(f.base, 'stuck.cjs');
  fs.writeFileSync(stuck, 'process.exit = () => { for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };\n');
  f.env.NODE_OPTIONS = `--require=${JSON.stringify(stuck)}`;
  const quick = (run) => {
    const began = Date.now();
    const r = run();
    assert.equal(r.status, 0);
    assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
    return r;
  };
  assert.equal(quick(() => f.before('Bash', { command: 'ls' })).stdout, '');
  f.bind();
  assert.equal(quick(() => f.before('Write', write(f))).denied, undefined);
  f.reply('gate', { decision: 'refuse', next: 'No.' });
  assert.equal(quick(() => f.before('Write', write(f))).denied, 'nitm: No.');
  f.reply('look', { outcome: 'ok', status: 'ready', job: '001-demo', incarnation: 'i1', decisionID: 'd1' });
  const waiting = f.watch();
  const limit = setTimeout(() => waiting.child.kill('SIGKILL'), 5000);
  const { status, stderr } = await waiting.done;
  clearTimeout(limit);
  assert.equal(status, 2);
  assert.match(stderr, /--decision d1/);
  fs.writeFileSync(path.join(f.repo, '.nitm/toolkit.json'), '{"hooks":false}');
  assert.equal(quick(() => f.before('Write', write(f))).stdout, '');
});

test('private records and user-only commands are refused without a job', (t) => {
  const f = setup(t, { engine: false });
  assert.match(f.before('Write', { file_path: path.join(f.config, 'nitm/factory/x'), content: '' }).denied, /written only by/);
  assert.match(f.before('Bash', { command: 'nitm factory ui' }).denied, /for the user only/);
});

test('hooks off, unset or outside a repository do nothing', (t) => {
  for (const hooks of [false, null]) {
    const f = setup(t, { hooks, engine: false });
    f.bind();
    for (const r of [f.before('Write', write(f)), f.before('Bash', { command: 'nitm factory unbind x' }), f.start()]) assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  }
  const f = setup(t, { engine: false });
  f.bind();
  // The project the session started in decides, not where `cd` went.
  const plain = path.join(f.base, 'plain');
  fs.mkdirSync(plain);
  assert.match(f.raw(f.event('PreToolUse', 'Write', write(f), { cwd: plain })).denied, /could not be checked/);
  assert.equal(f.raw(f.event('PreToolUse', 'Write', write(f)), { CLAUDE_PROJECT_DIR: plain }).stdout, '');
});

test('a subagent is held to its chat\'s job; its own job comes first', posix, (t) => {
  const f = setup(t);
  f.bind();
  f.reply('gate', { decision: 'refuse', next: 'No.' });
  const agent = { agent_id: 'a1', agent_type: 'fixer' };
  assert.equal(f.before('Write', write(f), agent).denied, 'nitm: No.');
  assert.deepEqual(f.calls().map((c) => c.sessionID), ['main']);
  f.bind('main.a1');
  f.before('Write', write(f), agent);
  assert.equal(f.calls().at(-1).sessionID, 'main.a1');
  // The engine released the subagent's: its chat's is asked next.
  f.reply('gate', { decision: 'unbound' });
  assert.equal(f.before('Write', write(f), agent).denied, undefined);
  assert.deepEqual(f.calls().slice(-2).map((c) => c.sessionID), ['main.a1', 'main']);
});

test('only a subagent of the configured type deploys under its name', posix, (t) => {
  const f = setup(t);
  f.bind();
  f.put(path.join(f.repo, 'factory/README.md'), '## Project settings\n\n| a | b |\n| --- | --- |\n| MERGE_MODE | `local` |\n| PREVIEW_MERGE | `{"enabled":true,"deployAgent":"deployer","deployCommand":"make up"}` |\n');
  f.before('Agent', { subagent_type: 'deployer', prompt: 'x' });
  assert.equal(f.calls().at(-1).target, 'agent:deployer');
  const deploy = (extra) => { f.before('Bash', { command: 'make up' }, extra); return f.calls().at(-1).target; };
  assert.equal(deploy({ agent_id: 'a1', agent_type: 'deployer' }), 'agent:deployer');
  assert.equal(deploy({ agent_id: 'a1', agent_type: 'other' }), 'make up');
  assert.equal(deploy({ agent_type: 'deployer' }), 'make up', '--agent names the chat itself');
});

// ---- binding -----------------------------------------------------------------

test('a transition binds the chat with the number from before it, from the checkout it ran in', posix, (t) => {
  const f = setup(t);
  const id = { tool_use_id: 'toolu_t' };
  assert.equal(f.before('Bash', TRANSITION, id).denied, undefined);
  assert.equal(f.pending().length, 1);
  // Claude keeps the directory a command moved to, so the input's own is no guide.
  const r = f.after('Bash', TRANSITION, ok(), { ...id, cwd: f.base });
  assert.match(r.said, /job 001-demo is at build; next: build/);
  const { cwd, ...bind } = f.calls().find((c) => c.op === 'bind');
  assert.deepEqual([cwd, bind.session, bind.job, bind.incarnation, bind.last], [f.repo, 'main', '001-demo', 'i1', 3]);
  assert.deepEqual(f.pending(), []);
});

test('a transition is refused where its result could never be seen', posix, (t) => {
  const f = setup(t);
  assert.match(f.before('Bash', { ...TRANSITION, run_in_background: true }).denied, /foreground/);
  assert.match(f.before('Monitor', TRANSITION).denied, /foreground/);
  assert.equal(f.before('Bash', { command: 'nitm factory transition --help', run_in_background: true }).denied, undefined);
  assert.deepEqual(f.pending(), []);
  f.reply('number', { outcome: 'failure' }, 1);
  assert.match(f.before('Bash', TRANSITION).denied, /transition was not run/);
  assert.deepEqual(f.pending(), []);
});

test('a marker that cannot be saved refuses only the transition', posix, (t) => {
  const f = setup(t);
  f.put(path.join(f.config, 'nitm/pending'), 'a file');
  assert.match(f.before('Bash', TRANSITION).denied, /transition was not run/);
  assert.equal(f.before('Write', write(f)).denied, undefined);
});

test('a lost result makes the job unclear, whatever the engine says, until the job is started again', posix, (t) => {
  const f = setup(t);
  f.bind();
  f.before('Bash', TRANSITION, { tool_use_id: 'lost' });
  // Moved to the background with Ctrl+B, or timed out.
  f.after('Bash', TRANSITION, { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' }, { tool_use_id: 'lost' });
  assert.equal(f.pending().length, 1);
  for (const extra of [{}, { agent_id: 'a1', agent_type: 'x' }]) assert.match(f.before('Write', write(f), extra).denied, /unclear which job.*other commands still work.*\/nitm:factory start <job>/s);
  assert.ok(!f.calls().some((c) => c.action), 'the engine is not asked about the job before it');
  assert.equal(f.before('Bash', { command: 'npm test' }).denied, undefined);
  assert.match(f.start('resume').said, /unclear which job/);
  f.before('Bash', TRANSITION, { tool_use_id: 'again' });
  f.after('Bash', TRANSITION, ok(), { tool_use_id: 'again' });
  assert.deepEqual(f.pending(), []);
  assert.equal(f.before('Write', write(f)).denied, undefined);
});

test('one that may still run is not cleared by another; one from an earlier prompt is', posix, (t) => {
  const f = setup(t);
  const step = (tool_use_id, prompt_id) => { f.before('Bash', TRANSITION, { tool_use_id, prompt_id }); f.after('Bash', TRANSITION, ok(), { tool_use_id, prompt_id }); };
  f.before('Bash', TRANSITION, { tool_use_id: 'p1', prompt_id: 'one' });
  step('p2', 'one');
  assert.equal(f.pending().length, 1);
  assert.match(f.before('Write', write(f), { prompt_id: 'one' }).denied, /still running/);
  step('p3', 'two'); // the user pressed Esc and asked again
  assert.deepEqual(f.pending(), []);
});

test('a transition that visibly changed nothing leaves nothing behind', posix, (t) => {
  const f = setup(t);
  for (const [n, error] of ['Exit code 3\n{"schemaVersion":1,"outcome":"refused","code":"gate_failed"}', 'Exit code 127\n/bin/bash: nitm: command not found'].entries()) {
    f.before('Bash', TRANSITION, { tool_use_id: `f${n}` });
    f.failed('Bash', TRANSITION, error, { tool_use_id: `f${n}` });
    assert.deepEqual(f.pending(), [], error);
  }
  f.before('Bash', TRANSITION, { tool_use_id: 'denied' });
  f.raw(f.event('PermissionDenied', 'Bash', TRANSITION, { tool_use_id: 'denied', reason: 'x' }));
  assert.deepEqual(f.pending(), [], 'auto mode never ran it');
  f.before('Bash', TRANSITION, { tool_use_id: 'killed' });
  f.failed('Bash', TRANSITION, 'Command timed out after 2m 0s', { tool_use_id: 'killed' });
  assert.equal(f.pending().length, 1, 'it may have worked');
});

test('a receipt the engine did not take is told again before the next gated step', posix, (t) => {
  const f = setup(t);
  f.reply('bind', { outcome: 'failure', code: 'unavailable' }, 1);
  f.before('Bash', TRANSITION, { tool_use_id: 'x' });
  const r = f.after('Bash', TRANSITION, ok(), { tool_use_id: 'x' });
  assert.doesNotMatch(r.said ?? '', /at build/);
  assert.match(f.before('Write', write(f)).denied, /could not be reported/);
  assert.ok(!f.calls().some((c) => c.action === 'write'));
  f.reply('bind', { outcome: 'ok', status: 'bound' });
  f.bind();
  assert.equal(f.before('Write', write(f)).denied, undefined);
  assert.deepEqual(f.calls().slice(-2).map((c) => c.op ?? c.action), ['bind', 'write']);
});

test('two parallel transitions are both reported, neither as the newer one', posix, async (t) => {
  const f = setup(t);
  const run = (input) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { main } from ${JSON.stringify(require('node:url').pathToFileURL(path.join(PLUGIN, 'lib/claude.mjs')).href)}; await main("event", ${JSON.stringify({ home: f.home })})`], { env: f.env });
    child.on('close', resolve);
    child.stdin.end(JSON.stringify(input));
  });
  const both = (make) => Promise.all(['p1', 'p2'].map((id) => run(make(id))));
  await both((id) => f.event('PreToolUse', 'Bash', TRANSITION, { tool_use_id: id }));
  assert.equal(f.pending().length, 2);
  await both((id) => f.event('PostToolUse', 'Bash', TRANSITION, { tool_use_id: id, tool_response: ok({ job: { id: `00${id.slice(1)}-x`, incarnation: id } }) }));
  // The later one may find its number settled by the first: 0 is as old as 3 by then,
  // and the engine then records that the job is unclear.
  const told = f.calls().filter((c) => c.op === 'bind');
  assert.deepEqual([...new Set(told.map((c) => c.job))].sort(), ['001-x', '002-x']);
  assert.equal(told[0].last, 3);
  assert.ok(told.every((c) => c.last === 3 || c.last === 0));
  assert.deepEqual(f.pending(), []);
});

test('a published question gets its chat as owner, also when a subagent asked or the engine was away', posix, (t) => {
  const f = setup(t);
  const asked = ok({ decision: { decisionID: 'd1', status: 'pending' } });
  const step = (extra) => { f.before('Bash', TRANSITION, extra); return f.after('Bash', TRANSITION, asked, extra); };
  step({ tool_use_id: 'q1' });
  const own = () => f.calls().filter((c) => c.op === 'own');
  assert.deepEqual([own()[0].session, own()[0].decisionID, own()[0].forChild], ['main', 'd1', undefined]);
  step({ tool_use_id: 'q2', agent_id: 'a1', agent_type: 'x' });
  assert.deepEqual([own()[1].session, own()[1].forChild], ['main', true]);
  assert.equal(f.calls().filter((c) => c.op === 'bind').at(-1).session, 'main.a1');
  f.reply('own', { outcome: 'failure', code: 'unavailable' }, 1);
  step({ tool_use_id: 'q3' });
  f.reply('own', { outcome: 'ok', status: 'owner' });
  const count = own().length;
  f.start('resume');
  assert.equal(own().length, count + 1, 'told again');
  f.start('resume');
  assert.equal(own().length, count + 1, 'and then no more');
});

// ---- reminders ---------------------------------------------------------------

test('a chat with a job is reminded about docs and stale approvals; others are not', posix, (t) => {
  const f = setup(t);
  const commit = () => f.after('Bash', { command: 'git commit -m x' }, { stdout: '', stderr: '', interrupted: false }).said;
  const spec = () => f.after('Write', write(f, 'docs/f/spec.md'), { type: 'update' }).said;
  assert.deepEqual([commit(), spec()], [undefined, undefined]);
  assert.equal(f.calls().length, 0);
  f.bind();
  assert.match(commit(), /update the docs/);
  assert.match(spec(), /spec\.md changed; approvals/);
  assert.ok(Buffer.byteLength(spec()) <= 200);
  assert.equal(f.after('Write', write(f), { type: 'update' }).said, undefined);
  f.reply('binding', { decision: 'unbound' });
  assert.equal(commit(), undefined, 'the user released the job');
});

test('a session start names the job, a waiting answer and a missing engine, and nothing else', posix, (t) => {
  const f = setup(t);
  assert.equal(f.start().stdout, '');
  f.put(path.join(f.repo, 'CHANGELOG.md'), '# Changelog\n');
  assert.match(f.start().said, /\[Unreleased\]/);
  f.bind();
  assert.match(f.start('resume').said, /job 001-demo is bound/);
  assert.match(f.start('compact').said, /job 001-demo is bound/);
  f.reply('look', { outcome: 'ok', status: 'ready', job: '001-demo', incarnation: 'i1', decisionID: 'd1' });
  for (let i = 0; i < 2; i++) assert.match(f.start('resume').said, /nitm factory wait 001-demo --decision d1/);
  fs.rmSync(path.join(f.home, '.nitm'), { recursive: true });
  assert.match(f.start().said, new RegExp(`engine.*${VERSION.replaceAll('.', '\\.')}.*patch`));
});

test('an older plugin than the project\'s toolkit is named once, at the start', posix, (t) => {
  const f = setup(t);
  fs.writeFileSync(path.join(f.repo, '.toolkit-version'), '99.0.0\n');
  f.install(f.script(), '99.0.0');
  assert.match(f.start().said, /claude plugin update nitm-setup@nitm-tools/);
});

test('a lookup that fails without a job is mentioned once', posix, (t) => {
  const f = setup(t);
  f.put(path.join(f.config, 'nitm/pending'), 'x');
  fs.mkdirSync(path.join(f.config, 'nitm/factory'), { recursive: true });
  const store = path.join(f.config, 'nitm/factory', path.basename(path.dirname(path.dirname(f.record('main')))));
  fs.symlinkSync(store, store); // a loop: neither there nor absent
  const said = [1, 2].map(() => f.before('Write', write(f)));
  assert.deepEqual(said.map((r) => r.denied), [undefined, undefined]);
  assert.match(said[0].said, /could not be looked up/);
  assert.equal(said[1].said, undefined);
});

// ---- waiting for an answer -------------------------------------------------

test('an answer from the app wakes the chat once, without taking it', posix, async (t) => {
  const f = setup(t);
  f.bind();
  f.reply('look', { outcome: 'ok', status: 'pending' });
  const waiting = f.watch();
  while (f.calls().length < 3) await sleep(20);
  f.reply('look', { outcome: 'ok', status: 'ready', job: '001-demo', incarnation: 'i1', decisionID: 'd1' });
  const { status, stderr } = await waiting.done;
  assert.equal(status, 2);
  assert.match(stderr, /^nitm: The user answered job 001-demo.*nitm factory wait 001-demo --decision d1/);
  assert.ok(f.calls().every((c) => c.op === 'look' && c.session === 'main'), 'nothing is claimed or confirmed');
  assert.deepEqual(await f.watch('Stop', { watchMs: 300 }).done, { status: 0, stderr: '' }, 'named once');
  f.reply('look', { outcome: 'ok', status: 'ready', job: '001-demo', incarnation: 'i1', decisionID: 'd2' });
  assert.equal((await f.watch().done).status, 2, 'another question');
  assert.match(f.start('resume').said, /--decision d2/);
  assert.equal((await f.watch('SessionStart', { startMs: 20, watchMs: 300 }).done).status, 0, 'the session start said it');
});

test('a question whose owner could not be told is told while waiting, and its answer still wakes the chat', posix, async (t) => {
  const f = setup(t);
  f.bind();
  const id = { tool_use_id: 'q' };
  f.reply('own', { outcome: 'failure', code: 'unavailable' }, 1);
  f.before('Bash', TRANSITION, id);
  f.after('Bash', TRANSITION, ok({ decision: { decisionID: 'd1', status: 'pending' } }), id);
  // Nobody owns it, so the engine knows of nothing to wait for.
  f.reply('look', { outcome: 'ok', status: 'none' });
  const waiting = f.watch();
  const owns = () => f.calls().filter((c) => c.op === 'own').length;
  while (owns() < 9) await sleep(20);
  assert.equal(waiting.child.exitCode, null);
  f.reply('look', { outcome: 'ok', status: 'ready', job: '001-demo', incarnation: 'i1', decisionID: 'd1' });
  f.reply('own', { outcome: 'ok', status: 'owner' });
  assert.equal((await waiting.done).status, 2);
});

test('a waiter settles a switch and its question that both could not be told', posix, async (t) => {
  const f = setup(t);
  const id = { tool_use_id: 'q' };
  f.bind();
  for (const op of ['bind', 'own']) f.reply(op, { outcome: 'failure', code: 'unavailable' }, 1);
  f.before('Bash', TRANSITION, id);
  f.after('Bash', TRANSITION, ok({ decision: { decisionID: 'd1', status: 'pending' } }), id);
  // Until the switch is told, the engine knows of no question of this chat's.
  f.reply('look', { outcome: 'ok', status: 'none' });
  const from = f.calls().length;
  for (const [op, value] of [['bind', { outcome: 'ok', status: 'bound' }], ['own', { outcome: 'ok', status: 'owner' }], ['look', { outcome: 'ok', status: 'ready', job: '001-demo', incarnation: 'i1', decisionID: 'd1' }]]) f.reply(op, value);
  assert.equal((await f.watch().done).status, 2);
  assert.deepEqual(f.calls().slice(from).map((c) => c.op), ['bind', 'own', 'look']);
  assert.deepEqual(f.pending(), []);
});

test('a waiter does not look or end while a switch cannot be told, nor for an answer it already named', posix, async (t) => {
  const f = setup(t);
  const id = { tool_use_id: 'b' };
  const ready = (decisionID, job) => f.reply('look', { outcome: 'ok', status: 'ready', job, incarnation: 'i1', decisionID });
  f.bind();
  ready('a1', '001-demo');
  assert.equal((await f.watch().done).status, 2, 'the answer for A is named');
  f.reply('bind', { outcome: 'failure', code: 'unavailable' }, 1);
  f.before('Bash', TRANSITION, id);
  f.after('Bash', TRANSITION, ok({ job: { id: '002-next', incarnation: 'i1' } }), id);
  const count = (op) => f.calls().filter((c) => c.op === op).length;
  const looks = count('look'), binds = count('bind'), began = Date.now();
  const waiting = f.watch('Stop', { pollMs: 100 });
  while (count('bind') < binds + 7) await sleep(20); // past the failures that end other waits
  assert.ok(Date.now() - began >= 600, 'one try each interval');
  assert.equal(waiting.child.exitCode, null);
  assert.equal(count('look'), looks);
  f.reply('bind', { outcome: 'ok', status: 'bound' });
  while (count('look') < looks + 3) await sleep(20);
  assert.equal(waiting.child.exitCode, null, 'A is still ready and already named');
  ready('b1', '002-next');
  const { status, stderr } = await waiting.done;
  assert.equal(status, 2);
  assert.match(stderr, /wait 002-next --decision b1/);
});

test('a waiter stops using an engine that was changed', posix, async (t) => {
  const f = setup(t);
  f.bind();
  f.reply('look', { outcome: 'ok', status: 'pending' });
  const waiting = f.watch();
  while (f.calls().length < 2) await sleep(20);
  fs.appendFileSync(f.file, '\n# changed');
  assert.equal((await waiting.done).status, 0);
});

test('markers that cannot be read stop a chat with a job, whatever the engine allows, and no other', posix, (t) => {
  const f = setup(t);
  f.bind();
  f.before('Bash', TRANSITION);
  fs.chmodSync(path.join(f.config, 'nitm/pending'), 0o755);
  assert.match(f.before('Write', write(f)).denied, /nitm\/pending.*private and writable/);
  assert.equal(f.before('Bash', { command: 'npm test' }).denied, undefined);
  assert.equal(f.raw({ ...f.event('PreToolUse', 'Write', write(f)), session_id: 'other' }).stdout.includes('deny'), false);
});

test('nothing waits without a job, an open question or hooks, nor on a broken engine for long', posix, async (t) => {
  const f = setup(t);
  assert.equal((await f.watch().done).status, 0);
  assert.equal(f.calls().length, 0);
  f.bind();
  assert.equal((await f.watch().done).status, 0);
  assert.equal(f.calls().length, 1);
  f.reply('look', 'oops');
  assert.deepEqual(await f.watch().done, { status: 0, stderr: '' });
  f.reply('look', { outcome: 'ok', status: 'pending' });
  assert.deepEqual(await f.watch('Stop', { watchMs: 200 }).done, { status: 0, stderr: '' });
  const waiting = f.watch();
  await sleep(300);
  f.put(path.join(f.repo, '.nitm/toolkit.json'), '{"hooks":false}');
  assert.equal((await waiting.done).status, 0);
});

test('one waiter per chat: a newer one, the end of the chat or of Claude Code stops it', posix, async (t) => {
  const f = setup(t);
  f.bind();
  f.reply('look', { outcome: 'ok', status: 'pending' });
  const first = f.watch();
  await sleep(400);
  const second = f.watch();
  assert.equal((await first.done).status, 0);
  assert.equal(second.child.exitCode, null);
  f.raw({ session_id: 'main', cwd: f.repo, hook_event_name: 'SessionEnd', reason: 'clear' });
  assert.equal((await second.done).status, 0);

  // A parent that dies without a word, as Claude Code would.
  const input = JSON.stringify({ session_id: 'main', cwd: f.repo, hook_event_name: 'Stop' });
  const parent = spawn(process.execPath, ['-e', `
    const c = require('node:child_process').spawn(process.execPath, ${JSON.stringify(f.code('watch', { pollMs: 20 }))}, { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    c.stdin.end(${JSON.stringify(input)}); console.log(c.pid); setInterval(() => {}, 1000)`], { env: f.env });
  const pid = Number(await new Promise((resolve) => parent.stdout.once('data', resolve)));
  await sleep(400);
  process.kill(pid, 0);
  parent.kill('SIGKILL');
  const alive = () => { try { process.kill(pid, 0); return !/\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
  for (let i = 0; i < 100 && alive(); i++) await sleep(50);
  assert.equal(alive(), false);
});

// ---- finding the engine ----------------------------------------------------

test('Claude resolves the recorded global mode without checking placeholderDocs on disk', async (t) => {
  const { projectToolkit } = await import('../plugins/nitm-setup/lib/engine.mjs');
  const f = setup(t, { engine: false });
  const sharedVersion = '7.1.0';
  f.put(path.join(f.home, '.local/state/nitm-ai-assisted-dev-toolkit/state.json'), JSON.stringify({ version: sharedVersion }));
  fs.mkdirSync(path.join(f.repo, 'docs/examples.md'), { recursive: true });
  f.put(path.join(f.repo, '.nitm/toolkit.json'), JSON.stringify({
    hooks: true, mode: 'global', placeholderDocs: ['docs/examples.md'],
  }));
  assert.deepEqual(projectToolkit(f.repo, f.home), { global: true, version: sharedVersion });
});

test('the engine is chosen by version, system and digest, from the global install where the project uses it', async (t) => {
  const { findEngine } = await import('../plugins/nitm-setup/lib/engine.mjs');
  const f = setup(t, { engine: false });
  const name = process.platform === 'win32' ? 'nitm.exe' : 'nitm';
  const add = (root, version, system, executable, bytes) => {
    const file = path.join(f.home, root, version, system, sha(bytes), executable);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, bytes, { mode: 0o700 });
    return file;
  };
  const find = (platform, arch) => findEngine({ directory: f.repo, home: f.home, platform, arch });
  if (process.platform === 'win32') {
    add('.nitm/engines', VERSION, 'linux-amd64', 'nitm', 'other OS');
  } else {
    const windows = add('.nitm/engines', VERSION, 'windows-arm64', 'nitm.exe', 'other OS');
    assert.equal(find('win32', 'arm64'), windows);
  }
  const [system, arch] = target.split('-');
  add('.nitm/engines', VERSION, `${system}-${arch === 'amd64' ? 'arm64' : 'amd64'}`, name, 'other architecture');
  assert.equal(find(), undefined, 'another OS or architecture is not selected');
  const old = add('.nitm/engines', VERSION, target, name, 'old');
  fs.utimesSync(old, 1, 1);
  const now = add('.nitm/engines', VERSION, target, name, 'new');
  assert.equal(find(), now);
  assert.equal(find('sunos', 'x64'), undefined);
  fs.writeFileSync(now, 'tampered');
  assert.equal(find(), old, 'one whose bytes do not match its name is never used');

  fs.mkdirSync(path.join(f.home, '.config'), { recursive: true });
  fs.chmodSync(path.join(f.home, '.config'), 0o700);
  const shared = add('.config/opencode/nitm/engines', '7.1.0', target, name, 'shared');
  f.put(path.join(f.home, '.local/state/nitm-ai-assisted-dev-toolkit/state.json'), '{"version":"7.1.0"}');
  assert.equal(find(), old);
  fs.writeFileSync(path.join(f.repo, '.nitm/toolkit.json'), '{"mode":"global","hooks":true}');
  assert.equal(find(), shared);
});

test('an engine behind a link is not used', posix, async (t) => {
  const { findEngine } = await import('../plugins/nitm-setup/lib/engine.mjs');
  const f = setup(t);
  assert.equal(findEngine({ directory: f.repo, home: f.home }), f.file);
  fs.renameSync(path.join(f.home, '.nitm'), path.join(f.base, 'moved'));
  fs.symlinkSync(path.join(f.base, 'moved'), path.join(f.home, '.nitm'));
  assert.equal(findEngine({ directory: f.repo, home: f.home }), undefined);
});
