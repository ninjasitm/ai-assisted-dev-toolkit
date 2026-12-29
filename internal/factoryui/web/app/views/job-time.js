// Where one job's time went: its steps, reviews and, where the OpenCode plugin saw them, its sessions.
import { esc, button, chip, lensName, plural } from '../ui.js';
import { icon } from '../icons.js';
import { RANGES, shortDate, duration, median, stack } from './charts.js';
import { BLOCKS, YOURS, STEPS, words, reader, total, values, byKey, modelOf, tokenWords, costWords, against } from './report.js';

// ---------- One job's time, from the same rows ----------

// Stage rows cover only the two periods read, so earlier steps fall into "not recorded".
export function jobTime(report, index) {
  const own = report.rows.filter((r) => r[3] === index);
  const stages = own.filter((r) => r[1] === 'stage');
  const you = total(stages.filter((r) => YOURS.includes(r[2])));
  const agent = total(stages) - you;
  const lead = own.find((r) => r[1] === 'lead')?.[4] ?? null;
  return { own, stages, you, agent, lead, rest: lead === null ? 0 : Math.max(0, lead - you - agent) };
}
export const SPLIT = [['yours', 'Waited for you', 'you'], ['agent', 'Agent time', 'agent'], ['unknown', 'Not recorded', 'rest']];
export function splitBar(t, max) {
  return `<svg class="row-bar" height="24" aria-hidden="true" focusable="false">${stack(SPLIT.map(([kind, , name]) => [`seg ${kind}`, max ? (100 * t[name]) / max : 0]), 3, 18)}</svg>`;
}
export const splitWords = (t) => SPLIT.filter(([, , name]) => t[name]).map(([, label, name]) => `${duration(t[name])} ${label.toLowerCase()}`).join(' · ');

// The one line near the top of the job's page that leads down to the section.
export function timeLink({ report }, id) {
  const index = report.jobs.findIndex((j) => j.id === id);
  const lead = index < 0 ? null : jobTime(report, index).lead;
  return `<p>${button(`${lead === null ? '' : `${duration(lead)} from start to merge. `}See where the time went`, 'data-action="to-time" data-focus="to-time"', 'link')}</p>`;
}

