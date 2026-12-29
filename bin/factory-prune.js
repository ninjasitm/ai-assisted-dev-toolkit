'use strict';

// `factory prune`: permanently deletes closed jobs from factory/jobs/ and the
// sibling factory/archive/. By default only merged jobs; --abandoned also deletes
// abandoned jobs. Default only jobs closed more than 7 days ago; --all every such
// job. The engine does the deleting (factory-cleanup.js); folders it has no record
// of are named and left alone. Stdlib only.
//
// Safety: without --yes nothing is deleted (it lists and says to rerun with --yes).
// --dry-run always only lists, even with --yes.

const path = require('path');
const factory = require('./factory-watch.js');
const { engineCleanup, reportEngine } = require('./factory-cleanup.js');

function cmdFactoryPrune(cwd, flags = {}, opts = {}) {
  const stdout = opts.stdout || process.stdout;
  const all = Boolean(flags.all);
  const dryRun = Boolean(flags.dryRun);
  const yes = Boolean(flags.yes);
  const willDelete = yes && !dryRun;
  const abandoned = Boolean(flags.abandoned);
  const jobsDir = factory.resolveDir(cwd, flags);
  const archiveDir = factory.archiveDirOf(jobsDir);
  const line = (text) => stdout.write(text + '\n');

  const engine = engineCleanup(cwd, flags, opts, { jobsDir, action: 'prune', all, abandoned, apply: willDelete });
  const candidates = engine.jobs.filter((job) => !willDelete || engine.done.includes(job.id)).map(({ id, stage, location }) => (
    { location, id, dir: path.join(location === 'jobs' ? jobsDir : archiveDir, id), stage }));

  if (candidates.length) {
    line(`${willDelete ? 'Deleted' : 'Would delete'} ${candidates.length} closed job(s):`);
    for (const c of candidates) line(`  [${c.location}] ${c.id}  ${c.stage}`);
    const count = (name) => candidates.filter((c) => c.location === name).length;
    line(`  per location: jobs ${count('jobs')}, archive ${count('archive')}`);
  } else {
    line('No closed jobs to delete.');
  }
  if (!willDelete && candidates.length) {
    line(dryRun ? 'Dry run: nothing deleted.' : 'Nothing deleted. Rerun with --yes to delete these permanently.');
  }
  reportEngine(line, engine);
  if (!all && engine.kept) {
    line(`Kept ${engine.kept} closed job(s) newer than ${factory.DEFAULT_AGE_DAYS} days (--all deletes them too).`);
  }
  if (!abandoned && engine.keptAbandoned) {
    line(`Kept ${engine.keptAbandoned} abandoned job(s) (--abandoned deletes them too).`);
  }
  return {
    dryRun, yes, willDelete, abandoned, candidates, deleted: willDelete ? candidates : [], kept: engine.kept,
    skippedAbandoned: engine.keptAbandoned, skipped: engine.skipped, failed: engine.failed, unconfirmed: engine.unconfirmed, leftAlone: engine.leftAlone,
  };
}

module.exports = { cmdFactoryPrune };
