import { esc, card, cards, ago, chip, toResume, answers, delivery, pendingDecisions, titleOf, kindOf, repairBlock, fileRepair, refusals, unsent, WAITING } from '../ui.js';
import { decided } from '../decision.js';
import * as drafts from '../drafts.js';
import { board, isFolded, viewSwitch } from './board.js';

const EFFECT = {
  question: 'Your answer unblocks the job',
  spec: 'Confirming allows planning',
  plan: 'The agent reviews the approach next',
  acceptance: 'Accepting closes it off',
  stuck: 'Nothing runs until you choose',
};
const RECENT = 8;

// Approval says where the work goes, from what is recorded.
function nextStep(d) {
  if (kindOf(d) !== 'approval') return EFFECT[kindOf(d)];
  if (d.mergeMode === 'local' && d.base) return `The agent merges it into ${d.base}`;
  if (d.mergeMode === 'push-mr') return `The agent opens a pull request into ${d.base || 'the base branch'}, if you also allow publishing`;
  return 'Lets the agent take the next merge step for this exact work';
}

export function needs(view, hidden, client, prefs = {}, narrow = false) {
  const byWait = (a, b) => Date.parse(a.d.publishedAt) - Date.parse(b.d.publishedAt);
  const pending = pendingDecisions(view.jobs, hidden).sort(byWait);
  const resume = view.jobs.map((job) => ({ job, entry: toResume(job) })).filter((item) => item.entry);
  const cant = view.jobs.flatMap((job) => [
    ...(job.blocked ?? []).map((b) => ({ job, d: b, notice: repairBlock(job, b, b.repair, b.notice) })),
    ...(job.pending ?? []).filter((d) => hidden.has(d.decisionID)).map((d) => ({ job, d, notice: fileRepair(job, d, hidden.get(d.decisionID)) })),
  ]);
  const answered = view.jobs.flatMap((job) => answers(job).map((entry) => ({ job, entry })))
    .filter(({ job, entry }) => !delivery(job, entry).resume)
    .sort((a, b) => Date.parse(b.entry.at) - Date.parse(a.entry.at))
    .filter((item, i, all) => all.findIndex((other) => other.job.id === item.job.id) === i).slice(0, RECENT);
  const count = pending.length + resume.length;

  // One card per item. Its name stays the same from group to group, so it travels when it changes place.
  const line = (job, d, iconName, extra, open = '') => card({ iconName, title: titleOf(job), attrs: `data-open="${esc(job.id)}"${open} data-focus="row-${esc(job.id)}-${esc(d.decisionID)}"`, ...extra });
  const waiting = ({ job, d }) => {
    const kind = kindOf(d);
    const draft = drafts.has(client, view, job, d) && 'unsent draft';
    // A job can wait on two things at once, so the card names its decision.
    return line(job, d, kind, { status: chip(WAITING[kind], 'need'), next: nextStep(d), meta: [`Waiting since ${ago(d.publishedAt)}`, draft].filter(Boolean).join(' · ') }, ` data-decision="${esc(d.decisionID)}"`);
  };
  const stuck = ({ d }) => d.kind === 'stuck';
  // The page's own groups, in the board's order. The keys are what gets saved when a column is folded.
  const groups = [
    ['For you', 'needs-decide', pending.filter((item) => !stuck(item)).map(waiting)],
    ['Stuck', 'needs-stuck', pending.filter(stuck).map(waiting)],
    ['Can’t answer yet', 'needs-cant', cant.map(({ job, d, notice }) => line(job, d, 'unavailable', {
      next: unsent(d) ? '' : WAITING[kindOf(d)], body: '<span class="sr">Opens the full message.</span>',
      // The message may be cut to two lines here (app.css), so it is not a tab stop of its own.
      foot: notice.replace(' tabindex="0">', '>'),
    // A decision whose file can't be shown is named, so the job opens at it.
    }, (job.pending ?? []).includes(d) ? ` data-decision="${esc(d.decisionID)}"` : ''))],
    ['Answer saved, not picked up yet', 'needs-resume', resume.map(({ job, entry }) => line(job, entry, kindOf(entry), { status: chip(delivery(job, entry).label, 'warn'), next: decided(entry) }))],
    ['Recently answered', 'needs-answered', answered.map(({ job, entry }) => {
      const state = delivery(job, entry);
      return line(job, entry, kindOf(entry), { status: chip(state.label, state.tone), next: decided(entry) });
    })],
  ];
  const [main, stopped, blocked, saved, recent] = groups.map(([, , list]) => list);
  const group = (title, list) => (list.length ? `<h2 class="section">${title}</h2>${cards(list)}` : '');

  const shown = cant.map((item) => item.notice).join('');
  const refused = view.jobs.flatMap((job) => refusals(job, shown).map((why) => `<p class="why" role="alert">${esc(`${titleOf(job)}: ${why}`)}</p>`)).join('');
  const lead = count ? `<p class="lead">${count} ${count === 1 ? 'thing is' : 'things are'} waiting for you. Longest waiting first.</p>` : '';
  const onBoard = prefs.needsView === 'board';
  let html = `<header class="view-head"><div class="title-row page-title stick"><h1 tabindex="-1" id="view-title">Needs you</h1>${viewSwitch(prefs.needsView, 'needsView', narrow)}</div>${lead}</header>${refused}`;
  if (!view.jobs.length) return `${html}<div class="empty"><h2>This project has no jobs yet</h2><p>Jobs appear here as soon as one is started from your agent.</p></div>`;
  // On the board the first column says it, so it isn't said twice.
  if (onBoard) {
    return `${html}${board('Board of what needs you.', groups.filter(([, , list], i) => !i || list.length)
      .map(([name, key, list]) => ({ name, keys: [key], folded: isFolded(prefs, [key]), list, noun: 'item', none: 'Nothing is waiting for you' })))}`;
  }
  if (!count) html += `<div class="empty"><h2>You’re all caught up</h2><p>This page updates by itself when a job needs you.</p></div>`;
  // The same two-line cards as the Jobs list.
  html += '<div class="lanes">';
  if (main.length) html += cards(main);
  html += group('Stuck', stopped) + group('Answer saved, not picked up yet', saved) + group('Can’t answer yet', blocked) + group('Recently answered', recent);
  return `${html}</div>`;
}
