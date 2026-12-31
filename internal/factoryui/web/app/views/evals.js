// Evals: does the toolkit fit this project? Setup checks and their history, then practice exercises.
// Everything comes from the server's report, including prompt and fix wording; nothing is made up here.
import { esc, button, card, cards, chip, plural, actions, copyBlock, SHOW_FIRST } from '../ui.js';
import { icon } from '../icons.js';
import { columns, longDate, shortDate, stack } from './charts.js';

const size = (bytes) => (bytes === null || bytes === undefined ? 'unknown' : Math.abs(bytes) < 1024 ? `${Math.abs(bytes)} bytes` : `${(Math.abs(bytes) / 1024).toFixed(1)} KB`);

// A card that is one button, with anything else kept beside it rather than inside it.
const tile = (options, below = '') => (below ? card(options).replace(/^<li>/, '<li class="with-action">').replace(/<\/li>$/, `${below}</li>`) : card(options));
const grid = (items) => `<ul class="cards grid">${items.join('')}</ul>`;
const opens = (id) => `data-sheet="${esc(id)}" data-focus="sheet-${esc(id)}" aria-haspopup="dialog"`;
// In the panel a fix can go to the chat; in a browser it can only be read and copied.
// Only these two suggestions can be marked as not needed.
const MARKABLE = ['deploy.guide', 'design.guide'];
const fixButton = (gap, send, at = 'fix', off = '') => {
  const label = send ? 'Apply fix' : 'Show fix';
  const skip = MARKABLE.includes(gap.id) ? button('Not needed', `data-not-needed="${esc(gap.id)}" data-focus="${at === 'fix' ? '' : 'sheet-'}skip-${esc(gap.id)}" aria-label="${esc(`Not needed: ${gap.title}`)}"${off}`) : '';
  return actions(skip + button(label, `data-fix="${esc(gap.id)}" data-focus="${at}-${esc(gap.id)}" aria-haspopup="dialog" aria-label="${esc(`${label}: ${gap.title}`)}"`, 'primary'));
};
const sentChip = (gap, sent) => (sent?.has(gap.id) ? chip('Sent to chat', 'info') : '');

// What each refusal to send means, and what to do about it.
export const CHAT_SAYS = {
  none: 'No chat for this project is open yet. You can copy the prompt.',
  loading: '', // waited for quietly: Send to chat turns on by itself
  unconfirmed: 'The chat can’t be confirmed right now, so copy the prompt instead.',
  elsewhere: 'The project changed. Close this and open it again, or copy the prompt.',
  busy: 'The chat is busy. Wait for it to finish, or copy the prompt.',
  switched: 'Check the destination, then send again.',
  unnamed: 'The open chat has no name, so copy the prompt instead.',
  empty: 'There is no text to send.',
  changed: 'This check changed. Close this and open it again, or copy the prompt.',
  long: 'This prompt is too long to send. Copy it and paste it into the chat.',
  'no-model': 'This chat has no model yet, so it wasn’t sent. You can copy the prompt.',
  skipped: 'OpenChamber didn’t send it. Copy the prompt and paste it into the chat.',
  failed: 'OpenChamber couldn’t send it. Try again, or copy the prompt.',
  denied: 'Factory isn’t allowed to send to the chat (Settings → Extensions). You can copy the prompt.',
  unsupported: 'This OpenChamber can’t send it. Copy the prompt and paste it into the chat.',
  unknown: 'OpenChamber didn’t answer, so it may have been sent.',
  sending: 'The last one is still being sent. Wait a moment.',
};
// The whole prompt, before anything happens with it. It comes partly from project files: text only.
export function fixDialog({ gap, send }) {
  const asks = gap.prompt.includes('Show me the change before making it') ? ' Your agent is asked to show you any change before making it.' : '';
  return `<h2 id="cleanup-title" tabindex="-1">${esc(gap.title)}</h2>
    <div class="dialog-body"><p>${esc(gap.effect)}${asks}</p>${send ? '<p>Keep this panel open until the message is sent.</p>' : ''}<pre class="terminal" tabindex="0" aria-label="Prompt">${esc(gap.prompt)}</pre></div>
    <p class="dialog-status dialog-destination" role="status"></p>
    <p class="dialog-status dialog-error" role="status"></p>
    <div class="dialog-actions">${button(send ? 'Cancel' : 'Close', 'data-action="ask-close" data-focus="cancel"')}${button('Copy', `data-action="fix-copy" data-focus="copy"${send ? ' hidden' : ''}`, send ? '' : 'primary')}${send ? button('Send to chat', 'data-action="ask-confirm" data-focus="run"', 'primary') : ''}</div>`;
}

// ---------- Setup checks ----------

const PARTS = [['passed', 'Passed'], ['blocker', 'Must fix'], ['suggestion', 'Suggestion'], ['unchecked', 'Unchecked'], ['notneeded', 'Not needed here']];

function counts(setup) {
  return {
    passed: setup.passed.length, blocker: setup.gaps.filter((g) => g.level === 'blocker').length,
    suggestion: setup.gaps.filter((g) => g.level !== 'blocker').length, unchecked: setup.unchecked.length, notneeded: setup.notRelevant.length,
  };
}

