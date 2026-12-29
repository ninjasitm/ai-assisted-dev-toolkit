// Reading the report's rows, and putting what they say into words. Shared by the Analytics page and a job's time section.
import { STAGES, plural } from '../ui.js';
import { windows } from './charts.js';

// The engine's names (rowKeys in its report); anything else never reaches the page.
export const ROUTES = { full_feature: 'Full features', adjustment: 'Adjustments', plan_only: 'Plans only', other: 'Other' };
export const BLOCKS = {
  spec_unconfirmed: 'Spec not confirmed yet', plan_unconfirmed: 'Plan not confirmed yet', outcome_unconfirmed: 'Outcome not confirmed yet',
  approval_missing: 'Not approved yet', verification_required: 'Checks not run yet', documentation_required: 'Documentation missing',
  job_stopped: 'The job is stopped', approach_unreviewed: 'Approach not reviewed yet', reviews_missing: 'Reviews missing',
  direct_publish: 'Push or merge outside the workflow', protected_file: 'Change to a protected file', other: 'Another reason',
};
export const REWORK = { repair: 'Fixing what was built', plan_change: 'The Plan changed', spec_change: 'The Spec changed', intent_change: 'What you wanted changed' };
// Time in a step, named by what was going on. These steps are a job waiting for a person; the rest are the agent's work.
export const YOURS = ['awaiting-spec', 'awaiting-plan', 'awaiting-human', 'needs-human'];
export const STEPS = { ...STAGES, 'awaiting-spec': 'Spec waited for you', 'awaiting-plan': 'Plan waited for you', 'awaiting-human': 'Finished work waited for your approval', 'needs-human': 'Stopped, waited for you' };
export const words = (code) => { const s = String(code).replace(/[_-]+/g, ' '); return s.charAt(0).toUpperCase() + s.slice(1); };

// ---------- Reading the rows ----------

export function reader(report, range) {
  const at = windows(range, report.end);
  // Today isn't over, so it is never compared.
  const compare = report.end < report.today && report.rows.some((r) => r[0] >= at.beforeFrom && r[0] <= at.beforeTo);
  const pick = (metric, from, to) => report.rows.filter((r) => r[1] === metric && r[0] >= from && r[0] <= to);
  return {
    at, compare,
    now: (metric) => pick(metric, at.from, at.to),
    before: (metric) => (compare ? pick(metric, at.beforeFrom, at.beforeTo) : []),
    pick,
  };
}
export const total = (list) => list.reduce((sum, r) => sum + r[4], 0);
export const values = (list) => list.map((r) => r[4]);
export const byKey = (list) => list.reduce((map, r) => map.set(r[2], [...(map.get(r[2]) ?? []), r]), new Map());
export const jobCount = (list) => new Set(list.map((r) => r[3])).size;

export const count = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
export const money = (n) => (n > 0 && n < 0.005 ? 'under $0.01' : `$${n.toFixed(2)}`);
const TOKENS = { input: 'read', output: 'written', cache_read: 'reused', cache_write: 'saved for reuse' };
export const modelOf = (key) => key.slice(0, key.lastIndexOf(':'));
export const tokenWords = (list) => Object.entries(TOKENS).map(([kind, word]) => { const n = total(list.filter((r) => r[2].endsWith(`:${kind}`))); return n ? `${count(n)} ${word}` : ''; }).filter(Boolean).join(' · ');
// Cost is only what OpenCode reported; a step that reported 0 may simply be unknown.
export function costWords(costs, unpriced) {
  const n = total(unpriced);
  if (!costs.length) return 'Cost not reported';
  return `${money(total(costs))}${n ? ` · cost not reported for ${plural(n, 'step')}` : ''}`;
}

// How one time stands against the typical one.
export function against(value, typical) {
  if (!typical) return '';
  const times = value / typical;
  if (times >= 1.5) return `${times >= 10 ? Math.round(times) : Math.round(times * 10) / 10} times the typical`;
  return times <= 0.67 ? 'quicker than typical' : 'about typical';
}
