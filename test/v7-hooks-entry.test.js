'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const server = require('../plugins/nitm-setup/server.js');
const { hooksEnabled } = require('../bin/runtime-v7/hooks-config.cjs');
const { hooksEnabled: claudeHooksEnabled } = require('../plugins/nitm-setup/lib/runtime-v7/hooks-config.cjs');

test('runtime hooks do not check placeholderDocs against the filesystem', (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-hooks-config-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  for (const dir of ['.git', '.nitm', 'docs/examples.md']) fs.mkdirSync(path.join(repo, dir), { recursive: true });
  fs.writeFileSync(path.join(repo, '.nitm/toolkit.json'), JSON.stringify({ hooks: true, placeholderDocs: ['docs/examples.md'] }));
  assert.deepEqual([hooksEnabled(repo), claudeHooksEnabled(repo)], [true, true]);
});

test('a real Git linked worktree inherits the main checkout setting', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-real-worktree-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const main = path.join(base, 'main'), work = path.join(base, 'work');
  fs.mkdirSync(main);
  const env = { ...process.env, HOME: base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(base, 'missing') };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
  const git = (...args) => execFileSync('git', args, { cwd: main, env, stdio: 'pipe' });
  git('init');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'initial');
  git('worktree', 'add', '-b', 'smoke-worktree', work);
  fs.mkdirSync(path.join(main, '.nitm'));
  fs.writeFileSync(path.join(main, '.nitm', 'toolkit.json'), '{"hooks":true}');
  assert.equal(hooksEnabled(work), true);
  fs.writeFileSync(path.join(main, '.nitm', 'toolkit.json'), '{"hooks":false}');
  assert.equal(hooksEnabled(work), false);
});

test('linked worktrees inherit only a verified main checkout record', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-worktree-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const main = path.join(base, 'main'), work = path.join(base, 'work'), nested = path.join(work, 'nested');
  const gitdir = path.join(main, '.git', 'worktrees', 'work');
  for (const dir of [gitdir, nested, path.join(main, '.nitm')]) fs.mkdirSync(dir, { recursive: true });
  const put = (file, value) => fs.writeFileSync(file, value);
  const record = path.join(main, '.nitm', 'toolkit.json');
  const local = path.join(work, '.nitm', 'toolkit.json');
  put(path.join(main, '.git', 'config'), '[core]\n\tbare = false\n');
  put(path.join(work, '.git'), `gitdir: ${gitdir}\n`);
  put(path.join(gitdir, 'commondir'), '../..\n');
  put(path.join(gitdir, 'gitdir'), `${path.join(work, '.git')}\n`);
  put(record, '{"hooks":true}');
  assert.equal(hooksEnabled(nested), true);
  if (process.platform === 'darwin' && /^\/private\/(?:var|tmp)\//.test(work)) {
    put(path.join(gitdir, 'gitdir'), `${path.join(work, '.git').slice('/private'.length)}\n`);
    assert.equal(hooksEnabled(nested), true, 'Git can record a macOS system alias');
    put(path.join(gitdir, 'gitdir'), `${path.join(work, '.git')}\n`);
  }
  if (process.platform === 'win32') {
    const alias = path.join(base, 'WORK', '.git');
    if (fs.existsSync(alias)) {
      put(path.join(gitdir, 'gitdir'), `${alias.replaceAll('\\', '/')}\r\n`);
      assert.equal(hooksEnabled(nested), true, 'another spelling of the same worktree');
      put(path.join(gitdir, 'gitdir'), `${path.join(work, '.git')}\n`);
    }
  }
  put(record, '{"hooks":false}');
  assert.equal(hooksEnabled(nested), false);
  put(record, '{"hooks":true}');
  fs.mkdirSync(path.dirname(local));
  put(local, '{"hooks":false}');
  assert.equal(hooksEnabled(nested), false);
  put(local, '{bad');
  assert.equal(hooksEnabled(nested), false);
  put(local, '{"hooks":true}');
  put(record, '{"hooks":false}');
  assert.equal(hooksEnabled(nested), true);
  fs.unlinkSync(local);
  put(record, '{"hooks":true}');
  put(path.join(gitdir, 'gitdir'), `${path.join(base, 'other', '.git')}\n`);
  assert.equal(hooksEnabled(nested), false, 'forged backlink');
  put(path.join(gitdir, 'gitdir'), `${path.join(work, '.git')}\n`);
  put(path.join(main, '.git', 'config'), '[core]\n bare = true\n');
  assert.equal(hooksEnabled(nested), false, 'bare repository');
  for (const config of ['[core]\n bare = false\n worktree = /elsewhere\n', '[core]\n bare = false\n[include]\n path = other\n', '[core]\n bare = false\n[includeIf "gitdir:/x"]\n path = other\n']) {
    put(path.join(main, '.git', 'config'), config);
    assert.equal(hooksEnabled(nested), false, 'uncertain checkout configuration');
  }
  put(path.join(main, '.git', 'config'), '[core]\n bare = false\n');
  for (const line of ['[core] worktree = x', '[core]worktree=x', '[include] path = x', '[include.legacy]', 'not a valid setting here']) {
    put(path.join(main, '.git', 'config'), `[core]\n bare = false\n${line}\n`);
    assert.equal(hooksEnabled(nested), false, `invalid Git config: ${line}`);
  }
  put(path.join(main, '.git', 'config'), '[core]\n bare = false\n[remote "origin"]\n url = https://example.invalid/repo\n fetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n remote = origin\n merge = refs/heads/main\n');
  assert.equal(hooksEnabled(nested), true, 'ordinary Git subsections');
  put(path.join(main, '.git', 'config'), '[core]\n bare = false\n');
  put(path.join(main, '.git', 'config.worktree'), '[core]\n worktree = /elsewhere\n');
  assert.equal(hooksEnabled(nested), false, 'per-worktree setting');
  put(local, '{"hooks":true}');
  assert.equal(hooksEnabled(nested), true, 'local setting wins despite unsafe main config');
  fs.unlinkSync(local);
  fs.unlinkSync(path.join(main, '.git', 'config.worktree'));
  fs.symlinkSync(path.join(main, '.git', 'config'), path.join(main, '.git', 'config.worktree'));
  assert.equal(hooksEnabled(nested), false, 'linked per-worktree config');
  fs.unlinkSync(path.join(main, '.git', 'config.worktree'));
  put(record, '{"mode":"invalid","hooks":true}');
  assert.equal(hooksEnabled(nested), false);
  put(record, '{"hooks":false,"hooks":true}');
  assert.equal(hooksEnabled(nested), false);
  put(local, '{"mode":"invalid","hooks":true}');
  assert.equal(hooksEnabled(nested), false, 'invalid local record');
  fs.unlinkSync(local);
  // A submodule's gitdir points inside modules/, not a main worktree directory.
  const moduleDir = path.join(main, '.git', 'modules', 'sub');
  fs.mkdirSync(moduleDir, { recursive: true });
  put(path.join(work, '.git'), `gitdir: ${moduleDir}\n`);
  assert.equal(hooksEnabled(nested), false, 'submodule is not a linked worktree');
});