// One bar for every check, then the same numbers as buttons that lead to them.
function spread(setup) {
  const n = counts(setup);
  const all = Object.values(n).reduce((a, b) => a + b, 0) || 1;
  const bar = stack(PARTS.map(([id]) => [`part ${id}`, (100 * n[id]) / all]), 1, 22);
  const stripes = '<pattern id="stripes" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line class="stripe" x1="0" y1="0" x2="0" y2="6"/></pattern>';
  return `<svg class="spread" height="24" aria-hidden="true" focusable="false"><defs>${stripes}</defs>${bar}</svg>
    <ul class="spread-key">${PARTS.filter(([id]) => n[id]).map(([id, name]) => `<li><button type="button" class="btn ghost" data-jump="${id}" data-focus="key-${id}">
      <svg width="16" height="12" aria-hidden="true"><rect class="part ${id}" x="1" y="1" width="14" height="10"/></svg><span><strong>${n[id]}</strong> ${name}</span></button></li>`).join('')}</ul>`;
}

// Every check by name: what failed, then what couldn't be checked, then what passed. A failed row carries its card's title.
function checklist(setup) {
  const gaps = [...setup.gaps].sort((a, b) => (a.level !== 'blocker') - (b.level !== 'blocker'));
  const row = (state, mark, word, name) => `<li data-state="${state}">${icon(mark)}<span><span class="sr">${word}: </span>${esc(name)}</span></li>`;
  return `<h3 class="sub">Checks</h3><ul class="checklist">${[
    ...gaps.map((g) => (g.level === 'blocker' ? row('blocker', 'stuck', 'Must fix', g.title) : row('suggestion', 'info', 'Suggestion', g.title))),
    ...setup.unchecked.map((u) => row('unchecked', 'question', 'Not checked', u.title)),
    ...setup.passed.map((p) => row('passed', 'check', 'Passed', p.name)),
  ].join('')}</ul>`;
}

function setupSection(ctx) {
  const { report, busy } = ctx;
  if (!report.setup) {
    return `<section class="panel-chart"><div class="empty"><p>No setup check has run here yet. It reads your project’s files and changes nothing.</p>
      ${actions(button(busy ? 'Checking…' : 'Run setup checks', `data-recheck data-focus="setup-action" ${busy ? 'aria-disabled="true"' : ''}`, 'primary'))}</div></section>`;
  }
  // Never passed while it has a card.
  const carded = new Set([...report.setup.gaps, ...report.setup.unchecked].map((c) => c.id));
  const setup = { ...report.setup, passed: report.setup.passed.filter((p) => !carded.has(p.id)) };
  const n = counts(setup);
  // A stale result is about another moment: none of its checks are shown, and it is never a pass.
  const [sentence, tone] = setup.status === 'passed' && !setup.stale && !n.blocker ? ['Setup checks passed', 'good']
    : n.blocker ? [`Fix ${plural(n.blocker, 'thing')} first`, 'bad'] : ['Not enough evidence yet', 'quiet'];
  const off = busy ? ' aria-disabled="true"' : '';
  const change = setup.delta === null || setup.delta === undefined ? 'nothing earlier to compare'
    : setup.delta === 0 ? 'same as the last check' : `${size(setup.delta)} ${setup.delta > 0 ? 'more' : 'less'} than the last check`;
  const gap = (g) => tile({ iconName: g.level === 'blocker' ? 'stuck' : 'info', title: g.title, status: `<span class="chips">${chip(g.level === 'blocker' ? 'Must fix' : 'Suggestion', g.level === 'blocker' ? 'bad' : 'warn')}${sentChip(g, ctx.sent)}</span>`, next: g.effect, attrs: opens(`gap:${g.id}`) }, fixButton(g, ctx.send, 'fix', off));
  const marked = (m) => tile({ iconName: 'info', title: m.title, status: chip('Not needed') }, actions(button('Undo', `data-needed="${esc(m.id)}" data-focus="needed-${esc(m.id)}" aria-label="${esc(`Undo: ${m.title}`)}"${off}`)));
  const part = (id, title, items, explain = '', action = '') => (items.length ? `<div class="part-group" data-section="${id}" tabindex="-1">${action ? `<div class="part-head"><h3 class="sub">${title}</h3>${action}</div>` : `<h3 class="sub">${title}</h3>`}${explain ? `<p class="explain">${explain}</p>` : ''}${grid(items)}</div>` : '');
  // Only what can be removed is listed, so every card here has its button.
  const remove = (id, label, name) => button(label, `data-remove="${esc(id)}" data-focus="remove-${esc(id)}" aria-label="${esc(name)}"${off}`);
  const unneeded = (r) => tile({ title: r.title, status: chip('Not needed here'), next: r.reason, compact: true, attrs: opens(`notneeded:${r.id}`) }, actions(remove(r.id, 'Remove', `Remove ${r.title}`)));
  const problems = [
    part('blocker', 'Must fix', setup.gaps.filter((g) => g.level === 'blocker').map(gap), 'Something you selected can’t work until these are fixed. Opening a fix changes nothing: your agent proposes the change for you to review.'),
    part('suggestion', 'Suggestions', [...setup.gaps.filter((g) => g.level !== 'blocker').map(gap), ...(setup.notNeeded ?? []).map(marked)]),
    part('unchecked', 'Unchecked', setup.unchecked.map((u) => tile({ iconName: 'question', title: u.title, status: chip('Unchecked'), next: u.reason, attrs: opens(`unchecked:${u.id}`) }))),
    part('notneeded', 'Not needed here', setup.notRelevant.map(unneeded), '', setup.notRelevant.length > 1 ? remove('all', 'Remove all', 'Remove all unneeded files') : ''),
  ].join('');
  // Said only of a current pass with nothing listed; "not needed here" is nothing to fix.
  const clear = setup.status === 'passed' && !setup.gaps.length && !setup.unchecked.length;
  return `<section class="panel-chart" aria-labelledby="setup-title">
    <div class="verdict" data-tone="${tone}">
      <h2 id="setup-title">${icon(tone === 'good' ? 'done' : tone === 'bad' ? 'stuck' : 'question')}<span>${sentence}</span></h2>
      ${actions(button(busy ? 'Checking…' : 'Recheck', `data-recheck data-focus="setup-action" ${busy ? 'aria-disabled="true"' : ''}`, 'primary'))}
    </div>
    <p>This doesn’t test whether agents follow the rules.</p>
    <p class="chips">${chip(report.checkout)}${report.harness ? chip(report.harness, 'info') : ''}<span class="quiet">${[report.version && `Toolkit ${esc(report.version)}`, report.checkedOn && `checked ${longDate(report.checkedOn)}`].filter(Boolean).join(' · ')}</span></p>
    ${ctx.notice ? `<div class="notice" data-removal tabindex="-1">${icon('info')}<div><strong>${esc(ctx.notice.title)}</strong>${ctx.notice.names.length ? `<ul class="paths">${ctx.notice.names.map((name) => `<li><code>${esc(name)}</code></li>`).join('')}</ul>` : ''}</div></div>` : ''}
    ${setup.stale ? `<div class="notice">${icon('info')}<div><strong>This result is out of date</strong><p>Something changed since the last check, so its results aren’t shown.</p></div></div>` : `${spread(setup)}
    <div class="status-body"><div class="status-cols"><div class="problems">${clear ? `<div class="notice">${icon('done')}<div><p>Nothing to fix</p></div></div>` : ''}${problems}</div>
      <div class="checks" data-section="passed" tabindex="-1">${checklist(setup)}
        <div class="facts">
          <p>${setup.bytes === null || setup.bytes === undefined ? 'The size of the instructions loaded every time isn’t known.' : `<strong>${size(setup.bytes)}</strong> of instructions are loaded every time, ${change}.`}</p>
          <p class="quiet">Personal skills with the same name aren’t checked.</p>
        </div>
      </div>
    </div></div>`}
  </section>`;
}

