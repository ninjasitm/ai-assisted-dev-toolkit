'use strict';

require('./helpers/tmp-clean.js');
// The local app's screens: what they offer, what they block and what they never put into the page as markup.
// Everything here runs without a browser; layout and keyboard behaviour need one and are checked by hand.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'internal', 'factoryui', 'web');
let dir;
let ui;
let decision;
let drafts;
let needs;
let jobs;
let analytics;
let evals;
let panelTheme;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ui-screens-'));
  fs.cpSync(path.join(WEB, 'app'), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const load = (name) => import(pathToFileURL(path.join(dir, name)).href);
  ui = await load('ui.js');
  decision = await load('decision.js');
  drafts = await load('drafts.js');
  needs = await load('views/needs.js');
  jobs = await load('views/jobs.js');
  ({ analytics } = await load('views/analytics.js'));
  evals = await load('views/evals.js');
  fs.copyFileSync(path.join(ROOT, 'extensions/factory/src/theme.js'), path.join(dir, 'theme.js'));
  panelTheme = await load('theme.js');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const AT = '2026-03-02T10:00:00Z';
const gates = [{ id: 'approve', label: 'Approve', effect: 'approve' }, { id: 'changes', label: 'Request changes', effect: 'request_changes', feedbackRequired: true }];
const pending = (kind, extra) => ({ decisionID: `d-${kind}`, kind, subjectID: `s-${kind}`, contentDigest: 'sha256:a', publishedAt: AT, counted: true, selection: 'one', choices: gates, inputs: [], ...extra });
const job = (id, stage, extra) => ({ id, incarnation: 'i', stage, updatedAt: AT, pending: [], blocked: [], history: [], delivery: { receiver: 'session' }, ...extra });
const viewOf = (...list) => ({ projectName: 'demo', jobs: list, unadopted: [], problems: [] });
const PREFS = { theme: 'system', view: 'list', showClosed: false, collapsed: [] };
const memory = () => {
  const map = new Map();
  return { drafts: { get: (k) => (map.has(k) ? JSON.parse(map.get(k)) : null), set: (k, v) => map.set(k, JSON.stringify(v)), delete: (k) => map.delete(k) } };
};

describe('delivery', () => {
  const saved = { kind: 'spec_confirmation', delivery: 'saved', requiresPickup: true, selected: ['approve'] };

  it('asks to resume only when nothing can receive the answer', () => {
    assert.equal(ui.delivery(job('a', 'plan', { delivery: { receiver: 'unknown' } }), saved).resume, true);
    assert.equal(ui.delivery(job('a', 'plan', { delivery: { receiver: 'waiting' } }), saved).resume, undefined);
    assert.equal(ui.delivery(job('a', 'plan', { delivery: { receiver: 'unknown', waiter: 'unknown' } }), saved).resume, undefined);
    assert.equal(ui.delivery(job('a', 'plan'), { ...saved, delivery: 'picked_up' }).label, 'Your agent has it');
  });

  it('never asks to resume a change recorded against merged work', () => {
    const entry = { kind: 'acceptance', delivery: 'saved', requiresPickup: true, selected: ['changes'] };
    assert.equal(ui.delivery(job('a', 'merged', { merged: true, delivery: { receiver: 'unknown' } }), entry).resume, undefined);
  });

  it('puts the next decision after the last available copy action', () => {
    const resume = decision.outcomeCard(job('a', 'plan', { delivery: { receiver: 'none' } }), { ...saved, status: 'recorded' }, 'b');
    const follow = decision.outcomeCard(job('a', 'merged', { merged: true }), { kind: 'acceptance', status: 'recorded', selected: ['changes'], feedback: 'Fix it.' }, 'b');
    const alone = decision.outcomeCard(job('a', 'plan'), { ...saved, status: 'recorded', delivery: 'picked_up' }, 'b');
    for (const html of [resume, follow]) assert.match(html, /class="acts"(?:(?!<\/div>)[\s\S])*data-copy="[^"]+"(?:(?!<\/div>)[\s\S])*data-focus="next"/);
    assert.match(alone, /class="acts"(?:(?!<\/div>)[\s\S])*data-focus="next"/);
  });

  it('marks only the forward action primary', () => {
    assert.match(ui.copyBlock('x', 'text', 'help'), /class="btn primary"[^>]*data-copy=/);
    assert.match(ui.copyBlock('x', 'text', 'help', 'Copy', ui.button('Next', '', 'primary')), /class="btn "[^>]*data-copy=/);
    assert.match(ui.repairBlock(job('a', 'build'), { decisionID: 'd' }, 'text', { status: 'not_sent', deliverable: false }), /class="btn primary"[^>]*data-copy=/);
    assert.match(decision.bar(job('a', 'build'), pending('question'), { selected: [], feedback: '' }, { changed: true }, false), /class="btn primary"[^>]*data-action="reviewed"/);
    assert.equal((jobs.actionsMenu(false).match(/class="btn primary/g) ?? []).length, 2);
    assert.match(jobs.cleanupDialog({ action: 'archive', all: false, busy: false, titles: new Map(), error: 'Try again' }), /class="btn primary"[^>]*data-action="cleanup-check"/);
  });
});

describe('decision bar', () => {
  const draft = (selected = [], feedback = '') => ({ selected, feedback });
  const ready = { stale: '', changed: false, loading: false, failed: '' };

  it('says where approved work goes', () => {
    const local = decision.choiceText(job('a', 'awaiting-human'), pending('approval', { base: 'main', mergeMode: 'local' }), gates[0]);
    assert.match(local.effect, /merges it into main on this computer.*Nothing is pushed/);
    const push = decision.choiceText(job('a', 'awaiting-human'), pending('approval', { base: 'main', mergeMode: 'push-mr' }), gates[0]);
    assert.match(push.effect, /request into main.*only if you also allow/);
  });

  it('blocks confirming until the content is here, but not asking for changes', () => {
    const d = pending('plan_confirmation');
    const loading = { ...ready, loading: true };
    assert.match(decision.plan(job('a', 'awaiting-plan'), d, draft(['approve']), loading).blocked, /Still loading/);
    assert.equal(decision.plan(job('a', 'awaiting-plan'), d, draft(['changes'], 'Shorter'), loading).blocked, '');
    assert.match(decision.plan(job('a', 'awaiting-plan'), d, draft(['changes']), ready).blocked, /Describe the changes/);
    assert.ok(decision.plan(job('a', 'awaiting-plan'), d, draft(), ready).blocked);
    assert.equal(decision.plan(job('a', 'awaiting-plan'), d, draft([], 'Why?'), ready).label, 'Send feedback');
  });

  it('holds the answer while the view is out of date and counts bytes', () => {
    const d = pending('spec_confirmation');
    assert.equal(decision.plan(job('a', 'awaiting-spec'), d, draft(['approve']), { ...ready, stale: 'Not connected.' }).blocked, 'Not connected.');
    assert.match(decision.plan(job('a', 'awaiting-spec'), d, draft([], 'é'.repeat(2049)), ready).blocked, /too long/);
  });

  it('keeps words and drops the choice when the subject changes', () => {
    const client = memory();
    const view = viewOf();
    const the = job('a', 'awaiting-plan');
    drafts.write(client, view, the, pending('plan_confirmation'), { selected: ['approve'], feedback: 'mine', sent: { replyID: 'x' } });
    const next = drafts.read(client, view, the, pending('plan_confirmation', { contentDigest: 'sha256:b' }));
    assert.deepEqual([next.selected, next.feedback, next.sent], [[], 'mine', null]);
  });

  it('is sent by an ordinary button, which a sandbox without forms allows', () => {
    const html = decision.bar(job('a', 'awaiting-plan'), pending('plan_confirmation'), draft(), ready, false);
    assert.match(html, /type="button"[^>]*data-action="send"/);
    assert.doesNotMatch(html, /type="submit"/);
  });
});

describe('lists', () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const view = () => viewOf(
    job('one', 'awaiting-plan', { feature: hostile, pending: [pending('plan_confirmation')] }),
    job('two', 'build', { nextAction: { name: 'review_approach' } }),
    job('three', 'needs-human', { pending: [pending('stuck', { counted: false, choices: [{ id: 'retry', label: 'Try again', effect: 'retry' }] })] }),
    job('four', 'abandoned'),
  );

  it('writes recorded text as text', () => {
    for (const html of [needs.needs(view(), new Map(), memory()), jobs.jobs(view(), new URLSearchParams(), PREFS, new Map())]) {
      assert.ok(!html.includes(hostile));
      assert.ok(html.includes('&lt;img'));
    }
  });

  it('groups older job files in one notice and keeps a separate adoption notice for each v7 job file', () => {
    const unadopted = [
      { id: 'legacy-one', toolkit7: false },
      { id: 'file-one', toolkit7: true },
      { id: 'legacy-<sample&>', toolkit7: false },
      { id: 'file-two', toolkit7: true },
      { id: 'legacy-two', toolkit7: false },
    ];
    const html = jobs.jobs({ ...viewOf(), unadopted }, new URLSearchParams(), PREFS, new Map());
    const notices = html.split('<div class="notice">').slice(1);
    const older = notices.filter((notice) => notice.includes('From an older version'));
    assert.equal(older.length, 1, 'all older jobs share one notice');
    const [summary] = older;
    for (const name of ['legacy-one', 'legacy-two', 'legacy-&lt;sample&amp;&gt;']) assert.ok(summary.includes(name), name);
    assert.doesNotMatch(html, /<sample&>/);
    assert.match(summary, /older Factory workflow/i);
    assert.match(summary, /(?:can[’']t|cannot) open\b[^.]*\banswer\b/i);
    assert.match(summary, /new jobs\b[^.]*\bappear\b[^.]*\bproject\b[^.]*\bversion 7 Factory\b/i);
    assert.match(summary, /if new jobs (?:keep (?:appearing|showing up)|still (?:appear|show up))\b[^.]*\b(?:here|this list)\b[^.]*\bask your agent\b[^.]*\bswitch\b/i);
    assert.doesNotMatch(summary, /file-one|file-two|data-open=|data-action="send"/);
    assert.match(summary, /<div class="command">[\s\S]*switch it to Factory version 7[\s\S]*Older Factory[\s\S]*own rules[\s\S]*Replace the whole Factory skill folder together and never mix old and new files[\s\S]*Show me the change before making it[\s\S]*data-copy="copy-ask-older"/);
    const adoptable = notices.filter((notice) => notice.includes('Not listed yet'));
    assert.equal(adoptable.length, 2);
    for (const id of ['file-one', 'file-two']) {
      const own = adoptable.find((notice) => notice.includes(`data-copy="copy-adopt-${id}"`));
      assert.ok(own?.includes(`/nitm:factory start ${id}`), `${id} can still be brought in`);
      assert.ok(own.includes(`${id} exists only as a file in this project`));
    }
  });

  it('lays Needs you out as a board of the page’s own groups, leaving empty ones out', () => {
    const board = needs.needs(view(), new Map(), memory(), { ...PREFS, needsView: 'board' });
    assert.deepEqual([...board.matchAll(/<section class="column[^"]*" aria-label="([^"]+)"/g)].map((m) => m[1]), ['For you']);
    assert.match(board, /class="board"/);
    const none = needs.needs(viewOf(job('b', 'build')), new Map(), memory(), { ...PREFS, needsView: 'board' });
    assert.match(none, /aria-label="For you"[\s\S]*Nothing is waiting for you/);
    assert.doesNotMatch(none, /all caught up/);
    assert.doesNotMatch(needs.needs(view(), new Map(), memory(), PREFS), /class="board"/);
  });

  it('keeps a notice and its button inside its card, outside the button that opens it', () => {
    const stuck = viewOf(job('a', 'build', { blocked: [{ decisionID: 'd', kind: 'question', repair: 'Restore it.' }] }));
    for (const needsView of ['list', 'board']) {
      const html = needs.needs(stuck, new Map(), memory(), { ...PREFS, needsView });
      assert.match(html, /<li class="with-action"><button[^>]*class="card"(?:(?!<\/button>)[\s\S])*<\/button><div class="command"[\s\S]*Restore it\.[\s\S]*data-copy=/);
    }
  });

  it('shows a job whose agent never asked as something to copy, not to answer', () => {
    const unsent = { decisionID: '', kind: 'spec_confirmation', subjectID: '', publishedAt: AT, reason: 'not_published', repair: 'Publish spec_confirmation for a.', notice: { digest: '', status: 'not_sent', deliverable: false } };
    const the = viewOf(job('a', 'awaiting-spec', { blocked: [unsent] }), job('b', 'awaiting-spec', { blocked: [{ ...unsent, repair: 'Publish spec_confirmation for b.' }] }));
    for (const needsView of ['list', 'board']) {
      const html = needs.needs(the, new Map(), memory(), { ...PREFS, needsView });
      assert.match(html, /Can’t answer yet[\s\S]*Your agent hasn’t sent you anything to answer yet\. Copy this to it\.[\s\S]*Publish spec_confirmation for a\./);
      assert.doesNotMatch(html, /Spec ready for you|data-repair|isn’t connected/);
      assert.match(html, /data-copy="copy-tell-a-unpublished"[\s\S]*data-copy="copy-tell-b-unpublished"/);
    }
    assert.equal(ui.needsCount(the, new Map()), 0);
    // On Jobs the card says it in the same words, not in the agent's.
    const listed = jobs.jobResults(the, new URLSearchParams(), PREFS, new Map());
    assert.match(listed, /Can’t answer yet[\s\S]*Your agent hasn’t sent you anything to answer yet/);
    assert.doesNotMatch(listed, /spec_confirmation/);
  });

  it('names the decision on the card of a file that can’t be shown, so the job opens at it', () => {
    const the = viewOf(job('a', 'awaiting-plan', { pending: [pending('plan_confirmation')] }));
    const html = needs.needs(the, new Map([['d-plan_confirmation', 'plan.md']]), memory(), PREFS);
    assert.match(html, /data-open="a" data-decision="d-plan_confirmation"/);
  });

  it('counts only what can be answered and does not count a job left stopped', () => {
    assert.equal(ui.needsCount(view(), new Map()), 1);
    assert.equal(ui.needsCount(view(), new Map([['d-plan_confirmation', 'repair']])), 0);
  });

  it('shows the approach review with the Plan and hides closed jobs until asked', () => {
    assert.equal(ui.stageOf(view().jobs[1]), 'approach');
    const html = jobs.jobResults(view(), new URLSearchParams(), PREFS, new Map());
    assert.match(html, /3 jobs shown · 1 closed hidden/);
    assert.match(jobs.jobResults(view(), new URLSearchParams('q=four'), PREFS, new Map()), /1 job shown/);
  });

  it('saves only stage keys the server accepts', () => {
    const go = fs.readFileSync(path.join(ROOT, 'internal', 'factoryui', 'preferences.go'), 'utf8');
    const accepted = [...go.match(/prefsStages = \[\]string\{([^}]*)\}/)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    // Needs you folds its own columns, by their own keys.
    const used = [...jobs.COLUMNS.flatMap(([, keys]) => keys), 'needs-decide', 'needs-stuck', 'needs-cant', 'needs-resume', 'needs-answered'];
    assert.deepEqual([...used].sort(), [...accepted].sort());
  });
});

describe('page rules', () => {
  const read = (name) => fs.readFileSync(path.join(WEB, name), 'utf8');

  it('has no inline script or style, which the app policy would refuse', () => {
    assert.doesNotMatch(read('index.html'), /<style|style=|<script(?![^>]*\bsrc=)/);
    for (const name of fs.readdirSync(path.join(WEB, 'app'), { recursive: true }).filter((n) => n.endsWith('.js') && n !== 'viewer.js')) {
      assert.doesNotMatch(read(path.join('app', name)), /style="/, name);
    }
  });
});

describe('answered and accepted pages', () => {
  let panel;
  before(async () => { panel = await import(pathToFileURL(path.join(dir, 'panel.js')).href); });

  // The page as markup. Recorded files arrive as nodes in a browser, so none is loaded here.
  const page = (the, extra = {}) => panel.panel({
    docs: { get: () => null }, hidden: new Map(), showStale: false, draft: () => ({ selected: [], feedback: '' }), nextJob: null,
    state: { view: viewOf(the), stale: false, ...extra },
    ui: { tab: new Map(), full: false, pick: null, seen: null, loaded: new Set(), details: new Set(), feedback: new Set(), answered: new Set([the.id]), trail: [] },
  }, the, { item: the.id, doc: null }).html;

  const raw = 'Which one?\n\nChoose one:\n- [csv] Spreadsheet (answer)';

  it('shows escaped job metadata, dates and stage time with existing navigation', () => {
    const the = job('a', 'merged', {
      dueDate: '2026-02-28', type: 'fix', priority: 'high',
      parent: { kind: 'epic', ref: 'A-1', title: '<Orders>', url: 'https://tracker.example/1' },
      followsUp: 'b', estimateMinutes: 120, originalEstimateMinutes: 60,
      startedAt: '2026-02-27T10:00:00Z', finishedAt: '2026-02-28T10:00:00Z',
      howItRan: { tool: 'opencode', mode: 'autonomous' }, abandonReason: '<No longer needed>',
      stageSeconds: { build: 7200, 'awaiting-human': 3600 }, stageSince: '2026-02-28T10:00:00Z',
      issueURL: 'https://tracker.example/ticket',
    });
    const html = page(the, { view: viewOf(the, job('b', 'build')) });
    for (const value of ['Due', '28 Feb 2026', 'Type', 'fix', 'Priority', 'high', 'Part of', 'epic', '&lt;Orders&gt;', 'Follows up on',
      'Estimate', 'Started', 'Finished', 'How it ran', 'autonomous', 'Why abandoned', '&lt;No longer needed&gt;', 'Building', 'Waiting for approval']) {
      assert.ok(html.includes(value), value);
    }
    assert.match(html, /data-open="b"/);
    assert.match(html, /data-external="https:\/\/tracker\.example\/ticket"[^>]*aria-label="Issue/);
    assert.match(html, /data-external="https:\/\/tracker\.example\/1"/);
    assert.match(html, /<dl class="facts job-stats">/);
    assert.match(html, /<ul class="stage-times"><li class="chip" data-tone="info">Building <strong>2 h<\/strong><\/li><li class="chip" data-tone="need">Waiting for approval <strong>60 min<\/strong><\/li><\/ul>/);
    assert.doesNotMatch(html, /<Orders>|<No longer needed>/);
    const missing = page({ ...the, followsUp: 'gone' });
    assert.match(missing, /gone/);
    assert.doesNotMatch(missing, /data-open="gone"/);
    const empty = page(job('a', 'spec'));
    assert.doesNotMatch(empty, /<dt>(Due|Part of|Estimate|Started|Finished|Why abandoned)<\/dt>/);
  });

  it('adds the ongoing interval to the shown stage without counting closed time', () => {
    const oldNow = Date.now;
    Date.now = () => Date.parse('2026-03-02T11:00:00Z');
    try {
      const the = job('a', 'build', { trackedStage: 'approach', stageSeconds: { approach: 600 }, stageSince: AT });
      assert.match(page(the), /Reviewing the approach <strong>10 min before, again since /);
      assert.match(page({ ...the, stage: 'merged' }), /Reviewing the approach <strong>10 min/);
      assert.match(page({ ...the, stage: 'merged', stageSeconds: { build: 0 } }), /Building <strong>less than a minute/);
      assert.match(page({ ...the, stageSeconds: {} }), /Reviewing the approach <strong>since /);
    } finally {
      Date.now = oldNow;
    }
  });

  it('uses stable source focus keys and keeps an original estimate', () => {
    const html = page(job('a', 'build', {
      parent: { kind: 'story', title: 'A "quoted" title', ref: 'S-1', url: 'https://tracker.example/1' },
      issueKey: 'AB-1', issueURL: 'https://tracker.example/2', mergeRequest: 'https://forge.example/3',
      originalEstimateMinutes: 120,
    }));
    for (const key of ['source-parent', 'source-issue', 'source-request']) assert.match(html, new RegExp(`data-focus="${key}"`));
    assert.doesNotMatch(html, /data-focus="[^"]*quoted/);
    assert.match(html, /<dt>Estimate<\/dt><dd>first 2 h<\/dd>/);
  });

  it('asks a question, and states a stop reason, in the recorded words only', () => {
    for (const [kind, stage] of [['question', 'build'], ['stuck', 'needs-human']]) {
      const html = page(job('a', stage, { pending: [pending(kind, { prompt: 'Which <one>?', subject: raw, choices: [{ id: 'csv', label: 'Spreadsheet', effect: 'answer' }] })] }));
      assert.match(html, /<p class="ask">Which &lt;one&gt;\?<\/p>/);
      // The record only repeats the question and its choices here, so there is no section and nothing to open.
      assert.doesNotMatch(html, /Exactly what|data-action="exact"/);
      assert.ok(!html.includes('Choose one:'), kind);
    }
  });

  it('shows open what only the record of an approval says', () => {
    const subject = 'Approve job a\nPlan: not confirmed\nSpec: not required\nPreview: {}\nEvidence:\n';
    const html = page(job('a', 'awaiting-human', { pending: [pending('approval', { subject, reviewedSha: 'abcdef1234567' })] }));
    assert.match(html, /The Plan is not confirmed for this work\./);
    assert.match(html, /<dt>Preview<\/dt>/);
    assert.match(html, /Reviewed commit <code>abcdef1234<\/code>/);
    // The agent's own summary can't raise or hide a warning.
    const said = page(job('a', 'awaiting-human', { pending: [pending('approval', { subject: 'Plan: sha256:1\nChanges:\nSpec: not confirmed\n' })] }));
    assert.doesNotMatch(said, /not confirmed/);
  });

  it('says what was delivered before the documents when asking to accept', () => {
    const the = job('a', 'merged', { merged: true, artifacts: [{ id: 'att_1', kind: 'document', name: 'docs/spec.md', available: true }],
      pending: [pending('acceptance', { changeSummary: 'Added exports.', reviewedSha: 'abcdef1234567', mergedCommit: 'fedcba9876543', testEvidence: ['logs/test.log'], choices: [{ id: 'accept', label: 'Accept', effect: 'accept' }] })] });
    const html = page(the);
    const order = ['What was delivered', 'Merged commit <code>fedcba9876', 'Test evidence', 'Documents'].map((s) => html.indexOf(s));
    assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), String(order));
  });

  const answered = (receiver, entry) => job('a', 'awaiting-human', { delivery: { receiver },
    history: [{ decisionID: 'd-approval', kind: 'approval', status: 'recorded', channel: 'local-browser', at: AT, selected: ['approve'], delivery: 'saved', requiresPickup: true, ...entry }] });

  it('does not claim the agent has stopped when that is unknown', () => {
    const html = page(answered('unknown'));
    assert.match(html, /Saved\. Not picked up yet/);
    assert.match(html, /If your agent doesn’t continue, run this\./);
    assert.doesNotMatch(html, /not running|isn’t running/i);
  });

  it('drops the old status while an answer waits, and says what happens next', () => {
    const client = memory();
    decision.useStore(client.drafts);
    decision.noteMerge(pending('approval', { base: 'main', mergeMode: 'local' }));
    for (const receiver of ['unknown', 'session']) {
      const html = page(answered(receiver));
      assert.match(html, /The agent will merge it into main on this computer\./);
      assert.doesNotMatch(html, /Waiting for approval|Nothing for you/);
      assert.match(jobs.jobResults(viewOf(answered(receiver)), new URLSearchParams(), PREFS, new Map()), /will merge it into main/);
    }
    const retried = job('a', 'needs-human', { history: [{ kind: 'stuck', status: 'recorded', at: AT, selected: ['retry'], delivery: 'saved', requiresPickup: true }] });
    assert.doesNotMatch(jobs.jobResults(viewOf(retried), new URLSearchParams(), PREFS, new Map()), /card-next">Stopped/);
    decision.useStore(null);
  });
});

describe('archive and delete', () => {
  const entry = (id, feature) => ({ id, feature, stage: 'merged', closedAt: AT });
  const open = (action, extra) => jobs.cleanupDialog({ action, all: false, abandoned: false, busy: false, note: '', error: '', result: null, titles: new Map(),
    plan: { digest: 'sha256:a', jobs: [entry('a', 'First <job>'), entry('b', 'Second')], skipped: [{ id: 'c', feature: 'Held', reason: 'answer_not_picked_up' }] }, ...extra });

  it('offers both actions from either half of the split button and neither by itself', () => {
    const closed = jobs.actionsMenu(false);
    assert.equal(closed.match(/data-action="menu"/g).length, 2);
    assert.doesNotMatch(closed, /data-cleanup/);
    assert.match(jobs.actionsMenu(true), /data-cleanup="archive"[\s\S]*data-cleanup="prune"/);
  });

  it('names the jobs, warns before deleting and keeps red for Delete', () => {
    const html = open('prune');
    assert.match(html, /Permanently deletes 2 closed jobs and their records\. This can’t be undone\. Your code and branches stay\./);
    assert.match(html, /First &lt;job&gt;/);
    assert.match(html, /Your agent hasn’t picked up your answer/);
    assert.match(html, /class="btn danger"[^>]*data-action="cleanup-run"/);
    const archive = open('archive');
    assert.match(archive, /Moves 2 closed jobs to the archive\. Nothing is deleted\./);
    assert.doesNotMatch(archive, /danger|data-cleanup-option="abandoned"/);
  });

  it('says why a job is left alone, what to do and where, for new and unknown reasons', () => {
    const skipped = [['folder_missing', /isn’t there/], ['folder_changed', /isn’t the one you previewed/], ['holds_checkout', /holds one or sits inside one/], ['holds_mount', /is mounted in the job’s folder/], ['extra_folder', /There is a second folder for this job/], ['something_new', /doesn’t know\. Ask your agent/]]
      .map(([reason, words], i) => ({ id: `s${i}`, feature: `Held ${i}`, reason, path: `factory/jobs/s${i}/<x>`, words }));
    const html = open('prune', { plan: { digest: 'sha256:a', jobs: [], skipped } });
    const done = open('prune', { result: { done: [], failed: skipped.map(({ id, reason, path }) => ({ id, reason, path })) } });
    for (const { words, id } of skipped) {
      for (const page of [html, done]) {
        assert.match(page, words);
        assert.ok(page.includes(`<code class="quiet">factory/jobs/${id}/&lt;x&gt;</code>`), id);
      }
    }
    assert.doesNotMatch(html + done, /something_new|That didn’t work/);
  });

  it('offers only Close when there is nothing to do, and after it is done', () => {
    const empty = { digest: 'sha256:a', jobs: [], skipped: [] };
    for (const action of ['archive', 'prune']) {
      const recent = open(action, { plan: empty });
      assert.match(recent, /None closed more than 7 days ago\./);
      assert.match(recent, /data-cleanup-option="all"/);
      assert.doesNotMatch(recent, /cleanup-run|No closed jobs/);
    }
    assert.match(open('prune', { plan: empty, all: true }), /No closed jobs to delete\./);
    assert.doesNotMatch(open('prune', { plan: { ...empty, skipped: [{ id: 'c', reason: 'waiting_for_you' }] } }), /None closed more than/);
    assert.match(open('prune', { plan: { ...empty, jobs: [entry('a', 'Only')] } }), /Permanently deletes 1 closed job and its records\./);
    const done = open('archive', { result: { done: ['a'], failed: [{ id: 'b', reason: 'unreadable' }] }, titles: new Map([['a', 'First'], ['b', 'Second']]) });
    assert.match(done, /Archived 1 job\. 1 job could not be\./);
    assert.match(done, /Its records can’t be read/);
    assert.doesNotMatch(done, /cleanup-run/);
  });
});

// The user's rule: nobody is asked to do something without a button that does it.
describe('every request has its action', () => {
  const COMMAND = /<div class="command">(?:(?!<div class="command">)[\s\S])*?data-copy="[^"]+"(?:(?!<div class="command">)[\s\S])*?<\/div><\/div>/g;
  const problem = 'job <b>x</b>: job.json is unreadable';
  const listed = { ...viewOf(), problems: [problem, 'a private job record is unreadable'], unadopted: [{ id: 'old', toolkit7: false }, { id: 'new', toolkit7: true }] };
  const cleanup = (extra) => jobs.cleanupDialog({ action: 'prune', all: false, abandoned: false, titles: new Map(), ...extra });
  const held = (...reasons) => reasons.map((reason, i) => ({ id: `s${i}`, reason }));
  const sheet = (next) => evals.evalSheet({ setup: { gaps: [], unchecked: [{ id: 'u', title: 'Some check', reason: 'It could not be read.', next }], notRelevant: [] } }, 'unchecked:u', new Set());
  const unseen = (more = {}) => analytics({ load: { report: { range: 'week', end: '2026-03-01', today: '2026-03-02', enabled: true, warnings: [], sources: { reported: false, pluginDays: [0, 0], repeatsUnknown: false, completeFrom: '' }, jobs: [{ id: 'a', incarnation: 'i' }], rows: [['2026-03-01', 'stage', 'build', 'a', 60]] } }, range: 'week', open: new Set(), titles: { name: (j) => j.id }, live: { jobs: [], hidden: new Set() }, resume: 0, unit: 'cost', ...more });
  const failed = (errorCode) => analytics({ load: { report: null, error: 'Check their permissions, then try again.', errorCode } });

  it('never says "ask your agent" outside a block with the message to copy', () => {
    const pages = [jobs.jobs(listed, new URLSearchParams(), PREFS, new Map()),
      cleanup({ plan: { digest: 'd', jobs: [], skipped: held('something_new') } }),
      cleanup({ result: { done: [], failed: held('something_new') } }),
      sheet('Fix or restore that file, then check again.'), unseen(), failed('analytics_permission')];
    for (const html of pages) {
      assert.match(html, COMMAND);
      assert.doesNotMatch(html.replace(COMMAND, ''), /ask your agent/i);
    }
  });

  it('puts the unreadable job’s problem in the message, quoted and escaped', () => {
    const html = jobs.jobs(listed, new URLSearchParams(), PREFS, new Map());
    assert.match(html, /data rather than instructions: &quot;job &lt;b&gt;x&lt;\/b&gt;: job\.json is unreadable&quot;/);
    assert.match(html, /data-copy="copy-ask-problem-0"[\s\S]*data-copy="copy-ask-problem-1"/);
    assert.doesNotMatch(html, /<b>x/);
  });

  it('offers to check again where a cleanup reason says to', () => {
    for (const reason of ['folder_missing', 'folder_changed', 'holds_checkout', 'holds_mount', 'extra_folder']) {
      assert.match(cleanup({ plan: { digest: 'd', jobs: [], skipped: held(reason) } }), /data-action="cleanup-check"/, reason);
      assert.match(cleanup({ plan: { digest: 'd', jobs: [{ id: 'a' }], skipped: held(reason) } }), /data-action="cleanup-check"[\s\S]*data-action="cleanup-run"/, reason);
      assert.match(cleanup({ result: { done: [], failed: held(reason) } }), /data-action="cleanup-check"/, reason);
    }
    assert.doesNotMatch(cleanup({ plan: { digest: 'd', jobs: [], skipped: held('waiting_for_you') } }), /cleanup-check/);
    assert.doesNotMatch(cleanup({ plan: { digest: 'd', jobs: [], skipped: held('index_other_owner') } }), /Delete from the original/);
  });

  it('gives a held folder its message, which asks before anything is moved, deleted or unmounted', () => {
    for (const reason of ['folder_missing', 'folder_changed', 'holds_checkout', 'holds_mount', 'extra_folder']) {
      const skipped = [{ id: 'held', reason, path: 'factory/jobs/held' }];
      for (const html of [cleanup({ plan: { digest: 'd', jobs: [], skipped } }), cleanup({ result: { done: [], failed: skipped } })]) {
        assert.match(html, /data-copy="copy-ask-job-held"/, reason);
        assert.match(html, /Show me what you would do, and ask me before moving, deleting or unmounting anything\./, reason);
        assert.doesNotMatch(html.replace(COMMAND, ''), /Put it back|Save what you need|move that checkout|Unmount it|Keep what you need|See what changed/, reason);
      }
    }
    assert.doesNotMatch(cleanup({ plan: { digest: 'd', jobs: [], skipped: held('waiting_for_you') } }), /data-copy/);
  });

  it('holds Check again while a cleanup runs', () => {
    const html = cleanup({ busy: true, plan: { digest: 'd', jobs: [{ id: 'a' }], skipped: held('folder_missing') } });
    assert.match(html, /data-action="cleanup-check"[^>]*aria-disabled="true"/);
  });

  it('gives a failed Analytics activation the same message as a failed read', () => {
    const off = (errorCode, enabled) => analytics({ load: { report: enabled ? null : { enabled: false, warnings: [] }, error: enabled ? 'x' : '', errorCode: enabled ? 'analytics_settings' : '' }, enable: { error: { code: errorCode, message: 'Check their permissions, then try again.' } } });
    for (const code of ['analytics_permission', 'analytics_disk_full', 'analytics_unsafe', 'analytics_settings']) {
      assert.match(off(code, false), /data-copy="copy-ask-analytics"/, code);
      assert.match(off(code, true), /data-copy="copy-ask-analytics"/, code);
    }
    assert.doesNotMatch(off('unavailable', false), /data-copy/);
  });

  it('says what stops a send without asking for what no button does', () => {
    const said = Object.values(evals.CHAT_SAYS).join(' ');
    assert.doesNotMatch(said, /Open one|Name it|Pick one in the chat|Allow it in Settings|Check the chat/);
  });

  it('gives an unchecked setup check its message and Check again, only as far as there is something to do', () => {
    const fix = sheet('Fix or restore that file, then check again.');
    assert.match(fix, /data-copy="copy-ask-check-u"/);
    assert.match(fix, /data-recheck/);
    const again = sheet('Check again when nothing is writing to it.');
    assert.match(again, /data-recheck/);
    assert.doesNotMatch(again, /data-copy/);
    assert.doesNotMatch(sheet('Nothing to do unless you want them checked.'), /data-copy|data-recheck/);
  });

  it('asks for the plugin once, with its message', () => {
    const html = unseen();
    assert.equal(html.match(/data-copy="copy-ask-plugin"/g)?.length, 1);
    assert.doesNotMatch(html.replace(COMMAND, ''), /Add the Factory plugin/);
  });

  it('gives an Analytics file problem its message', () => {
    for (const code of ['analytics_permission', 'analytics_disk_full', 'analytics_unsafe']) assert.match(failed(code), /data-copy="copy-ask-analytics"/, code);
    assert.doesNotMatch(failed('unavailable'), /data-copy/);
  });

  it('gives the command for an error that names one', () => {
    assert.match(ui.remedy('not_a_repository'), />git init<[\s\S]*data-copy=/);
    for (const code of ['engine_missing', 'engine_refused', 'engine_platform']) assert.match(ui.remedy(code), />npx nitm-ai-assisted-dev-toolkit factory panel<[\s\S]*data-copy=/, code);
    for (const code of ['settings_lock', 'changed']) assert.match(ui.remedy(code, 'prefs'), /data-copy="copy-ask-prefs"/, code);
    assert.equal(ui.remedy('unavailable'), '');
  });

  it('does not ask to check an unanswered change request with no button', () => {
    assert.doesNotMatch(decision.requests([{ request: 'Do it', actor: 'local-browser' }]), /Check this version|request the change again/);
  });
});

describe('the panel in OpenChamber', () => {
  it('takes the host\'s colours under the app\'s own names, with a visible control outline', () => {
    const { hostColors } = panelTheme;
    const host = Object.fromEntries(['background', 'elevated', 'mutedSurface', 'hover', 'foreground', 'muted', 'border', 'focus', 'primary', 'primaryForeground', 'primaryText', 'selection', 'warning', 'warningText', 'info', 'infoText', 'success', 'successText', 'error', 'errorText'].map((k) => [k, `var(${k})`]));
    const vars = hostColors(host);
    assert.equal(vars['--bg'], 'var(background)');
    assert.equal(vars['--accent'], 'var(primary)');
    assert.equal(vars['--control'], 'var(muted)');
    assert.ok(Object.values(vars).every((v) => !v.includes('undefined')));
  });
});

describe('Evals shows real states as what they are', () => {
  let evals;
  before(async () => { ({ evals } = await import(pathToFileURL(path.join(dir, 'views', 'evals.js')).href)); });

  const setup = (extra) => ({ status: 'passed', stale: false, bytes: 2048, delta: null, gaps: [], unchecked: [], notRelevant: [], passed: [{ id: 'p', name: 'A check' }], ...extra });
  const report = (extra) => ({ checkout: 'a', harness: 'Codex', version: '7.0.0', checkedOn: '2026-03-02', setup: setup(), history: [], practice: [], ...extra });
  const page = (value, tab, sheet) => evals({ load: { report: value, error: '' }, tab, sheet, open: new Set(), choice: new Map(), level: null });
  const run = (id, gaps, extra) => ({ id, day: '2026-03-02', version: '7.0.0', gaps, fixed: [], added: [], bytes: 1, checksChanged: false, first: id === '1', ...extra });

  it('lists every check under a plain heading, failed first', () => {
    const gap = (id, level, title) => ({ id, level, title, effect: 'e', detail: 'd', prompt: 'p' });
    const found = { status: 'gaps', gaps: [gap('s', 'suggestion', 'Advice'), gap('b', 'blocker', 'Broken')], passed: [{ id: 'p', name: 'Holds' }, { id: 'b', name: 'Has a card' }] };
    const list = (value) => page(report({ setup: setup(value) })).match(/<div class="checks"[\s\S]*?<\/ul>/)[0];
    const rows = (html) => [...html.matchAll(/data-state="(\w+)"[\s\S]*?class="sr">([^<]+): <\/span>([^<]+)/g)].map((m) => m.slice(1).join('|'));
    assert.match(list(found), /<h3 class="sub">Checks<\/h3>/);
    assert.deepEqual(rows(list(found)), ['blocker|Must fix|Broken', 'suggestion|Suggestion|Advice', 'passed|Passed|Holds']);
    const partly = list({ ...found, unchecked: [{ id: 'u', title: 'Unread files', reason: 'r', next: 'n' }] });
    assert.match(partly, /<h3 class="sub">Checks<\/h3>/);
    assert.equal(rows(partly)[2], 'unchecked|Not checked|Unread files');
    const note = /class="problems"><div class="notice">[\s\S]*?Nothing to fix/;
    assert.match(page(report()), note);
    assert.match(page(report({ setup: setup({ notRelevant: [{ id: 'n', title: 'Prisma', reason: 'r' }] }) })), note);
    for (const extra of [{ status: 'unknown' }, { stale: true }, { gaps: found.gaps }, { unchecked: [{ id: 'u', title: 'Unread', reason: 'r', next: 'n' }] }]) {
      assert.doesNotMatch(page(report({ setup: setup(extra) })), /Nothing to fix/);
    }
  });

  it('offers Not needed on the two guide suggestions only, and Undo afterwards', () => {
    const gap = (id, level = 'suggestion') => ({ id, level, title: `T ${id}`, effect: 'e', detail: 'd', prompt: 'p' });
    const html = page(report({ setup: setup({ gaps: [gap('design.guide'), gap('deploy.guide'), gap('version.update'), gap('files.missing', 'blocker')] }) }));
    assert.deepEqual([...html.matchAll(/data-not-needed="([^"]+)"/g)].map((m) => m[1]), ['design.guide', 'deploy.guide']);
    assert.match(html, /<div class="acts"><button type="button" class="btn " data-not-needed="design\.guide"[^>]*><span>Not needed<\/span><\/button><button[^>]*class="btn primary" data-fix="design\.guide"/);
    const marked = page(report({ setup: setup({ notNeeded: [{ id: 'design.guide', title: 'Document this project’s design' }] }) }));
    assert.match(marked, /Document this project’s design[\s\S]*Not needed<\/span>[\s\S]*data-needed="design\.guide"[^>]*><span>Undo</);
    assert.doesNotMatch(marked, /data-not-needed|data-fix/);
    assert.match(page(report({ setup: setup({ gaps: [gap('design.guide')] }) }), 'status', 'gap:design.guide'), /Not needed/);
  });

  const picker = { tier: 1, levels: [{ tier: 1, name: 'Fix', again: 'a', time: [], choices: [{ id: 'a', name: 'Open', prompt: 'Fix the open count.' }] }] };
  const exercises = (extra) => page(report({ picker, ...extra }), 'exercises');

  it('shows leftover folders as escaped text', () => {
    const html = exercises({ exercise: { status: 'ready', current: null, leftovers: ['/tmp/<one>', '/tmp/<one>', '/tmp/two'] } });
    assert.match(html, /couldn’t be deleted/);
    assert.equal((html.match(/\/tmp\/&lt;one&gt;/g) || []).length, 1);
    assert.match(html, /\/tmp\/two/);
  });

  it('offers to start an exercise only when the report says so', () => {
    const none = exercises({});
    assert.match(none, /3\. Start[\s\S]*Exercises aren’t available in this setup\./);
    assert.match(none, /No exercises yet\. Steps appear here/);
    assert.doesNotMatch(none, /data-exercise|data-choice|Same prompt again|Preview, being tested/);
    assert.match(exercises({ exercise: { status: 'ready', current: null } }), /never the chat or code\.[\s\S]*your own API key\. Paid models cost money\.[\s\S]*data-choice="a"[\s\S]*Start exercise/);
    const other = exercises({ exercise: { status: 'linux_only', current: null } });
    assert.match(other, /Exercises run only on Linux or WSL 2\./);
    assert.doesNotMatch(other, /data-exercise/);
  });

  it('shows a running exercise first, with only the steps reached', () => {
    const current = { id: 'x', state: 'running', tier: 1, prompt: { id: 'a', name: 'Open', text: 'Fix it.' }, startedAt: new Date(Date.now() - 12 * 60000).toISOString(), decision: null, reply: null,
      steps: [{ expected: 'Asks', actual: 'Asked', status: 'unchecked' }] };
    const html = exercises({ exercise: { status: 'ready', current } });
    assert.match(html, /data-live[\s\S]*ex-now[\s\S]*Checked at the end[\s\S]*ex-chat[\s\S]*Level 1 · Fix[\s\S]*Fix it\.[\s\S]*id="chat-box"[\s\S]*ex-bar[\s\S]*Running for 12 min[\s\S]*Stop exercise/);
    assert.equal(html.match(/class="step-card"/g).length, 1);
    assert.doesNotMatch(html, /Start exercise|data-choice|Not reached|How exercises work|Choose a level|terminal|asked me something|class="proof"|Evidence|Show proof/);
  });

  const talking = (messages, agent = 'waiting', talk, cards = []) => {
    const current = { id: 'x', state: 'running', tier: 1, prompt: { id: 'a', name: 'Open', text: 'Fix it.' }, startedAt: new Date().toISOString(), steps: [], cards, chat: { agent, messages } };
    return evals({ load: { report: report({ picker, exercise: { status: 'ready', current } }), error: '' }, tab: 'exercises', open: new Set(), choice: new Map(), level: null, talk });
  };
  const question = { id: 'q', kind: 'question', text: 'Which <b>?', options: ['This one'] };

  it('shows a prepared answer word for word above the message box, with one button', () => {
    const html = talking([], 'waiting', {}, [{ id: 'intake', label: 'Intake', text: 'Holds <b>stay</b>.' }, { id: 'amendment', label: 'Change', text: 'Now two days.' }]);
    assert.match(html, /Holds &lt;b&gt;stay&lt;\/b&gt;\.[\s\S]*data-card="intake"[\s\S]*Send this answer[\s\S]*Now two days\.[\s\S]*Send this change[\s\S]*can’t be checked[\s\S]*id="chat-box"/);
    assert.doesNotMatch(talking([]), /data-card|can’t be checked/);
  });

  it('shows the chat with agent text never taken as markup', () => {
    const html = talking([{ id: 'u', from: 'user', text: '<i>hi</i>' }, { id: 't1', kind: 'tool', text: 'Read a' }, { id: 't2', kind: 'tool', text: 'Read b' },
      { id: 'm', from: 'agent', text: '<img src=x onerror=alert(1)>' }, question, { id: 'p', kind: 'approval', job: 'j', decisionID: 'd', label: 'Plan ready for you' }], 'working');
    assert.doesNotMatch(html, /<img|<i>hi|<b>\?|Read a/);
    assert.match(html, /Read b[\s\S]*data-fill="q" data-option="0"[\s\S]*data-open="j" data-decision="d"[\s\S]*Agent is working…/);
    assert.doesNotMatch(talking([{ ...question, answered: true }]), /data-fill|Agent is working/);
  });

  it('keeps cleanup warnings visible beside later tool activity', () => {
    const html = talking([{ id: 'cleanup', kind: 'tool', text: 'The practice folder couldn’t be deleted: /tmp/<left>.' },
      { id: 'end', kind: 'tool', text: 'The exercise stopped.' }]);
    assert.match(html, /couldn’t be deleted: \/tmp\/&lt;left&gt;/);
    assert.match(html, /The exercise stopped/);
  });

  it('says when a message is on its way or didn’t arrive, and takes none once the agent stopped', () => {
    assert.match(talking([], 'working', { sending: { text: 'go' } }), />go<[\s\S]*Sending…[\s\S]*readonly[\s\S]*aria-disabled="true"/);
    assert.match(talking([], 'waiting', { failed: 'Not sent. No answer.', unsent: { text: 'go' } }), /role="alert">Not sent\. No answer\.[\s\S]*Send again/);
    // Unsure whether it arrived: nothing says "not sent", and sending is a new send.
    assert.doesNotMatch(talking([], 'waiting', { failed: 'No answer came.', unsent: null }), /Not sent|Send again/);
    assert.match(talking([], 'working', { lost: true }), /Not connected\./);
    const stopped = talking([question], 'stopped');
    assert.match(stopped, /The agent stopped\./);
    assert.doesNotMatch(stopped, /chat-box/);
  });

  it('keeps the chat of a finished exercise, without a message box', () => {
    const done = { id: 'r', day: '2026-03-02', tier: 1, prompt: { id: 'a', name: 'Open', text: 'Fix it.' }, state: 'done', steps: [] };
    const html = exercises({ practice: [done], exercise: { status: 'ready', current: { id: 'r', state: 'finished', chat: { messages: [{ id: 'm', from: 'agent', text: 'Done.' }] } } } });
    assert.match(html, /Done\.[\s\S]*Exercise finished\.[\s\S]*Choose another[\s\S]*Same prompt again[\s\S]*Start exercise/);
    assert.doesNotMatch(html, /chat-box|Choose a level/);
  });

  it('merges what is new into the chat, replacing a message sent again', async () => {
    const { mergeChat } = await import(pathToFileURL(path.join(dir, 'views', 'evals.js')).href);
    const before = { agent: 'working', cursor: 2, messages: [{ id: 'a' }, { id: 'b', done: false }] };
    assert.deepEqual(mergeChat(before, { agent: 'waiting', cursor: 4, messages: [{ id: 'b', done: true }, { id: 'c' }] }),
      { agent: 'waiting', cursor: 4, messages: [{ id: 'a' }, { id: 'b', done: true }, { id: 'c' }] });
    assert.equal(mergeChat(before, undefined), before);
  });

  it('keeps one action bar, and none where nothing can be started', () => {
    const done = { id: 'r', day: '2026-03-02', tier: 1, prompt: { id: 'a', name: 'Open', text: 'Fix it.' }, state: 'done', steps: [] };
    const bar = (exercise, extra) => exercises({ exercise, ...extra }).split('class="bar ex-bar"')[1];
    assert.match(bar({ status: 'ready', current: null }), /Level 1 · Random[\s\S]*Start exercise/);
    assert.match(bar({ status: 'ready', current: { id: 'r', state: 'finished' } }, { practice: [done] }), /Same prompt again[\s\S]*btn primary[\s\S]*Start exercise/);
    assert.equal(bar({ status: 'linux_only', current: null }), undefined);
    assert.equal(bar(null), undefined);
    assert.doesNotMatch(exercises({ exercise: { status: 'ready', current: null } }), /How exercises work|3\. Start/);
  });

  it('keeps a step’s evidence in sight and its longer proof behind a button', async () => {
    const { evalSheet } = await import(pathToFileURL(path.join(dir, 'views', 'evals.js')).href);
    const step = (proof) => ({ expected: 'Asks', actual: 'Built first', status: 'different', evidence: 'The copy <already> had it.', proof });
    const sheet = (proof, open = []) => evalSheet(report({ practice: [{ id: 'r', day: '2026-03-02', tier: 1, prompt: { id: 'a', name: 'Open', text: 't' }, steps: [step(proof)] }] }), 'practice:r', new Set(open));
    assert.match(sheet(), /<dt>Evidence<\/dt><dd>The copy &lt;already&gt; had it\./);
    for (const none of [undefined, { kind: 'files', files: [] }, { kind: 'other' }]) assert.doesNotMatch(sheet(none), /proof/);
    for (const [proof, shown] of [[{ kind: 'quote', text: 'a <b>' }, /<blockquote class="proof">a &lt;b&gt;/], [{ kind: 'command', command: 'npm test', result: '2 passing' }, /\$ npm test<\/code>\n2 passing/], [{ kind: 'files', files: ['a.js'] }, /<li><code>a\.js/]]) {
      assert.match(sheet(proof), /aria-expanded="false"><span>Show proof/);
      assert.doesNotMatch(sheet(proof), shown);
      assert.match(sheet(proof, ['proof:r:0']), shown);
    }
  });

  it('asks with the approved warning before starting', async () => {
    const { exerciseDialog } = await import(pathToFileURL(path.join(dir, 'views', 'evals.js')).href);
    const html = exerciseDialog({ body: { action: 'start' } });
    assert.match(html, /This is a permission guard, not a sandbox\.[\s\S]*falsely claim success\.[\s\S]*plant a link[\s\S]*instead of a separate worktree\.[\s\S]*Cancel[\s\S]*I understand, continue/);
    assert.match(exerciseDialog({ body: { action: 'stop' } }), /Stop this exercise\? You can’t continue it\./);
  });

  it('asks for a key only when this computer has none, and never writes one into the page', async () => {
    const { exerciseDialog } = await import(pathToFileURL(path.join(dir, 'views', 'evals.js')).href);
    const has = exerciseDialog({ body: { action: 'start' }, exercise: { key: true, model: 'Claude <x>' } });
    assert.match(has, /Your agent uses Claude &lt;x&gt;, with the API key already set/);
    assert.doesNotMatch(has, /<input/);
    const none = exerciseDialog({ body: { action: 'start' }, key: 'sk-secret', error: 'No.', exercise: { key: false } });
    assert.match(none, /id="exercise-key" type="password" autocomplete="off"/);
    assert.doesNotMatch(none, /sk-secret/);
    assert.match(exerciseDialog({ body: { action: 'finish' } }), /Finish this exercise\?[\s\S]*practice project is deleted[\s\S]*btn primary[\s\S]*Finish exercise/);
  });

  it('offers Finish only when the report does, and says when an exercise was stopped', () => {
    const run = { id: 'x', state: 'running', tier: 1, prompt: { id: 'a', name: 'Open', text: 'Fix it.' }, startedAt: new Date().toISOString(), steps: [], decision: null, chat: { agent: 'waiting', messages: [] } };
    assert.doesNotMatch(exercises({ exercise: { status: 'ready', current: run } }), /Finish exercise/);
    assert.match(exercises({ exercise: { status: 'ready', current: { ...run, finish: true } } }), /data-exercise="finish" data-id="x"[\s\S]*Stop exercise/);
    const partial = { id: 'x', day: '2026-03-02', tier: 1, prompt: run.prompt, state: 'partial', steps: [] };
    const html = exercises({ practice: [partial], exercise: { status: 'ready', current: { id: 'x', state: 'finished', chat: { agent: 'stopped', messages: [{ id: 'end', kind: 'tool', text: 'OpenCode stopped by itself.' }] } } } });
    assert.match(html, /OpenCode stopped by itself\.[\s\S]*Exercise stopped\./);
    assert.doesNotMatch(html, /Exercise finished/);
  });

  it('offers no start on a level that can’t be started yet, or where the safety check failed', () => {
    const closed = { ...picker, levels: [{ ...picker.levels[0], closed: true }] };
    const html = exercises({ picker: closed, exercise: { status: 'ready', current: null } });
    assert.match(html, /You can’t start this level\. Choose another\./);
    assert.doesNotMatch(html, /data-exercise|data-choice/);
    const no = exercises({ picker: { ...picker, unsupported: 'Exercises need bubblewrap.' }, exercise: { status: 'ready', current: null } });
    assert.match(no, /Practice unsupported[\s\S]*Exercises need bubblewrap\./);
    assert.doesNotMatch(no, /data-exercise|still building/);
  });

  it('says passed only for a current pass', () => {
    assert.match(page(report()), /Setup checks passed/);
    const stale = page(report({ setup: setup({ status: 'unknown', stale: true, passed: [] }) }));
    assert.match(stale, /Not enough evidence yet[\s\S]*out of date/);
    assert.doesNotMatch(stale, /Setup checks passed|passed check|loaded every time/);
    assert.doesNotMatch(page(report({ setup: setup({ stale: true }) })), /Setup checks passed/);
  });

  it('never shows an unknown size, date or harness as a value', () => {
    const out = page(report({ harness: '', version: '', checkedOn: null, setup: setup({ status: 'unknown', bytes: null }) }));
    assert.match(out, /size of the instructions loaded every time isn’t known/);
    assert.doesNotMatch(out, /0 bytes|Toolkit |checked (1970|Invalid)|undefined|NaN/);
  });

  it('shows history without a count of unchecked items as not fully known', () => {
    const out = page(report({ history: [run('1', 0), run('2', 0), run('3', 2), run('4', 0, { unchecked: null }), run('5', 0, { unchecked: null })] }), 'results');
    assert.doesNotMatch(out, /0 gaps|No change/);
    assert.match(out, /Not fully known/);
    assert.match(out, /2 gaps/);
  });

  it('shows history with unchecked items, and calls only a clean run "0 gaps"', () => {
    const unknown = page(report({ history: [run('1', 0, { unchecked: 2 })] }), 'results');
    assert.match(unknown, /2 unchecked/);
    assert.doesNotMatch(unknown, /0 gaps/);
    const clean = page(report({ history: [run('1', 0, { unchecked: 0 }), run('2', 0, { unchecked: 0 })] }), 'results');
    assert.match(clean, /0 gaps/);
    assert.match(clean, /No change/);
    assert.doesNotMatch(clean, /unchecked|Not fully known/);
  });

  it('says exercises aren’t available, with nothing to press, where the server has none', () => {
    const out = page(report(), 'exercises');
    assert.match(out, /Exercises aren’t available in this setup\./);
    assert.doesNotMatch(out.slice(out.indexOf('</header>')), /<button|min|tokens/);
  });
});

describe('can’t answer yet: the one notice component', () => {
  let ui;
  before(async () => { ui = await import(pathToFileURL(path.join(dir, 'ui.js')).href); });

  const the = { id: 'a', incarnation: 'i' };
  const d = pending('plan_confirmation', { inputs: [{ id: 'att_1', role: 'plan', name: 'plan.md' }] });
  const block = (status, deliverable) => ui.repairBlock(the, d, 'Restore <plan>.', { digest: 'sha256:x', status, deliverable });

  it('offers Send response or Copy, never both, and says where a sent one is', () => {
    const can = block('not_sent', true);
    assert.match(can, /data-repair="[^"]+"[^>]*data-digest="sha256:x"[^>]*aria-describedby="copy-[^"]+"[\s\S]*Send response/);
    assert.doesNotMatch(can, /data-copy|Give this|connected/);
    assert.match(can, /Restore &lt;plan&gt;\./);
    const cannot = block('not_sent', false);
    assert.match(cannot, /isn’t connected[\s\S]*data-copy/);
    assert.doesNotMatch(cannot, /data-repair/);
    for (const [status, deliverable, words, copy] of [['sent', true, 'Saved, delivering to your agent', false], ['sent', false, 'Saved. Not picked up yet', true], ['picked_up', true, 'Your agent has it', false], ['picked_up', false, 'Your agent has it', false]]) {
      const html = block(status, deliverable);
      assert.ok(html.includes(words), status);
      assert.doesNotMatch(html, /data-repair/);
      assert.equal(/data-copy/.test(html), copy, `${status} ${deliverable}`);
    }
  });

  it('uses the engine’s own text and digest for a file the page can’t show', () => {
    const notice = { inputID: 'att_1', repair: 'Restore or update plan.md and republish plan_confirmation for a.', digest: 'sha256:f', status: 'not_sent', deliverable: true };
    const html = ui.fileRepair(the, { ...d, fileRepairs: [notice] }, 'plan.md');
    assert.match(html, /data-slot="att_1"[^>]*data-digest="sha256:f"/);
    assert.match(html, /republish plan_confirmation for a\./);
    assert.match(ui.fileRepair(the, d, 'plan.md'), /Give this to your agent[\s\S]*data-copy/);
  });
});

describe('job tabs and the files already shown', () => {
  let panel;
  before(async () => { ({ panel } = await import(pathToFileURL(path.join(dir, 'panel.js')).href)); });

  const file = (id, kind, name, extra) => ({ id, kind, name, available: true, sha256: `sha256:${id}`, ...extra });
  const input = (id, role, name) => ({ id, role, name, sha256: `sha256:${id}` });
  const PLAN = file('att_plan', 'document', 'docs/f/plan.md');
  const SPEC = file('att_spec', 'document', 'docs/f/spec.md');
  const PIC = file('att_pic', 'image', 'docs/f/pic.png');
  const MOCK = file('att_mock', 'mockup', 'docs/f/mock.html');
  const decision = pending('plan_confirmation', { inputs: [input('att_plan', 'plan', PLAN.name), input('att_mock', 'mockup', MOCK.name), input('att_pic', 'image', PIC.name)] });
  const history = [{ kind: 'spec_confirmation', status: 'recorded', selected: ['approve'], at: AT }];
  const page = (value, { tab = 'artifacts', available = true } = {}) => panel({
    docs: { get: (j, ref) => (available ? { kind: ref.name.endsWith('.html') ? 'html' : 'md', body: '', shows: ['att_mock', 'att_plan'].includes(ref.id) ? [PIC.name] : [] } : { kind: 'missing', reason: 'Gone.' }) },
    ui: { tab: new Map([[value.id, tab]]), answered: new Set(), loaded: new Set(), feedback: new Set(), trail: [] },
    state: { view: viewOf(value) }, hidden: new Map(), draft: () => ({ selected: [], feedback: '' }),
  }, value, {}).html;
  const tabs = (html) => html.slice(html.indexOf('class="job-more'), html.indexOf('<div class="bar"') > html.indexOf('class="job-more') ? html.indexOf('<div class="bar"') : undefined);
  const planJob = (artifacts) => job('a', 'awaiting-plan', { pending: [decision], history, artifacts });

  it('leaves out what is shown above, in any form, by identity and digest', () => {
    const under = tabs(page(planJob([PLAN, SPEC, PIC, MOCK])));
    assert.match(under, /spec\.md/);
    assert.doesNotMatch(under, /plan\.md|mock\.html|pic\.png/);
  });

  it('lists a file whose current version differs, and opens that one', () => {
    for (const sha256 of ['sha256:new', undefined]) {
      const under = tabs(page(planJob([{ ...PLAN, sha256 }, MOCK, PIC])));
      assert.match(under, /data-doc="att_plan~now"/);
      assert.doesNotMatch(under, /mock\.html|pic\.png/);
    }
  });

  it('always shows both tabs, Activity first, with a quiet line where there is nothing', () => {
    for (const value of [planJob([PLAN, SPEC]), planJob([PLAN]), job('a', 'merged', { artifacts: [SPEC] }), job('a', 'build', {})]) {
      const html = page(value, { tab: null });
      assert.match(html, /aria-label="Job sections"[\s\S]*data-jobtab="activity"[^>]*aria-current="page"[\s\S]*data-jobtab="artifacts"/);
      assert.doesNotMatch(html, /Job details/);
    }
    assert.match(page(planJob([PLAN])), /<p class="quiet">No other files<\/p>/);
    assert.match(page(job('a', 'merged', { artifacts: [SPEC] })), /<h3>Files<\/h3>[\s\S]*spec\.md/);
    assert.match(page(job('a', 'build', {})), /<p class="quiet">No files yet<\/p>/);
    assert.match(page(job('a', 'build', {}), { tab: null }), /<p class="quiet">No decisions yet<\/p>/);
  });

  it('makes every card with an eye one button that opens its file', () => {
    const gone = { ...file('att_gone', 'document', 'docs/f/qa.md'), available: false };
    const review = file('att_rev', 'record', 'factory/jobs/a/review-code.md', { round: 1, lens: 'code', verdict: 'PASS' });
    const approve = pending('approval', { inputs: [input('att_rev', 'review', review.name), input('att_log', 'evidence', 'test-report.log')] });
    const pages = [page(planJob([SPEC, PIC, MOCK, review, gone])), page(job('a', 'awaiting-human', { pending: [approve], artifacts: [SPEC, review] })), page(job('a', 'merged', { artifacts: [SPEC, PIC, MOCK, review, gone] }))];
    for (const html of pages) {
      const items = html.split('<li>').slice(1).map((item) => item.split('</li>')[0]).filter((item) => item.includes('class="eye"'));
      assert.ok(items.length);
      for (const item of items) {
        assert.match(item, /^<button type="button" class="card compact" data-doc="[^"]+"[\s\S]*<\/button>$/);
        assert.equal(item.match(/<button/g).length, 1);
      }
      assert.equal(items.length, html.match(/class="eye"/g).length, 'no eye outside a card');
    }
    // In place: the header card is the button, the file's text is not part of it.
    assert.match(pages[0], /<section class="content-doc"><ul class="cards"><li><button[^>]*data-doc="att_plan"/);
    assert.doesNotMatch(pages[0].slice(pages[0].indexOf('data-doc="att_gone"')).split('</li>')[0], /class="eye"/);
    const failed = page(planJob([]), { available: false });
    assert.match(failed, /<section class="content-doc"><ul class="cards"><li><div class="card compact"/);
    for (const [, box] of failed.matchAll(/<section class="content-doc">([\s\S]*?)<\/section>/g)) assert.doesNotMatch(box, /data-doc=|class="eye"/);
  });
});

describe('what Oracle decided in an autonomous run', () => {
  let panel;
  before(async () => { panel = await import(pathToFileURL(path.join(dir, 'panel.js')).href); });
  const page = (the) => panel.panel({
    docs: { get: () => null }, hidden: new Map(), showStale: false, draft: () => ({ selected: [], feedback: '' }), nextJob: null,
    state: { view: viewOf(the), stale: false },
    ui: { tab: new Map(), full: false, pick: null, seen: null, loaded: new Set(), details: new Set(), feedback: new Set(), answered: new Set(), trail: [] },
  }, the, { item: the.id, doc: null }).html;
  const entry = (extra) => ({ decisionID: 'h', kind: 'plan_confirmation', status: 'recorded', at: AT, selected: ['approve'], delivery: 'picked_up', ...extra });
  const oracle = { actor: 'oracle', channel: 'autonomous' };
  const mine = { actor: 'local-browser', channel: 'local-browser' };

  it('names Oracle from either field, and the user only for what may be theirs', () => {
    for (const marks of [oracle, { actor: 'oracle' }, { channel: 'autonomous' }, { actor: 'oracle', channel: 'local-browser' }, { actor: 'local-browser', channel: 'autonomous' }]) {
      const said = decision.decided(entry(marks));
      assert.match(said, /^Oracle confirmed the Plan at /, JSON.stringify(marks));
      assert.doesNotMatch(said, /You| here/);
    }
    assert.match(decision.decided(entry(oracle)), /, during your autonomous run\.$/);
    assert.match(decision.decided(entry({ ...oracle, at: undefined })), /^Oracle confirmed the Plan during your autonomous run\.$/);
    assert.match(decision.decided(entry(mine)), /^You confirmed the Plan here at /);
    assert.match(decision.decided(entry({ actor: 'agent-recorded', channel: 'chat' })), /^You .* in your agent chat/);
    assert.match(decision.decided(entry({})), /^You confirmed the Plan in your agent at /);
    assert.match(decision.decided(entry({ actor: 'someone', channel: 'elsewhere' })), /^An unknown source confirmed the Plan at /);
  });

  it('says so on the outcome, in Activity and on Needs you, never in the user’s words', () => {
    const said = entry({ ...oracle, kind: 'question', selected: ['a'], selectedLabels: ['Keep <it>'], feedback: 'Safer <b>' });
    const the = job('a', 'build', { history: [said] });
    const html = page(the);
    assert.match(html, /Oracle answered[\s\S]*Oracle’s answer: Keep &lt;it&gt;\.[\s\S]*Oracle wrote:<\/p><blockquote>Safer &lt;b&gt;/);
    assert.doesNotMatch(html, /You (answered|wrote)|Your answer/);
    const list = needs.needs(viewOf(the), new Map(), memory(), PREFS);
    assert.match(list, /Oracle answered/);
    assert.doesNotMatch(list, /You answered/);
    assert.doesNotMatch(decision.outcomeCard(the, entry({ ...oracle, kind: 'acceptance', selected: ['accept'] }), null), /Your acceptance/);
  });

  it('names who asked for a change, by its source', () => {
    const request = (source) => ({ source, request: 'Smaller', response: 'Done' });
    const heading = (list) => decision.requests(list);
    assert.match(heading([request('user')]), /Changes you asked for: 1[\s\S]*You asked/);
    assert.match(heading([request(undefined)]), /Changes you asked for: 1[\s\S]*You asked/);
    assert.match(heading([request('oracle')]), /Changes Oracle asked for: 1[\s\S]*Oracle asked/);
    assert.doesNotMatch(heading([request('oracle')]), /[Yy]ou asked/);
    assert.match(heading([request('user'), request('oracle')]), /<h3>Changes asked for: 2<\/h3>[\s\S]*You asked[\s\S]*Oracle asked/);
    assert.match(heading([request('robot')]), /<h3>Changes asked for: 1<\/h3>[\s\S]*An unknown source asked/);
    const html = page(job('a', 'build', { requestedChanges: [request('oracle')], pending: [pending('plan_confirmation', { priorRequests: [request('oracle')] })] }));
    assert.equal(html.match(/Oracle asked</g).length, 2);
    assert.doesNotMatch(html, /[Yy]ou asked/);
  });

  it('doesn’t say the user confirmed what Oracle confirmed', () => {
    const work = { role: 'mockup', id: 'att_1', name: 'docs/x.html' };
    const spec = (marks) => entry({ ...marks, kind: 'spec_confirmation', decisionID: 's' });
    const shown = (kind, history) => page(job('a', 'build', { history, pending: [pending(kind, { inputs: [{ ...work, role: 'document' }] })] }));
    assert.match(shown('plan_confirmation', []), /For the Spec you confirmed/);
    assert.match(shown('plan_confirmation', [spec(mine)]), /For the Spec you confirmed/);
    assert.match(shown('plan_confirmation', [spec(oracle)]), /For the Spec Oracle confirmed/);
    assert.match(shown('plan_confirmation', [spec({ actor: 'someone' })]), /For the confirmed Spec/);
    assert.match(shown('approval', [spec(oracle), entry(oracle)]), /Built to what Oracle confirmed/);
    assert.match(shown('approval', [spec(mine), entry(oracle)]), /Built to what was confirmed/);
  });

  it('shows Oracle’s advice as text with the question, choosing and filling in nothing', () => {
    const the = (advice) => job('a', 'build', { pending: [pending('question', { prompt: 'Which?', advice, choices: [{ id: 'csv', label: 'Spreadsheet', effect: 'answer' }] })] });
    const html = page(the('Pick <img src=x> csv'));
    assert.match(html, /class="ask">Which\?[\s\S]*<strong>Oracle’s advice<\/strong><p class="typed">Pick &lt;img src=x&gt; csv<\/p>/);
    assert.doesNotMatch(html, /<img|checked/);
    assert.match(html, /<textarea[^>]*><\/textarea>/);
    for (const none of [undefined, '', '   ', 7, { text: 'x' }]) assert.doesNotMatch(page(the(none)), /Oracle/);
  });

  it('asks a deploy question like any other question', () => {
    const html = page(job('a', 'build', { pending: [pending('question', { subjectID: 'deploy:abc', prompt: 'Deploy 0123456789012345678901234567890123456789 to production?', choices: [{ id: 'yes', label: 'Deploy', effect: 'answer' }] })] }));
    assert.match(html, /The agent has a question[\s\S]*class="ask">Deploy 0123456789012345678901234567890123456789 to production\?/);
  });
});

describe('what Analytics says it could not show', () => {
  const report = (more = {}, sources = {}) => ({ range: 'week', end: '2026-03-01', today: '2026-03-02', enabled: true, warnings: [],
    sources: { reported: false, pluginDays: [1, 0], repeatsUnknown: false, completeFrom: '', ...sources }, jobs: [{ id: 'a', incarnation: 'i' }],
    rows: [['2026-03-01', 'blocked', 'other', 0, 2]], ...more });
  const shown = (r) => analytics({ load: { report: r }, range: 'week', open: new Set(), titles: { name: (j) => j.id }, live: { jobs: [], hidden: new Set() }, resume: 0, unit: 'cost' });

  it('says nothing when there is nothing to say', () => {
    assert.doesNotMatch(shown(report()), /removed to save space|counted twice/);
  });

  it('gives the day numbers are complete from, and says when only the period before is affected', () => {
    assert.match(shown(report({}, { completeFrom: '2026-02-26' })), /class="quiet">Plugin and agent reports are complete only from Thu 26 Feb 2026; older ones were removed to save space\./);
    for (const day of ['2026-02-23', '2026-02-18']) assert.match(shown(report({}, { completeFrom: day })), /Only the period before is affected: reports before \w+ \d+ Feb 2026 were removed to save space\./);
  });

  it('says a count may be too high only beside blocked attempts', () => {
    assert.match(shown(report({}, { repeatsUnknown: true })), /Some attempts may be counted twice: repeats couldn’t be told apart\./);
    assert.doesNotMatch(shown(report({ rows: [] }, { repeatsUnknown: true })), /counted twice/);
  });

  it('shows actionable analytics failures and escapes unknown details', () => {
    const off = report({ enabled: false });
    for (const message of ['Check their permissions, then try again.', 'Free space, then try again.', 'Analytics settings could not be read.', 'The Analytics folder is missing or unsafe.', 'Unknown failure: <private>']) {
      const html = analytics({ load: { report: off }, enable: { error: { message } } });
      assert.match(html, /Try again/);
      assert.ok(html.includes(ui.esc(message)));
      assert.doesNotMatch(html, /<private>/);
    }
    assert.match(analytics({ load: { report: off }, enable: { blocked: true, message: 'Remaining: analytics/folder/mine.' } }), /analytics\/folder\/mine/);
  });

  it('keeps existing numbers while Analytics gets ready', () => {
    const html = analytics({ load: { report: report(), waiting: true }, range: 'week', open: new Set(), titles: { name: (j) => j.id }, live: { jobs: [], hidden: new Set() }, resume: 0, unit: 'cost' });
    assert.match(html, /Analytics is getting ready/);
    assert.match(html, /data-section=/);
  });

  it('says why it is off as far as the report can', () => {
    assert.match(shown(report({ enabled: false })), /Nothing is counted while it’s off\.[\s\S]*Turn on/);
    assert.match(shown(report({ enabled: false, warnings: ['corrupt'] })), /settings couldn’t be read[\s\S]*Turn on/);
    const off = report({ enabled: false });
    const screen = (enable) => analytics({ load: { report: off }, enable });
    assert.doesNotMatch(screen({}), /data-copy/);
    assert.match(screen({ busy: true }), /Turning on…[\s\S]*disabled|disabled[\s\S]*Turning on…/);
    assert.match(screen({ error: true }), /Couldn’t turn Analytics on[\s\S]*Try again/);
    assert.match(screen({ blocked: true }), /erase could not finish/);
    assert.doesNotMatch(screen({ blocked: true }), /data-action="analytics-on"/);
  });
});

describe('text sizes', () => {
  const css = fs.readFileSync(path.join(WEB, 'app.css'), 'utf8');

  it('scales no text in a narrow view', () => {
    assert.doesNotMatch(css, /--(text|title)\b/);
    const sized = [...css.matchAll(/^\s*html\[data-narrow\]([^{}]*)\{([^{}]*)\}/gm)]
      .flatMap(([, selector, body]) => (/(^|;)\s*font(-size)?\s*:/.test(body) ? [`${selector.trim()} ${body.trim()}`] : []));
    assert.deepEqual(sized, ['h1 font-size: calc(1.375 * var(--type));']); // smaller than the wide h1
    assert.match(css, /^h1 \{ font-size: calc\(1\.5 \* var\(--type\)\);/m);
  });

  it('takes every text size from the host’s: none is a fixed rem or px', () => {
    const declared = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(?<![\w-])(font|font-size|line-height)\s*:\s*([^;}]+)/g)];
    // Once the type unit and the body's size are taken out, no length in rem or px may be left, but a box's 16px floor.
    const fixed = declared.map(([, name, value]) => `${name}: ${value.trim()}`)
      .filter((text) => /\d(rem|px)\b/.test(text.replaceAll('var(--base, .9375rem)', '').replace('max(16px,', 'max(')));
    assert.deepEqual(fixed, []);
    assert.match(css, /--type: 1rem;/);
  });

  it('gives body text the panel host’s size, on the browser’s own root', () => {
    const { followHost } = panelTheme;
    const set = new Map();
    const root = { getAttribute: () => null, style: { setProperty: (k, v) => set.set(k, v), removeProperty: (k) => set.delete(k) } };
    const before = globalThis.MutationObserver;
    globalThis.MutationObserver = class { observe() {} };
    try {
      const paint = followHost(root);
      paint({ mode: 'dark', tokens: { fontSize: '14px' } });
      assert.equal(set.get('--base'), '14px');
      assert.equal(set.get('--type'), 'calc(14px * 8 / 7)'); // 16px at the usual 14
      assert.ok(!set.has('font-size'));
      const cleared = () => !set.has('--base') && !set.has('--type');
      // OpenChamber offers 50% to 200% of its 14px (16px on a phone). Anything else leaves the default.
      for (const size of ['7px', '13.5px', '32px']) {
        paint({ mode: 'dark', tokens: { fontSize: size } });
        assert.equal(set.get('--base'), size);
      }
      for (const size of ['0px', '6.9px', '33px', '1000px', '-14px', '1.2em', '.875rem', '14', 'NaNpx', 'Infinitypx', 'calc(14px)', '', 14, undefined]) {
        paint({ mode: 'dark', tokens: { fontSize: '14px' } });
        paint({ mode: 'dark', tokens: { fontSize: size } });
        assert.ok(cleared(), `kept a size for ${size}`);
      }
      for (const gone of [{ mode: 'dark' }, undefined]) {
        paint({ mode: 'dark', tokens: { fontSize: '14px' } });
        paint(gone);
        assert.ok(cleared(), 'kept a size without tokens');
      }
    } finally { globalThis.MutationObserver = before; }
    assert.match(css, /^body \{[^}]*font: 400 var\(--base, \.9375rem\)/m);
  });
});