// The section a job's page includes when it is opened from Analytics. It shows time only.
export function timeSection({ report, range }, id) {
  const index = report?.enabled ? report.jobs.findIndex((j) => j.id === id) : -1;
  if (index < 0) return '<section class="went" tabindex="-1" data-time><h3>Where the time went</h3><p class="quiet">No times recorded for this job in these dates.</p></section>';
  const data = reader(report, RANGES[range] ? range : 'week');
  const t = jobTime(report, index);
  const typical = median(values(data.now('lead')));
  const order = Object.keys(STEPS);
  const steps = [...byKey(t.stages)].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  const most = Math.max(0, ...steps.map(([, list]) => total(list)));
  const stepItems = steps.map(([key, list]) => {
    const spent = total(list);
    const usual = median(values(data.now('stage').filter((r) => r[2] === key)));
    const visits = [...list].sort((a, b) => a[0].localeCompare(b[0])).map((r) => `${shortDate(r[0])}: ${duration(r[4])}`);
    return `<li class="step" ${spent === most ? 'data-longest' : ''}>
      <p class="chips"><strong>${esc(STEPS[key] ?? words(key))}</strong>${chip(YOURS.includes(key) ? 'Waited for you' : 'Agent time', YOURS.includes(key) ? 'need' : 'info')}${spent === most ? chip('Longest step', 'warn') : ''}</p>
      <svg class="row-bar" height="14" aria-hidden="true" focusable="false"><rect class="track" x="0" y="1" width="100%" height="12"/><rect class="seg ${YOURS.includes(key) ? 'yours' : 'agent'}" x="0" y="1" width="${(100 * spent) / (most || 1)}%" height="12"/></svg>
      <p><strong>${duration(spent)}</strong>${usual ? ` <span class="quiet">${against(list.length > 1 ? Math.max(...values(list)) : spent, usual)} (${duration(usual)})</span>` : ''}</p>
      ${list.length > 1 ? `<p class="quiet">${list.length} visits. ${visits.join(' · ')}</p>` : ''}</li>`;
  }).join('');
  const count = (metric) => [...byKey(t.own.filter((r) => r[1] === metric))];
  const lines = (items, empty) => (items.length ? `<ul class="passed">${items.map((s) => `<li>${icon('right')}<span>${esc(s)}</span></li>`).join('')}</ul>` : `<p class="quiet">${empty}</p>`);
  const reviews = new Map();
  for (const r of t.own.filter((row) => row[1] === 'review')) {
    const [lens, verdict] = r[2].split(':');
    const e = reviews.get(lens) ?? { PASS: 0, CHANGES: 0 };
    e[verdict] += r[4];
    reviews.set(lens, e);
  }
  const rounds = total(t.own.filter((r) => r[1] === 'round'));
  const blocked = count('blocked').map(([reason, list]) => `${BLOCKS[reason] ?? words(reason)}: ${plural(total(list), 'attempt')}`);
  const usage = [...byKey(t.own.filter((r) => r[1] === 'tokens').map((r) => [r[0], r[1], modelOf(r[2]), r[3], r[4], r[2]]))];
  const spent = usage.map(([model, list]) => `${model}: ${tokenWords(list.map((r) => [r[0], r[1], r[5], r[3], r[4]]))} · ${costWords(t.own.filter((r) => r[1] === 'cost' && r[2] === model), t.own.filter((r) => r[1] === 'unpriced' && r[2] === model))}`);
  const measured = total(t.own.filter((r) => r[1] === 'context' && r[2] === 'steps'));
  const near = total(t.own.filter((r) => r[1] === 'context' && r[2] === 'near'));
  const watched = report.sources.pluginDays.some(Boolean);
  const plugin = (content, none) => (watched ? content || `<p class="quiet">${none}</p>` : '<p class="quiet">No plugin data for these dates. That isn’t the same as none.</p>');
  return `<section class="went" tabindex="-1" data-time><h3>Where the time went</h3>
    ${t.lead === null ? '<p>No start-to-merge time recorded in these dates.</p>' : `<p class="figure"><strong>${duration(t.lead)}</strong> from start to merge <span class="change">${against(t.lead, typical)}</span></p>
    ${splitBar(t, Math.max(t.lead, t.you + t.agent))}<p>${splitWords(t)}</p>`}
    ${steps.length ? `<ol class="step-list">${stepItems}</ol>` : '<p class="quiet">No step times recorded in these dates.</p>'}
    <p class="quiet">Only steps finished in this period or the one before are included.</p>
    <h4>Review rounds</h4>
    <p>${rounds ? plural(rounds, 'round') : 'None recorded.'}</p>
    ${lines([...reviews].map(([lens, v]) => `${lensName(lens)} review: passed ${v.PASS}, asked for changes ${v.CHANGES}`), '')}
    <h4>Blocked actions</h4>
    ${plugin(blocked.length ? lines(blocked, '') : '', 'None seen on the days the OpenCode plugin was watching.')}
    <h4>Tokens and estimated cost</h4>
    <p class="explain">OpenCode’s estimate, not your bill.</p>
    ${plugin(spent.length ? lines(spent, '') : '', 'No token data for this job.')}
    <h4>How full sessions got</h4>
    ${plugin(measured ? `<p>${near} of ${plural(measured, 'step')} near the model’s limit.</p>` : '', 'No session data for this job.')}
  </section>`;
}

// An archived job has no page, so only its times can be shown.
export function archivedSheet(ctx, id, titles) {
  const job = ctx.report.jobs.find((j) => j.id === id);
  return `<h2 id="panel-title" tabindex="-1">${esc(titles.name(job))}</h2><p class="chips">${chip('Archived')}</p>
    <p>Pages of archived jobs aren’t kept here.</p>${timeSection(ctx, id)}`;
}