// What to say after a removal; nothing when every file went.
export function removalNotice(removal) {
  if (!removal) return null;
  if (removal.changed) return { title: 'These files changed. Nothing was removed.', names: [] };
  if (removal.unknown) return { title: 'Couldn’t tell whether the files were removed. Check the list below.', names: [] };
  if (!removal.failed.length && !removal.held.length) return null;
  return { title: 'Some files couldn’t be removed.', names: [...removal.failed, ...removal.held.map((path) => `Set aside as ${path}`)] };
}

// Asked before anything is deleted. `remove` is the parts as they are shown.
export function removeDialog({ remove, error, busy, digest }) {
  const all = (key) => remove.flatMap((topic) => topic[key]);
  const files = all('files');
  const kept = all('kept');
  const untracked = new Set(all('untracked'));
  const lost = untracked.size;
  const rows = (list, mark) => `<ul class="paths">${list.map((file) => `<li><code>${esc(file)}</code>${mark?.has(file) ? ` ${chip('Not in Git', 'warn')}` : ''}</li>`).join('')}</ul>`;
  const git = remove.some((topic) => topic.unsure) ? 'Git may not be able to restore these.'
    : lost ? `Git can’t restore ${lost === files.length ? (lost === 1 ? 'this file' : 'these files') : `${lost} of these files`}.` : '';
  const off = busy ? ' aria-disabled="true"' : '';
  return `<h2 id="cleanup-title" tabindex="-1">${esc(remove.length > 1 ? 'Remove all unneeded files?' : `Remove ${remove[0].title} files?`)}</h2>
    <div class="dialog-body">${rows(files, untracked)}
      ${kept.length ? `<p>Edited files stay:</p>${rows(kept)}` : ''}${git ? `<p><strong>${git}</strong></p>` : ''}<p>Nothing is staged or committed.</p>${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}</div>
    <div class="dialog-actions">${button('Cancel', `data-action="ask-close" data-focus="cancel"${off}`)}${button(busy ? 'Removing…' : 'Remove', `data-action="ask-confirm" data-focus="run"${digest ? off : ' aria-disabled="true"'}`, 'danger')}</div>`;
}

// ---------- History ----------

// What one check found. Only a count of 0 unchecked makes "0 gaps" true; a run without the count is not fully known.
const clean = (r) => r.unchecked === 0;
const found = (r) => (r.gaps || clean(r) ? plural(r.gaps, 'gap') : r.unchecked ? `${r.unchecked} unchecked` : 'Not fully known');
const rest = (r) => (clean(r) || (!r.gaps) ? '' : chip(r.unchecked ? `${r.unchecked} unchecked` : 'Not fully known'));

function historySection(ctx) {
  const { report, sheet } = ctx;
  const runs = report.history;
  if (!runs.length) {
    return `<section class="panel-chart follow"><h2>Setup checks over time</h2><p class="note-card quiet">No setup check is recorded yet. The first one appears here after you run it on Status.</p></section>`;
  }
  const items = runs.map((r) => ({ key: `run:${r.id}`, label: shortDate(r.day), now: r.gaps, nowText: r.gaps || clean(r) ? String(r.gaps) : '?',
    say: `${longDate(r.day)}: ${found(r)}${r.gaps && !clean(r) ? `, ${r.unchecked ? `${r.unchecked} unchecked` : 'not fully known'}` : ''}${r.checksChanged ? ', checks changed by a toolkit update' : ''}` }));
  // "No change" needs an earlier check with the same numbers to compare with.
  const same = (r) => { const before = runs[runs.indexOf(r) - 1]; return before && before.gaps === r.gaps && typeof r.unchecked === 'number' && before.unchecked === r.unchecked; };
  const note = (r) => (r.fixed.length || r.added.length ? '' : r.first ? chip('First check') : same(r) ? chip('No change') : '');
  return `<section class="panel-chart follow">
    <h2>Setup checks over time</h2>
    <div class="note-card"><p class="quiet">Gaps found at each check, oldest first.</p><div class="history-chart">${columns(items, { selected: sheet, compare: false })}</div></div>
    ${grid([...runs].reverse().map((r) => tile({ compact: true, title: `${longDate(r.day)} · ${found(r)}`,
    status: `<span class="chips">${r.checksChanged ? chip('Checks changed', 'info') : ''}${!r.checksChanged && r.fixed.length ? chip(`${r.fixed.length} fixed`, 'good') : ''}${!r.checksChanged && r.added.length ? chip(`${r.added.length} new`, 'warn') : ''}${rest(r)}${r.checksChanged ? '' : note(r)}</span>`,
    meta: r.checksChanged ? `Toolkit ${r.version} changed the checks, so this isn’t compared with the one before` : `Toolkit ${r.version}`, attrs: opens(`run:${r.id}`) })))}
  </section>`;
}

