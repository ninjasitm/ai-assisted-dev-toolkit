'use strict';

// What `factory archive` and `factory prune` share. Both act only through the engine, on jobs it has
// a private record of: it decides which qualify and it alone moves or deletes. Every other folder is
// named and left where it is.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const engineMod = require('./engine.js');

const REASONS = {
  waiting_for_you: 'waits for your answer or acceptance',
  answer_not_picked_up: 'has an answer no agent has picked up',
  record_mismatch: 'its folder does not match its record',
  index_other_owner: 'its binding index belongs to another repository; prune from the original repository instead',
  folder_missing: 'its folder is gone',
  folder_changed: 'its folder changed; preview again',
  holds_checkout: 'is, holds or sits inside another Git checkout',
  holds_mount: 'is, holds or sits inside a mounted folder',
  unreadable: 'it cannot be read safely',
  too_large: 'holds too much to record its deletion safely',
  extra_folder: 'there is another folder for this job here, and it is not only the old job.json the engine wrote: keep what you need from it, move it out of factory/, then run the command again',
  removal_unconfirmed: 'may not have been deleted: check that it is not somewhere else, then add --accept-unconfirmed with this path',
  failed: 'could not be finished; run the command again',
};

// Returns a function that sends one request to the engine, or null without a usable engine.
function packagedEngine(cwd) {
  const engine = engineMod.resolveEngine();
  if (engine.status !== 'verified') return null;
  return (request) => {
    const copy = engineMod.materialize(engine);
    try {
      const run = spawnSync(copy.file, ['factory', 'cleanup'], {
        cwd, input: JSON.stringify({ schemaVersion: 1, ...request }), encoding: 'utf8', maxBuffer: 8 << 20,
      });
      return JSON.parse(run.stdout);
    } catch (_) {
      return { outcome: 'failure', code: 'unavailable' };
    } finally {
      copy.cleanup();
    }
  };
}

const isDirectory = (p) => {
  try {
    return fs.lstatSync(p).isDirectory() ? true : 'other';
  } catch (e) {
    return e.code === 'ENOENT' ? false : 'other';
  }
};

// The names in factory/jobs and factory/archive the engine has no record of. A linked or odd
// parent is named and not read.
function unrecorded(cwd, jobsDir, records) {
  const names = [];
  const name = (p) => path.relative(cwd, p).split(path.sep).join('/') || '.';
  const dirs = [jobsDir, path.join(path.dirname(jobsDir), 'archive')];
  for (const dir of dirs) {
    const parent = isDirectory(path.dirname(dir));
    const own = parent === true ? isDirectory(dir) : parent;
    if (own === false) continue;
    if (own !== true) {
      names.push(name(parent === true ? dir : path.dirname(dir)));
      continue;
    }
    for (const id of fs.readdirSync(dir).sort()) {
      if (!records.has(id)) names.push(name(path.join(dir, id)));
    }
  }
  return [...new Set(names)];
}

// Plans (and, when `apply` is set, runs) the cleanup.
function engineCleanup(cwd, flags, opts, { jobsDir, action, all, abandoned, apply }) {
  // --dir names a folder of the caller's choosing, which no record describes.
  const send = flags.dir ? null : (opts.engine === undefined ? packagedEngine(cwd) : opts.engine);
  const out = { jobs: [], skipped: [], done: [], failed: [], unconfirmed: [], kept: 0, keptAbandoned: 0, leftAlone: [], noEngine: false, error: '' };
  const request = { action, all, abandoned, acceptUnconfirmed: flags.acceptUnconfirmed };
  const reply = send && send(request);
  out.leftAlone = unrecorded(cwd, jobsDir, new Set(reply && reply.plan ? reply.records : []));
  if (!reply || !reply.plan) {
    out.noEngine = true;
    return out;
  }
  // Looked up before anything moves, to say where each one was.
  out.jobs = reply.plan.jobs.map((job) => (
    { ...job, location: fs.existsSync(path.join(jobsDir, job.id)) ? 'jobs' : 'archive' }));
  out.skipped = reply.plan.skipped;

  // What a wider run would add, to say how much the age limit and --abandoned left.
  const wide = send({ action, all: true, abandoned: true });
  const listed = new Set(out.jobs.map((j) => j.id));
  for (const job of (wide.plan ? wide.plan.jobs : [])) {
    if (listed.has(job.id)) continue;
    if (action === 'prune' && !abandoned && job.stage === 'abandoned') out.keptAbandoned += 1;
    else out.kept += 1;
  }

  if (apply && out.jobs.length) {
    const run = send({ ...request, digest: reply.plan.digest });
    if (run.result) {
      out.done = run.result.done;
      out.failed = run.result.failed;
      out.unconfirmed = run.result.unconfirmed || [];
    }
    if (run.outcome !== 'ok') {
      out.error = run.code === 'changed'
        ? 'The jobs changed while this ran; run the command again.'
        : run.error || 'The engine could not finish; run the command again.';
    }
  }
  return out;
}

function reportEngine(line, engine) {
  const left = [...engine.skipped, ...engine.failed];
  if (left.length) {
    line(`Left ${left.length} job(s) in place:`);
    for (const { id, reason, path: at } of left) line(`  ${id}  ${REASONS[reason] || reason}${at ? ` (${at})` : ''}`);
  }
  if (engine.unconfirmed.length) {
    line('Removed these job records. Deleting these was NOT confirmed; look for them elsewhere:');
    for (const { id, path: at } of engine.unconfirmed) line(`  ${id}  ${at}`);
  }
  if (engine.leftAlone.length) {
    line(engine.noEngine
      ? 'Left alone; archive and prune need the packaged engine in a Git checkout, without --dir:'
      : 'Left alone, no toolkit 7 record:');
    for (const name of engine.leftAlone) line(`  ${name}`);
  }
  if (engine.error) line(engine.error);
  if (engine.error || engine.failed.length) process.exitCode = 1;
}

module.exports = { engineCleanup, reportEngine };