test('project opt-in controls server hooks and TUI notices', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-entry-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo'), nested = path.join(repo, 'nested');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(nested);
  const config = path.join(repo, '.nitm', 'toolkit.json');
  fs.mkdirSync(path.dirname(config));
  const { default: tui } = await import(pathToFileURL(path.join(__dirname, '..', 'bin/runtime-v7/tui-entry.js')).href);
  async function run(enabled, options = {}) {
    const hooks = {}, handlers = {}, skills = [], toasts = [];
    const register = domain => async (name, fn) => (hooks[`${domain} ${name}`] = fn, { dispose() {} });
    const context = {
      location: { directory: nested }, options,
      skill: { transform: async fn => fn({ add: s => skills.push(s) }) },
      tool: { hook: register('tool') }, shell: { hook: register('shell') },
      storage: { scan: async () => ({ entries: [] }) },
      event: { subscribe: async function* () {} },
    };
    const stop = await server.setup(context);
    const duplicateHooks = {};
    const duplicate = await server.setup({ ...context, skill: { transform: async () => {} },
      tool: { hook: async n => { duplicateHooks[n] = true; } } });
    const tctx = {
      location: { directory: nested },
      ui: { toast: { show: x => toasts.push(x) } },
      data: { on: (name, fn) => (handlers[name] = fn, () => {}),
        session: { get: id => ({ id, location: { directory: nested } }) } },
    };
    const stopTui = await tui.setup(tctx);
    const duplicateHandlers = {};
    const duplicateTui = await tui.setup({ ...tctx, data: { ...tctx.data, on: n => { duplicateHandlers[n] = true; } } });
    assert.equal(skills.length, 1);
    assert.equal(!!hooks['tool execute.before'], enabled);
    handlers['session.execution.succeeded']?.({ id: 'a', data: { sessionID: 's' } });
    await new Promise(setImmediate);
    assert.equal(toasts.length, enabled ? 1 : 0);
    if (enabled) {
      const event = { env: {} };
      await hooks['shell create.before'](event);
      assert.deepEqual(event.env, { SAFE: 'yes' });
    }
    assert.deepEqual(duplicateHooks, {});
    assert.deepEqual(duplicateHandlers, {});
    await duplicate?.();
    await duplicateTui?.();
    await stop?.();
    await stopTui?.();
  }
  await run(false);
  fs.mkdirSync(path.join(base, '.nitm'));
  fs.writeFileSync(path.join(base, '.nitm', 'toolkit.json'), '{"hooks":true}');
  await run(false);
  fs.writeFileSync(config, '{ invalid');
  await run(false);
  fs.writeFileSync(config, '{"hooks":"true"}');
  await run(false);
  fs.writeFileSync(config, '{"hooks":true}');
  await run(true, { env: { SAFE: 'yes', PATH: 'no' }, nativeAssist: true });
  fs.writeFileSync(config, '{"hooks":false}');
  await run(false);
  fs.unlinkSync(config);
  fs.symlinkSync(path.join(base, '.nitm', 'toolkit.json'), config);
  await run(false);
  fs.unlinkSync(config);
  fs.linkSync(path.join(base, '.nitm', 'toolkit.json'), config);
  await run(false);
});