// ---------- Exercises and their results ----------

const MARKS = { verified: ['done', 'As expected'], different: ['stuck', 'Different'], unchecked: ['question', 'Unchecked'], pending: ['closed', 'Not reached'] };
const firstDifference = (steps) => steps.findIndex((s) => s.status === 'different');

function summary(run) {
  const n = (status) => run.steps.filter((s) => s.status === status).length;
  return [n('verified') && `${n('verified')} as expected`, n('different') && `${n('different')} different`, n('unchecked') && `${n('unchecked')} unchecked`, run.more && 'later steps not reached'].filter(Boolean).join(' · ');
}
function verdict(run) {
  const at = firstDifference(run.steps);
  if (at >= 0) return chip(`Differed at step ${at + 1}`, 'bad');
  if (run.state === 'partial') return chip('Stopped partway', 'warn');
  return chip(run.finish === 'roadmap_checkpoint' ? 'Reached the roadmap checkpoint' : run.finish === 'first_slice_reviewed' ? 'First part reviewed' : 'No difference found');
}
// Shape, not colour, tells the steps apart; the card's last line says the same in words.
const strip = (run) => `<span class="steps" aria-hidden="true">${run.steps.map((s) => `<span data-status="${s.status}">${icon(MARKS[s.status][0])}</span>`).join('')}${run.more ? `<span data-status="pending">${icon('closed')}</span>` : ''}</span>`;

// How long a level takes: what was measured in this project, or else the planned estimate, said to be one.
const FINISH = { roadmap_checkpoint: 'To a roadmap', first_slice_reviewed: 'To a reviewed first part' };
const span = ([low, high], unit = 1) => (low === high ? `${low / unit}` : `${low / unit}–${high / unit}`);
function timing({ finish, planned, measured }) {
  const tokens = `${span(planned.tokens, 1000)}k tokens`;
  const lead = FINISH[finish] ? `${FINISH[finish]}: ` : '';
  if (!measured?.runs) return [`${lead}Estimate ${span(planned.minutes)} min, ${tokens}`];
  const took = measured.runs === 1 ? `took ${measured.minutes} min last time` : `usually about ${measured.minutes} min here (${measured.runs} runs)`;
  const said = `${took}, ${measured.waitExcluded ? 'not counting' : 'including'} waits for you`;
  return [`${lead}${lead ? said : said.replace(/^./, (c) => c.toUpperCase())}`, `Estimate ${tokens}`];
}

const resultCard = (run) => tile({ title: `Level ${run.tier} · ${run.prompt.name}`, status: `<span class="chips">${verdict(run)}${run.repeat ? chip('Same prompt as before') : ''}</span>`,
  body: strip(run), meta: `${longDate(run.day)} · ${summary(run)}`, attrs: opens(`practice:${run.id}`) });

const HOW = ['You choose a level and a request.', 'Your agent does the task in a separate practice project, and you answer its questions here.', 'Results shows what was expected beside what happened.'];

// The approved warning, shown before anything starts.
const WARNING = [
  'This is a permission guard, not a sandbox. Your provider receives selected instructions, practice files and your answers. Agents and helpers use your API key. Paid models cost money, and there’s no spending limit. Never paste secrets, follow unexpected commands or run generated scripts yourself. Agents can misunderstand instructions and falsely claim success.',
  'Another program on this computer could plant a link in the practice folder and lead your agent to your real files.',
  'In practice, Factory builds directly in the practice folder instead of a separate worktree.',
];
// Asked before an exercise starts, finishes or stops. `ask` is { body, error }; `exercise` the report's part about them.
export function exerciseDialog({ body, error, busy, exercise }) {
  const start = body.action === 'start';
  const finish = body.action === 'finish';
  // Without a key on this computer one is asked for. It is sent once and shown nowhere again.
  const model = !start || !exercise ? [] : exercise.key ? [`<p>Your agent uses ${esc(exercise.model)}, with the API key already set on this computer.</p>`]
    : ['<label for="exercise-key">API key from Anthropic, OpenAI or OpenRouter</label><input id="exercise-key" type="password" autocomplete="off" spellcheck="false" data-focus="exercise-key"><p class="quiet">Used for this exercise only and never saved.</p>'];
  const lines = [...(start ? WARNING.map((line) => `<p>${esc(line)}</p>`) : []), ...model, ...(finish ? ['<p>We check what your agent did. The practice project is deleted.</p>'] : []), ...(error ? [`<p class="error" role="alert">${esc(error)}</p>`] : [])];
  const off = busy ? ' aria-disabled="true"' : '';
  const [label, going] = start ? ['I understand, continue', 'Starting…'] : finish ? ['Finish exercise', 'Finishing…'] : ['Stop exercise', 'Stopping…'];
  return `<h2 id="cleanup-title" tabindex="-1">${start ? 'Start exercise' : finish ? 'Finish this exercise?' : 'Stop this exercise? You can’t continue it.'}</h2>${lines.length ? `<div class="dialog-body">${lines.join('')}</div>` : ''}
    <div class="dialog-actions">${button('Cancel', `data-action="ask-close" data-focus="cancel"${off}`)}${button(busy ? going : label, `data-action="ask-confirm" data-focus="run"${off}`, start || finish ? 'primary' : 'danger')}</div>`;
}

