#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const children = new Set();
let interrupted = false;
function stop() {
  interrupted = true;
  for (const child of children) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    else try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { /* already exited */ }
  }
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
function run(file, args, options = {}) {
  if (interrupted) throw Error('Interrupted');
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(file, args, { ...options, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let output = '', error;
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    child.on('error', err => { error = err; });
    child.on('close', (code, signal) => { children.delete(child); resolve({ code, signal, output, error, seconds: (Date.now() - started) / 1000 }); });
  });
}
function check(result, label) {
  if (result.code !== 0 || result.signal || result.error || interrupted) throw Error(`${label} failed (${result.signal || result.code}):\n${result.output}${result.error || ''}`);
  return result.output;
}
function privateEnv(dir) {
  fs.mkdirSync(dir, { mode: 0o700 });
  const home = path.join(dir, 'h'), tmp = path.join(dir, 't');
  fs.mkdirSync(home, { mode: 0o700 }); fs.mkdirSync(tmp, { mode: 0o700 });
  return { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state') };
}
async function main() {
  const args = process.argv.slice(2);
  let pkg = './internal/engine', workers = process.env.GITHUB_ACTIONS ? 4 : Math.min(os.cpus().length, 8), timeout = '60m', skip = '', race = false, engineOnly = false;
  while (args.length) {
    const arg = args.shift();
    if (arg === '--race') race = true;
    else if (arg === '--engine-only') engineOnly = true;
    else if (['--workers', '--timeout', '--skip', '--package'].includes(arg)) {
      if (!args.length) throw Error(`Missing value for ${arg}`);
      const value = args.shift();
      if (arg === '--workers') workers = Number(value);
      if (arg === '--timeout') timeout = value;
      if (arg === '--skip') skip = value;
      if (arg === '--package') pkg = value;
    } else throw Error(`Unknown option: ${arg}`);
  }
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 128) throw Error('Invalid worker count');
  if (skip.includes('/')) throw Error('Skip patterns containing / are not supported');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-'));
  try {
    const go = 'go', baseArgs = [...(race ? ['-race'] : [])];
    const info = JSON.parse(check(await run(go, ['list', ...baseArgs, '-e', '-json', pkg]), 'go list'));
    if (!engineOnly) {
      try {
        const packages = check(await run(go, ['list', ...baseArgs, '-e', './...']), 'list packages').trim().split(/\r?\n/).filter(p => p && p !== info.ImportPath);
        if (packages.length) {
          const result = await run(go, ['test', ...baseArgs, '-count=1', '-timeout', timeout, ...(skip ? ['-skip', skip] : []), ...packages]);
          process.stdout.write(check(result, 'other packages'));
        }
      } catch (err) {
        console.error(err.message);
        process.exitCode = 1;
      }
    }
    const exe = path.join(root, process.platform === 'win32' ? 'test.exe' : 'test');
    check(await run(go, ['test', '-c', ...baseArgs, '-o', exe, pkg]), 'compile');
    const listEnv = privateEnv(path.join(root, 'list'));
    async function list(pattern) {
      const output = check(await run(exe, [`-test.list=${pattern}`], { cwd: info.Dir, env: listEnv }), 'list tests');
      return output.split(/\r?\n/).filter(s => /^(Test|Example|Fuzz)[\p{L}\p{N}_]*$/u.test(s));
    }
    const all = await list('.');
    if (!all.length) throw Error('Test list is empty');
    if (new Set(all).size !== all.length) throw Error('Duplicate names in test list');
    // Go itself interprets the skip regexp.
    const skipped = new Set(skip ? await list(skip) : []);
    const expected = all.filter(name => !skipped.has(name));
    const groups = Array.from({ length: Math.min(workers, Math.max(1, expected.length)) }, () => []);
    expected.forEach((name, i) => groups[i % groups.length].push(name));
    const chunks = [];
    for (const group of groups) {
      let chunk = [], length = 0;
      for (const name of group) {
        // shortcut: 7000 characters leaves room for executable and flags on Windows; split longer shards.
        if (length + name.length + 1 > 7000 && chunk.length) { chunks.push(chunk); chunk = []; length = 0; }
        chunk.push(name); length += name.length + 1;
      }
      if (chunk.length) chunks.push(chunk);
    }
    // TestMain still runs when a skip pattern excludes every test.
    if (!chunks.length) chunks.push([]);
    const started = Date.now(), counts = new Map(), finished = new Map();
    let next = 0, failed = false;
    async function worker(id) {
      while (next < chunks.length && !interrupted) {
        const index = next++, names = chunks[index];
        const env = privateEnv(path.join(root, `w${index}`));
        const result = await run(exe, ['-test.v', '-test.paniconexit0', '-test.count=1', `-test.timeout=${timeout}`, `-test.run=${names.length ? `^(${names.join('|')})$` : '^$'}`, ...(skip ? [`-test.skip=${skip}`] : [])], { cwd: info.Dir, env });
        for (const line of result.output.split(/\r?\n/)) {
          let match = /^=== RUN   (\S+)$/.exec(line);
          if (match && !match[1].includes('/')) counts.set(match[1], (counts.get(match[1]) || 0) + 1);
          match = /^--- (?:PASS|FAIL|SKIP): (\S+) \(/.exec(line);
          if (match && !match[1].includes('/')) finished.set(match[1], (finished.get(match[1]) || 0) + 1);
        }
        if (result.code !== 0 || result.signal || result.error || !/^PASS\s*$/m.test(result.output)) {
          failed = true; console.error(`\n--- shard ${index + 1} failed (exit ${result.code}, signal ${result.signal || 'none'}) ---\n${result.output}${result.error || ''}`);
        } else console.log(`Shard ${index + 1}: ${names.length} tests, ${result.seconds.toFixed(1)}s`);
      }
    }
    await Promise.all(Array.from({ length: Math.min(workers, chunks.length) }, (_, id) => worker(id)));
    for (const name of new Set([...expected, ...counts.keys()])) {
      if (!expected.includes(name) || counts.get(name) !== 1 || finished.get(name) !== 1) {
        failed = true; console.error(`Missing, duplicated, or unexpected test: ${name} (started ${counts.get(name) || 0}, finished ${finished.get(name) || 0})`);
      }
    }
    if (failed || interrupted) process.exitCode = 1;
    console.log(`Engine: ${expected.length} tests, ${skipped.size} excluded, ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}
main().catch(err => { console.error(err.message); process.exitCode = 1; });
