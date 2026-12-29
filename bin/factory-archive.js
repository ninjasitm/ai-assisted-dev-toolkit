'use strict';

// `factory archive`: moves closed jobs (merged, abandoned) from factory/jobs/<id>/
// to factory/archive/<id>/. Default only archives jobs closed more than 7 days ago;
// --all archives every closed job. Open jobs are never touched. The engine does the
// moving (factory-cleanup.js). Never touches git or branches: those are left to
// /nitm:factory archive and /nitm:factory prune. Stdlib only.

const factory = require('./factory-watch.js');
const { engineCleanup, reportEngine } = require('./factory-cleanup.js');

function cmdFactoryArchive(cwd, flags = {}, opts = {}) {
  const stdout = opts.stdout || process.stdout;
  const all = Boolean(flags.all);
  const dryRun = Boolean(flags.dryRun);
  const jobsDir = factory.resolveDir(cwd, flags);
  const archiveDir = factory.archiveDirOf(jobsDir);
  const line = (text) => stdout.write(text + '\n');

  const engine = engineCleanup(cwd, flags, opts, { jobsDir, action: 'archive', all, abandoned: false, apply: !dryRun });
  const moved = engine.jobs.filter((job) => dryRun || engine.done.includes(job.id)).map(({ id, stage }) => ({ id, stage }));

  if (moved.length) {
    line(`${dryRun ? 'Would move' : 'Moved'} ${moved.length} closed job(s) to ${archiveDir}:`);
    for (const { id, stage } of moved) line(`  ${id}  ${stage}`);
  } else {
    line('No closed jobs to move.');
  }
  reportEngine(line, engine);
  if (!all && engine.kept) {
    line(`Kept ${engine.kept} closed job(s) newer than ${factory.DEFAULT_AGE_DAYS} days (--all moves them too).`);
  }
  return { dir: jobsDir, archiveDir, dryRun, moved, kept: engine.kept, skipped: engine.skipped, failed: engine.failed, leftAlone: engine.leftAlone };
}

module.exports = { cmdFactoryArchive };