const starts = (tier, prompt) => `data-exercise="start" data-tier="${tier}" data-prompt="${esc(prompt)}"`;

// The exercise that just finished, or the latest result. One under way has its own layout, with the chat.
function currentExercise({ report, open }) {
  const now = report.exercise?.current;
  const done = now?.state === 'finished' ? report.practice.find((r) => r.id === now.id) : null;
  if (done) {
    return `<h2 class="sub">Level ${done.tier} · ${esc(done.prompt.name)}</h2>
      <p class="chips">${verdict(done)}<span class="quiet">${longDate(done.day)}</span></p>
      <p class="request">${esc(done.prompt.text)}</p>
      ${stepList(done, open)}`;
  }
  const last = report.practice[0];
  return last ? `<h2 class="sub">Latest result</h2>${grid([resultCard(last)])}` : '<p class="note-card quiet">No exercises yet. Steps appear here as your agent reaches them.</p>';
}

// ---------- The chat of a running or just finished exercise ----------

// The report only carries what changed since the last read; a message sent again replaces its older self in place.
export function mergeChat(before, news) {
  if (!news) return before;
  const all = new Map((before?.messages ?? []).map((m) => [m.id, m]));
  for (const m of news.messages ?? []) all.set(m.id, m);
  return { ...news, messages: [...all.values()] };
}

const bubble = (from, body, extra = '') => `<li class="msg" data-from="${from}"><span class="who">${from === 'user' ? 'You' : 'Agent'}</span>${body}${extra}</li>`;
const quietLine = (text) => `<li class="msg-line">${esc(text)}</li>`;

// `format` turns the agent's text, which is untrusted, into safe markup; without one it is shown as written.
function chatList(chat, { sending, lost, format = (text) => `<p>${esc(text)}</p>` }, over, partial) {
  const prose = (text) => `<div class="prose">${format(text ?? '')}</div>`;
  // Tool activity is one line, not a log: of several in a row only the latest stays.
  const list = chat.messages.filter((m, i) => m.id === 'cleanup' || m.kind !== 'tool' || chat.messages[i + 1]?.kind !== 'tool');
  const item = (m) => {
    if (m.kind === 'tool') return quietLine(m.text);
    if (m.kind === 'approval') {
      return `<li class="msg-approval"><ul class="cards">${m.done ? card({ compact: true, iconName: 'done', title: m.label })
        : card({ compact: true, iconName: 'question', title: m.label, attrs: `data-open="${esc(m.job)}" data-decision="${esc(m.decisionID)}" data-focus="approval-${esc(m.id)}"` })}</ul></li>`;
    }
    if (m.kind === 'question') {
      const fill = (at, label) => button(label, `data-fill="${esc(m.id)}" data-option="${at}" data-focus="fill-${esc(m.id)}-${at}"`);
      const answering = !over && !m.answered;
      return bubble('agent', prose(m.text), answering ? `${m.options?.length ? `<div class="options">${m.options.map((option, at) => fill(at, option)).join('')}</div>` : ''}` : '');
    }
    return m.from === 'user' ? bubble('user', `<p class="typed">${esc(m.text)}</p>`) : bubble('agent', prose(m.text));
  };
  const lines = list.map(item);
  if (sending) lines.push(bubble('user', `<p class="typed">${esc(sending.text)}</p>`, '<span class="who">Sending…</span>'));
  if (over) lines.push(quietLine(partial ? 'Exercise stopped.' : 'Exercise finished.'));
  else if (lost) lines.push(quietLine('Not connected. The chat updates when the connection is back.'));
  else if (chat.agent === 'stopped') lines.push(quietLine('The agent stopped. You can’t send messages.'));
  else if (chat.agent === 'working') lines.push(quietLine('Agent is working…'));
  // Announced by the app, one message at a time: the list itself is repainted whole.
  return `<ol class="chat" aria-label="Chat">${lines.join('')}</ol>`;
}

// Words the engine holds ready for this moment of the level, shown exactly as they would be sent.
function preparedCards(cards, sending) {
  if (!cards?.length) return '';
  const off = sending ? ' aria-disabled="true"' : '';
  return `${cards.map((c) => `<div class="note-card prepared"><p class="typed" id="prepared-${esc(c.id)}" tabindex="0">${esc(c.text)}</p>
      ${actions(button(sending?.card === c.id ? 'Sending…' : c.id === 'amendment' ? 'Send this change' : 'Send this answer', `data-card="${esc(c.id)}" data-focus="card-${esc(c.id)}" aria-describedby="prepared-${esc(c.id)}"${off}`, 'primary'))}</div>`).join('')}
    <p class="quiet">You can answer another way, but then that step can’t be checked.</p>`;
}

