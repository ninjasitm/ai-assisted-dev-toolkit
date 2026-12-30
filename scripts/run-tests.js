#!/usr/bin/env node
'use strict';

// Evals stay local: ordinary npm test excludes them.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

// These suites repeatedly install or scan full template trees. Windows runners take several times as long
// as Linux, and a busy Linux runner has needed 267 of the usual 300 seconds.
const slowFiles = /^(?:cli|cli-workflow-(?:global|project|switch)|doctor-facts|earlier-upgrade|relevance-patch|setup-statistics|patch-skip-review|remove-unneeded|v7-guided|v7-guided-steps|v7-setup-plugin)\.test\.js$/;
// Evals start real OpenCode several times per file; their own tests carry tighter limits.
const fileTimeout = file =>
  /^evals-/.test(path.basename(file)) || slowFiles.test(path.basename(file)) ? 1_200_000 : 300_000;

async function runFiles(files, { args = [], timeoutMs, concurrency = 4, write = text => process.stdout.write(text) } = {}) {
  const failures = [];
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const file = files[next++];
      const deadline = timeoutMs ?? fileTimeout(file);
      const result = await new Promise(resolve => {
        const temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nitm-test-file-'));
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        delete env.GITHUB_STEP_SUMMARY;
        delete env.NITM_TEST_ROOT;
        env.TMPDIR = env.TEMP = env.TMP = temporary;
        env.NITM_TEST_PROGRESS = path.join(temporary, 'progress');
        const child = spawn(process.execPath, ['--require', './test/helpers/tmp-clean.js', '--test',
          '--require', path.join(__dirname, 'test-progress.cjs'),
          '--test-reporter=tap', ...args, file], { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], env });
        let output = '', timedOut = false, error = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.on('data', chunk => { output += chunk; });
        child.on('error', err => { error = err.message; });
        const timer = setTimeout(() => {
          timedOut = true;
          if (process.platform === 'win32') {
            spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', timeout: 10000 });
            child.kill('SIGKILL');
          }
          else try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { child.kill('SIGKILL'); }
        }, deadline);
        child.on('close', code => {
          clearTimeout(timer);
          let lastRunning;
          if (timedOut) try {
            const lines = fs.readFileSync(env.NITM_TEST_PROGRESS, 'utf8').split('\n');
            lines.pop();
            for (const line of lines) try {
              const name = JSON.parse(line);
              if (typeof name === 'string') lastRunning = name;
            } catch (_) {}
          } catch (_) {}
          try { fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
          catch (err) { error ||= `Could not clean ${temporary}: ${err.message}`; }
          resolve({ code, output, error, timedOut, lastRunning });
        });
      });
      write(`\n--- ${file} ---\n${result.output}`);
      if (result.code !== 0 || result.error || result.timedOut) {
        const detail = result.output.match(/^\s*error:\s*(?:\|[-+]?\s*\r?\n\s*([^\r\n]+)|([^\r\n]+))/m);
        const first = result.timedOut ? `Timed out after ${deadline} ms${result.lastRunning ? ` (last running: ${result.lastRunning})` : ''}`
          : result.error || detail?.[1] || detail?.[2]
          || result.output.match(/^not ok .+$/m)?.[0] || `Exit ${result.code}`;
        failures.push({ file, error: first.replace(/[\r\n]+/g, ' ').slice(0, 500) });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker));
  return failures.sort((a, b) => a.file.localeCompare(b.file));
}

function summary(failures, count) {
  const lines = [`### Node tests: ${count - failures.length}/${count} files passed`];
  for (const { file, error } of failures) lines.push(`- \`${file.replace(/`/g, '')}\`: ${error.replace(/[\r\n`]/g, ' ')}`);
  return `${lines.join('\n')}\n`;
}

async function main() {
  const args = process.argv.slice(2);
  const evals = args.includes('--evals');
  const files = fs.readdirSync('test').filter(name => name.endsWith('.test.js') && name.startsWith('evals-') === evals)
    .sort().map(name => `test/${name}`);
  if (!files.length) throw new Error(`No ${evals ? 'eval ' : ''}tests found in test/.`);
  const failures = await runFiles(files, { args: args.filter(arg => arg !== '--evals') });
  const report = summary(failures, files.length);
  process.stdout.write(`\n${report}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  if (failures.length) process.exitCode = 1;
}

module.exports = { runFiles, summary, fileTimeout };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
