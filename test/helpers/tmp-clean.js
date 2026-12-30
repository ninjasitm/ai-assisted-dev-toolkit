'use strict';

// Preloaded by `npm test` and required by standalone tests. Children inherit the disposable user directories.
// A run that was killed outright is removed by the next one. Prefer disk to RAM on Linux.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PREFIX = 'nitm-t-';
const tmp = fs.realpathSync(os.tmpdir());
const nested = process.env.NITM_TEST_ROOT === tmp && /^nitm-t-\d+-\w+$/.test(path.basename(tmp));
const unset = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR'];
let root = tmp;

if (!nested) {
  let base = tmp;
  if (process.platform === 'linux' && !process.env.TMPDIR) {
    try { fs.accessSync('/var/tmp', fs.constants.W_OK); base = '/var/tmp'; } catch {}
  }
  const remove = (dir) => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      console.error(`tests: could not remove ${dir}: ${error.message}`);
    }
  };
  for (const name of fs.readdirSync(base)) {
    const pid = Number(/^nitm-t-(\d+)-\w+$/.exec(name)?.[1]);
    if (!pid) continue;
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') remove(path.join(base, name)); }
  }
  root = fs.mkdtempSync(path.join(base, `${PREFIX}${process.pid}-`));
  process.env.NITM_TEST_ROOT = root;
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = root;

  // Explicit exception: reuse the builder's Go build cache, not any tool's config or plugin cache.
  const cache = process.platform === 'win32' ? process.env.LOCALAPPDATA
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Caches')
    : process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  if (!process.env.GOCACHE && cache) process.env.GOCACHE = path.join(cache, 'go-build');
  for (const key of unset) delete process.env[key];
  process.on('exit', () => remove(root));
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.on(signal, () => process.exit(code));
}

const home = path.join(root, 'home');
const env = {
  HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'),
  LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
  XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache'),
  XDG_RUNTIME_DIR: path.join(home, 'run'), npm_config_cache: path.join(home, '.npm'),
};
const openchamberData = path.join(home, 'openchamber-test-data');
if (!nested) {
  for (const dir of new Set(Object.values(env))) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  delete process.env.NPM_CONFIG_CACHE;
  Object.assign(process.env, env, { OPENCHAMBER_DATA_DIR: openchamberData });
}

// Assert isolation, not a snapshot of files other programs may legitimately change.
function check() {
  const bad = [...Object.keys(env).filter(key => process.env[key] !== env[key]),
    ...(process.env.OPENCHAMBER_DATA_DIR === openchamberData ? [] : ['OPENCHAMBER_DATA_DIR']),
    ...unset.filter(key => process.env[key] !== undefined)];
  if (bad.length) {
    console.error(`tests: user directory isolation lost: ${bad.join(', ')}`);
    process.exitCode = 1;
    return false;
  }
  return true;
}
if (!check()) process.exit(1);
process.on('exit', check);