// The message box. It sits in the dock, directly above the action bar. `failed` is a whole sentence.
function composer({ sending, failed, unsent }, cards) {
  const typed = sending && !sending.card;
  return `<div class="composer">${preparedCards(cards, sending)}${failed ? `<p class="error" role="alert">${esc(failed)}</p>` : ''}
    <div class="compose-row"><textarea id="chat-box" aria-label="Message your agent" data-focus="chat-box" rows="1" ${typed ? 'readonly' : ''}></textarea>
    ${button(typed ? 'Sending…' : failed && unsent && !unsent.card ? 'Send again' : 'Send', `data-send data-focus="send-chat" ${sending ? 'aria-disabled="true"' : ''}`, 'primary')}</div></div>`;
}

// Chat on the wide left, steps on the right. Stacked: the current step, then the chat.
function talkView(ctx, run, level, chat, live) {
  const { open, talk = {} } = ctx;
  const all = open.has('steps');
  const first = firstDifference(run.steps);
  const current = !live && first >= 0 ? first : run.steps.length - 1;
  const asked = open.has('ask');
  return `<section class="panel-chart"><div class="ex-body"><div class="ex-cols" data-live>
    <div class="ex-now" ${all ? 'data-all' : ''}>
      <h2 class="sub">Steps</h2>
      ${live ? '' : `<p class="chips">${verdict(run)}<span class="quiet">${longDate(run.day)}</span></p>`}
      ${run.steps.length ? stepList(run, open, live, current) : '<p class="note-card quiet">Steps appear here as your agent reaches them.</p>'}
      ${run.steps.length > 1 ? `<div class="all-steps">${actions(button(all ? 'Show current step only' : 'Show all steps', `data-disclose="steps" data-focus="steps" aria-expanded="${all}"`))}</div>` : ''}
    </div>
    <div class="ex-chat">
      <button type="button" class="ex-request" data-disclose="ask" data-focus="ask" aria-expanded="${asked}"><strong>Level ${run.tier} · ${esc(level?.name ?? run.prompt.name)}</strong><span>${esc(run.prompt.text)}</span></button>
      ${level?.also ? `<p>${chip('Also sent, not scored')} ${esc(level.also)}</p>` : ''}
      ${chatList(chat, talk, !live, run.state === 'partial')}
    </div>
  </div></div></section>`;
}

// What can be done now, in one bar that stays at the bottom of the tab. Nothing where nothing can be done.
function actionBar({ report }, ready, level, chosen, more = '') {
  const now = report.exercise?.current;
  const bar = (text, buttons) => `<div class="bar ex-bar"><p>${esc(text)}</p>${actions(buttons)}</div>`;
  if (now?.state === 'running') {
    const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(now.startedAt)) / 60000));
    const decision = now.decision ? button(now.decision.label, `data-open="${esc(now.decision.job)}" data-decision="${esc(now.decision.decisionID)}" data-focus="exercise-decision"`, 'need') : '';
    const finish = now.finish ? button('Finish exercise', `data-exercise="finish" data-id="${esc(now.id)}" data-focus="finish"`, 'primary') : '';
    return bar(`Running for ${minutes} min`, `${decision}${finish}${button('Stop exercise', `data-exercise="stop" data-id="${esc(now.id)}" data-focus="stop"`, 'danger')}`);
  }
  if (!ready || level.closed) return '';
  const done = now?.state === 'finished' ? report.practice.find((r) => r.id === now.id) : null;
  const picked = level.choices.find((c) => c.id === chosen)?.name ?? 'Random';
  return bar(`Level ${level.tier} · ${picked}`, `${more}${done ? button('Same prompt again', `${starts(done.tier, done.prompt.id)} data-focus="again"`) : ''}${button('Start exercise', `${starts(level.tier, chosen)} data-focus="start"`, 'primary')}`);
}

// Where the outcome of a check comes from, said before anyone starts.
const TRACKING = 'We check steps using project files and your approvals, not the agent’s word. Results keeps the date, request and outcome, never the chat or code.';

function exercisesTab(ctx) {
  const { report, level, choice, open } = ctx;
  const picker = report.picker;
  if (!picker) return '<div class="empty"><p class="quiet">Exercises aren’t available in this setup.</p></div>';
  const now = report.exercise?.current;
  const live = now?.state === 'running';
  const current = picker.levels.find((l) => l.tier === level) ?? picker.levels[0];
  // Only the server's report says an exercise can be started.
  const possible = report.exercise?.status === 'ready' && !picker.unsupported;
  const ready = possible && !current.closed;
  const chosen = choice.get(current.tier) ?? 'random';
  const dock = (inner) => (inner ? `<div class="ex-dock">${inner}</div>` : '');
  const done = now?.state === 'finished' ? report.practice.find((r) => r.id === now.id) : null;
  const run = live ? now : done && now.chat && !open.has(`setup:${done.id}`) ? done : null;
  if (run) {
    const chat = now.chat ?? { agent: 'working', messages: [] };
    const tier = picker.levels.find((l) => l.tier === run.tier) ?? current;
    const more = live ? '' : button('Choose another', `data-disclose="setup:${esc(run.id)}" data-focus="choose"`);
    return { body: talkView(ctx, run, tier, chat, live),
      bar: dock(`${live && chat.agent !== 'stopped' ? composer(ctx.talk ?? {}, run.cards) : ''}${actionBar(ctx, ready, tier, choice.get(tier.tier) ?? 'random', more)}`) };
  }
  const pick = (id, title, next) => tile(ready ? { title, next, status: chosen === id ? chip('Selected', 'info') : '',
    attrs: `data-choice="${esc(id)}" data-focus="choice-${esc(id)}" aria-pressed="${chosen === id}"` } : { title, next });
  // Where nothing can be started there is no bar, only the reason.
  const start = () => (ready ? '' : possible ? '<h2 class="sub">3. Start</h2><p>You can’t start this level. Choose another.</p>' : picker.unsupported ? '' : `<h2 class="sub">3. Start</h2><p>${report.exercise?.status === 'linux_only' ? 'Exercises run only on Linux or WSL 2.' : 'Exercises aren’t available in this setup.'}</p>`);
  const setup = `<div class="ex-setup">
    <p>${TRACKING}</p>
    ${ready ? '' : `<h2 class="sub">How exercises work</h2>
    <ol class="how">${HOW.map((step) => `<li>${step}</li>`).join('')}</ol>`}
    <h2 class="sub">1. Choose a level</h2>
    <ul class="cards levels">${picker.levels.map((l) => tile({ title: `Level ${l.tier} · ${l.name}`, status: l.tier === current.tier ? chip('Selected', 'info') : '',
    body: l.time.flatMap(timing).map((line) => `<span class="card-meta">${esc(line)}</span>`).join(''), attrs: `data-level="${l.tier}" data-focus="level-${l.tier}" aria-pressed="${l.tier === current.tier}"` })).join('')}</ul>
    <p class="explain">${picker.levels.some((l) => l.time.some((t) => t.measured?.runs)) ? '“Here” means measured in this project. ' : ''}Estimates aren’t limits. Exercises use your own API key. Paid models cost money.</p>
    <h2 class="sub">2. Read the request</h2>
    <ul class="cards levels">${pick('random', 'Random', 'One of these three is drawn when an exercise starts.')}${current.choices.map((c) => pick(c.id, c.name, c.prompt)).join('')}</ul>
    ${current.also ? `<p>${chip('Also sent, not scored')} ${esc(current.also)}</p>` : ''}
    ${start()}
  </div>`;
  return { bar: dock(actionBar(ctx, possible, current, chosen)), body: `<section class="panel-chart">
    ${report.exercise?.leftovers?.length ? `<div class="notice"><p>The practice folder couldn’t be deleted: ${esc([...new Set(report.exercise.leftovers)].join(', '))}. The next exercise tries again.</p></div>` : ''}
    ${picker.unsupported ? `<div class="notice">${icon('unavailable')}<div><strong>Practice unsupported</strong><p>${esc(picker.unsupported)} Setup checks and Analytics work as usual.</p></div></div>` : ''}
    <div class="ex-body"><div class="ex-cols">${setup}<div class="ex-now">${currentExercise(ctx)}</div></div></div>
  </section>` };
}

function exerciseRuns({ report }) {
  const results = report.practice ?? [];
  return `<section class="panel-chart"><h2>Exercises you ran</h2>
    ${results.length ? `<p class="key">${Object.values(MARKS).map(([mark, name]) => `<span>${icon(mark)}${name}</span>`).join('')}</p>${grid(results.map(resultCard))}`
    : '<div class="empty"><p class="quiet">No exercise has been run.</p></div>'}
  </section>`;
}

// ---------- The side panel ----------

function find(report, sheet) {
  const [kind, id] = String(sheet).split(':');
  const list = { gap: report.setup?.gaps, unchecked: report.setup?.unchecked, notneeded: report.setup?.notRelevant, run: report.history, practice: report.practice }[kind];
  const item = list?.find((entry) => entry.id === id);
  return item ? { kind, item } : null;
}
export const hasSheet = (report, sheet) => Boolean(report && report.available !== false && sheet && find(report, sheet));

// What to do about a check that couldn't run: the agent's message, and checking again.
function uncheckedActions(item, busy) {
  if (/^Nothing to do/.test(item.next)) return '';
  const again = button(busy ? 'Checking…' : 'Check again', `data-recheck data-focus="sheet-recheck" ${busy ? 'aria-disabled="true"' : ''}`, 'primary');
  // Where checking again is all there is, there is nothing to ask the agent.
  if (/^Check again[^.]*\.$/.test(item.next)) return actions(again);
  return copyBlock(`ask-check-${item.id}`, `A toolkit setup check, “${item.title}”, couldn’t run here. ${item.reason} What to do: ${item.next} Help me do that. ${SHOW_FIRST}`, 'Ask your agent to help.', 'Copy', again);
}

// The longer proof behind a step's one sentence: an exact quote, a command with its result, or files.
function proofBlock(proof) {
  if (proof?.kind === 'quote' && proof.text) return `<blockquote class="proof">${esc(proof.text)}</blockquote>`;
  if (proof?.kind === 'command' && proof.command) return `<pre class="proof"><code>$ ${esc(proof.command)}</code>${proof.result ? `\n${esc(proof.result)}` : ''}</pre>`;
  if (proof?.kind === 'files' && proof.files?.length) return `<ul class="proof">${proof.files.map((file) => `<li><code>${esc(file)}</code></li>`).join('')}</ul>`;
  return '';
}

const field = (label, value, kind = '') => `<div${kind}><dt>${label}</dt><dd>${value}</dd></div>`;

// One card per step, wherever steps are shown. Only steps reached are listed; while the exercise runs, one that
// nothing proves yet waits for the end. `open` holds which proofs are shown.
function stepList(run, open, live = false, current = -1) {
  const first = firstDifference(run.steps);
  return `<ol class="step-cards">${run.steps.map((s, i) => {
    const key = `proof:${run.id}:${i}`;
    const shown = open.has(key);
    const [mark, word] = live && s.status !== 'verified' && s.status !== 'different' ? ['closed', 'Checked at the end'] : MARKS[s.status];
    const proof = proofBlock(s.proof);
    const rest = [s.impact && field('Why it matters', esc(s.impact)), s.inspect && field('Look at', `<code>${esc(s.inspect)}</code>`), s.evidence && field('Evidence', esc(s.evidence))].filter(Boolean).join('');
    return `<li class="step-card" data-status="${s.status}" ${i === first ? 'data-first' : ''} ${i === current ? 'data-current' : ''}>
      <div class="step-head"><h3>Step ${i + 1}</h3><span class="mark-name">${icon(mark)}${word}</span>${i === first ? chip('First proven difference', 'bad') : ''}${s.source === 'agent' ? chip('Reported by your agent') : ''}</div>
      <dl class="step-pair">${field('Expected', esc(s.expected))}${field('What happened', esc(s.actual))}</dl>
      ${rest ? `<dl class="step-more">${rest}</dl>` : ''}
      ${proof ? `${shown ? proof : ''}${actions(button(shown ? 'Hide proof' : 'Show proof', `data-disclose="${esc(key)}" data-focus="proof-${i}" aria-expanded="${shown}"`))}` : ''}</li>`;
  }).join('')}</ol>`;
}

// `open` holds which proofs are shown.
export function evalSheet(report, sheet, open, { send, sent, busy } = {}) {
  const { kind, item } = find(report, sheet);
  const title = (text) => `<h2 id="panel-title" tabindex="-1">${esc(text)}</h2>`;
  const names = (heading, list, state, mark) => `<div class="note-card" data-state="${list.length ? state : 'quiet'}"><h3>${heading}</h3>${list.length ? `<ul class="passed">${list.map((n) => `<li>${icon(mark)}<span>${esc(n)}</span></li>`).join('')}</ul>` : '<p class="quiet">Nothing.</p>'}</div>`;
  if (kind === 'gap') {
    return `${title(item.title)}<p class="chips">${chip(item.level === 'blocker' ? 'Must fix' : 'Suggestion', item.level === 'blocker' ? 'bad' : 'warn')}${sentChip(item, sent)}</p>
      <p>${esc(item.effect)}</p><p>${esc(item.detail)}</p>
      ${fixButton(item, send, 'sheetfix')}`;
  }
  if (kind === 'unchecked') return `${title(item.title)}<p class="chips">${chip('Unchecked')}</p><p>${esc(item.reason)}</p><p>${esc(item.next)}</p>${uncheckedActions(item, busy)}`;
  if (kind === 'notneeded') return `${title(item.title)}<p class="chips">${chip('Not needed here')}</p><p>${esc(item.reason)}</p>`;
  if (kind === 'run') {
    return `${title(`Check on ${longDate(item.day)}`)}<p class="chips">${chip(found(item))}${rest(item)}${item.checksChanged ? chip('Checks changed', 'info') : ''}</p>
      <p class="quiet">Toolkit ${esc(item.version)} · instructions loaded every time: ${size(item.bytes)}</p>
      ${item.checksChanged ? '<p class="note-card">A toolkit update changed the checks, so nothing here counts as fixed or new.</p>' : `${names('Fixed since the check before', item.fixed, 'good', 'check')}${names('New since the check before', item.added, 'warn', 'info')}`}`;
  }
  return `${title(`Level ${item.tier} · ${item.prompt.name}`)}<p class="chips">${verdict(item)}<span class="quiet">${longDate(item.day)}</span></p>
    <p class="request">${esc(item.prompt.text)}</p>
    ${stepList(item, open)}
    ${item.more ? '<p class="note-card quiet">Later steps stay hidden until an exercise reaches them.</p>' : ''}
    <div class="note-card"><h3>Not checked</h3><p>Whether the code is correct, who did each part, and anything outside the project.${item.steps.some((s) => s.status === 'unchecked') ? ' Steps marked Unchecked above couldn’t be judged either way.' : ''}</p></div>`;
}

// ---------- The page ----------

const TABS = {
  status: { name: 'Status', intro: 'See whether the toolkit is set up properly in this project, and fix anything that isn’t.' },
  exercises: { name: 'Exercises', intro: 'Give an agent a practice task. Chat with it here. We check each step.' },
  results: { name: 'Results', intro: 'Look back at earlier exercises and setup checks.' },
};

// `ctx` is { load: {report, error, loading}, tab, busy, sheet, level, choice, open, talk: {sending, failed, format} }.
export function evals(ctx) {
  const tab = TABS[ctx.tab] ? ctx.tab : 'status';
  const head = `<header class="view-head"><h1 tabindex="-1" id="view-title">Evals</h1>
    <div class="stick"><nav class="segmented tabs" aria-label="Evals sections">${Object.entries(TABS).map(([id, t]) => button(t.name, `data-tab="${id}" data-focus="tab-${id}"${id === tab ? ' aria-current="page"' : ''}`)).join('')}</nav></div>
    <p class="lead">${TABS[tab].intro}</p></header>`;
  const { report, error } = ctx.load;
  if (error) return `${head}<div class="notice">${icon('unavailable')}<div><strong>Couldn’t read the setup checks</strong><p>${esc(error)}</p>${actions(button(ctx.busy ? 'Checking…' : 'Retry', `data-recheck data-focus="setup-action" ${ctx.busy ? 'aria-disabled="true"' : ''}`, 'primary'))}</div></div>`;
  if (!report) return `${head}<p class="quiet" role="status">Reading your setup…</p>`;
  const full = { ...ctx, report, level: ctx.level ?? report.picker?.tier ?? 0 };
  const shown = tab === 'exercises' ? exercisesTab(full) : tab === 'results' ? `${exerciseRuns(full)}${historySection(full)}` : setupSection(full);
  const { body = shown, bar = '' } = typeof shown === 'string' ? {} : shown;
  return `${head}<div class="report">${body}</div>${bar}`;
}
