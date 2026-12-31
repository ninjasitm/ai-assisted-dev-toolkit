// Shell, routing and events. Knows nothing about where data comes from: it is given a client.
import { analyticsActivation, analyticsReportWhenReady } from './client.js';
import { esc, button, clock, counted, pendingDecisions, needsCount, titleOf, kindOf, toResume, WAITING, STAGES, actions, repairSends, repairKey, remedy } from './ui.js';
import { icon, logo } from './icons.js';
import * as drafts from './drafts.js';
import { sync, isOptional, useStore, noteMerge } from './decision.js';
import { markdown } from './viewer.js';
import { panel, frame, head, createDocs, currentDecision, gateFor, staleReason } from './panel.js';
import { needs } from './views/needs.js';
import { jobs, jobResults, cleanupDialog } from './views/jobs.js';
import { pairing } from './views/pairing.js';
import { motion } from './motion.js';
import { dragScroll } from './drag-scroll.js';
import { analytics, listSheet, hasJob, isArchived } from './views/analytics.js';
import { timeSection, timeLink, archivedSheet } from './views/job-time.js';
import { evals, evalSheet, hasSheet, exerciseDialog, removeDialog, fixDialog, CHAT_SAYS, removalNotice, mergeChat } from './views/evals.js';
import { addDays, RANGES, span, windows } from './views/charts.js';
import { routeAddress } from './routes.js';

const THEMES = [['light', 'Light'], ['dark', 'Dark'], ['system', 'System']];
const VIEWS = { needs: { name: 'Needs you', icon: 'needs' }, jobs: { name: 'Jobs', icon: 'job' }, analytics: { name: 'Analytics', icon: 'chart' }, evals: { name: 'Evals', icon: 'checks' } };
// These tabs exist only where the jobs list says the server can answer them.
const OFFERED = ['analytics', 'evals'];
// The app fills its frame (a window, or a chat tool's panel), so the frame's width is the app's width.
// A scrollbar doesn't count against it.
const NAVBAR = 1366; // and below: the sidebar becomes a navbar
const HAMBURGER = 1024; // and below: views move into a full-screen menu
const COMPACT = 832; // and below, a phone: stacked cards, a job fills the panel, larger text and icon filters
// A phone keeps its own List or Board, a list until chosen there, so neither screen changes the other's.
const PHONE = { view: 'phoneView', needsView: 'phoneNeedsView' };

// Inside OpenChamber, "System" means the theme OpenChamber is showing. The panel entry tells us which.
let hostTheme = null;
let themeChanged = () => {};
export function setHostTheme(theme) {
  hostTheme = theme === 'light' || theme === 'dark' ? theme : null;
  themeChanged();
}

// Brings the line being typed into sight, above a phone's keyboard and below what is stuck at the top.
// A line already in sight moves nothing, however much of its box is not.
function reveal(field) {
  const style = getComputedStyle(field);
  const copy = field.cloneNode(); // the text up to the caret, laid out to find how far down its line is
  copy.removeAttribute('id');
  Object.assign(copy.style, { position: 'absolute', visibility: 'hidden', width: `${field.offsetWidth}px`, height: '0', minHeight: '0' });
  copy.value = `${field.value.slice(0, field.selectionEnd)}.`;
  field.after(copy);
  const end = copy.scrollHeight; // the line, and the padding under it
  copy.remove();
  const line = field.getBoundingClientRect().top + parseFloat(style.borderTopWidth) + end - field.scrollTop;
  const bottom = line + parseFloat(style.borderBottomWidth);
  const panel = field.closest('#panel');
  // Only the navbar lies over the page: the desktop's sidebar is beside it.
  const head = panel ? panel.querySelector('.panel-head') : document.querySelector('html[data-bar]:not([data-tall-bar]) .side');
  // On a phone a row of filters can be stuck below the bar.
  const stuck = panel ? null : document.querySelector('html[data-narrow] main .stick');
  const row = stuck && getComputedStyle(stuck).position === 'sticky' ? stuck.getBoundingClientRect().bottom : 0;
  const above = Math.max(0, head?.getBoundingClientRect().bottom ?? 0, row);
  const below = window.innerHeight - (parseFloat(document.documentElement.style.getPropertyValue('--keyboard')) || 0);
  const top = line - parseFloat(style.paddingBottom) - parseFloat(style.lineHeight);
  if (bottom > below) (panel ?? window).scrollBy(0, bottom - below);
  else if (top < above) (panel ?? window).scrollBy(0, top - above);
}

export function start(client, { inPanel = false } = {}) {
  const address = routeAddress(inPanel);
  const make = (id, attrs = {}) => {
    let el = document.getElementById(id);
    if (!el) {
      el = document.body.appendChild(document.createElement('div'));
      el.id = id;
      for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    }
    return el;
  };
  const appEl = make('app');
  dragScroll(appEl);
  const scrim = make('scrim', { hidden: '' });
  const panelEl = make('panel', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'panel-title', hidden: '' });
  const saidEl = make('said', { class: 'sr', role: 'status', 'aria-live': 'polite' });
  let dialogEl = document.getElementById('cleanup');
  if (!dialogEl) {
    dialogEl = document.body.appendChild(document.createElement('dialog'));
    dialogEl.id = 'cleanup';
    dialogEl.setAttribute('aria-labelledby', 'cleanup-title');
  }
  let viewsEl = document.getElementById('views');
  if (!viewsEl) {
    viewsEl = document.body.appendChild(document.createElement('dialog'));
    viewsEl.id = 'views';
    viewsEl.setAttribute('aria-label', 'Menu');
  }
  let paintedViews = '';
  const root = document.documentElement;
  const ui = { full: false, view: null, zoom: 1, trail: [], trigger: null, scroll: {}, seen: null, pick: null,
    loaded: new Set(), tab: new Map(), feedback: new Set(), answered: new Set() };
  const hidden = new Map(); // decision ID → the name of a file this screen can't show
  const local = {}; // settings changed here and not yet confirmed
  useStore(client.drafts);
  let narrow = window.innerWidth <= COMPACT;
  let bar = window.innerWidth <= NAVBAR;
  let folded = window.innerWidth <= HAMBURGER;
  let state = client.getState();
  let route = parse();
  ui.pick = route.pick;
  // The Analytics tab: the report on screen, what is opened in it, and where you were in it last.
  const fresh = () => ({ key: null, load: { report: null, error: '', loading: false }, seq: 0, open: new Set(), last: '', sort: 'long', enable: {} });
  let stats = fresh();
  // The Evals tab: its report, and the exercise level and request chosen on screen.
  const freshChecks = () => ({ read: false, load: { report: null, error: '' }, seq: 0, busy: false, open: new Set(), choice: new Map(), level: null, trigger: null, notice: null, sent: new Map(), talk: { draft: '', sending: null, failed: '', unsent: null, lost: false, heard: undefined, jump: false } });
  let checks = freshChecks();
  let note = null;
  let prefsError = '';
  let prefsCode = '';
  let prefsGeneration = 0;
  let prefsScreenGeneration = 0;
  let prefsTrigger = '';
  let noteTimer;
  let known = null; // decision IDs seen, to announce new ones
  let painted = '';
  let paintedPanel = '';
  let paintedPlace = '';
  let canSendText = Boolean(client.canSendText?.());
  let seenQueueNotice = '';
  let visibleQueueNotice = '';
  let focusOutcome = false;
  let hadView = false;
  let showStale = false;
  let staleTimer = null;
  // Answers on their way, and answers accepted whose record hasn't been read back yet.
  const sending = new Set(); // incarnation and decision ID
  const unseen = new Map(); // incarnation → decision ID
  const answeredHere = new Map(); // incarnation → the last decision answered in this window
  const sendKey = (job, d) => `${job.incarnation}|${d.decisionID}`;
  let menu = null; // the button that opened a menu: 'theme', or a half of Actions
  let cleanup = null; // the open archive or delete dialog
  let ask = null; // the open start or stop question for an exercise
  const docs = createDocs(client, () => renderPanel());

  const prefs = () => ({ ...state.preferences, ...local });
  // What this screen shows. What is saved stays as each screen chose it.
  const shown = () => (narrow ? { ...prefs(), view: prefs().phoneView ?? 'list', needsView: prefs().phoneNeedsView ?? 'list' } : prefs());
  function savePrefs(change, request = change) {
    Object.assign(local, change);
    render();
    // A settings file that can't be written is left alone; the change lasts until this is closed.
    if (!state.writable) return;
    const generation = prefsGeneration;
    const screen = prefsScreenGeneration;
    const trigger = prefsTrigger;
    client.savePreferences(request).then(() => {
      if (generation !== prefsGeneration) return;
      for (const [key, value] of Object.entries(change)) if (local[key] === value) delete local[key];
      prefsError = '';
      render();
    }, (error) => {
      if (generation !== prefsGeneration || screen !== prefsScreenGeneration) return;
      prefsTrigger = trigger;
      prefsCode = error?.code ?? '';
      prefsError = `Your setting wasn’t saved.${error?.message ? ` ${error.message}` : ''}`;
      saidEl.textContent = prefsError;
      render();
    });
  }

  function parse() {
    const [path, search = ''] = address.hash.replace(/^#\/?/, '').split('?');
    const parts = path.split('/').filter(Boolean);
    const view = VIEWS[parts[0]] ? parts[0] : 'needs';
    const item = parts[1] === 'item' ? parts[2] : null;
    const rest = item ? parts.slice(3) : [];
    const after = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] ?? null : null);
    return { view, item, pick: after('for'), doc: after('doc'), query: new URLSearchParams(search) };
  }
  const hashFor = ({ view = route.view, item = null, pick = null, doc = null, query = route.query } = {}) => {
    const q = query.toString();
    return `#/${view}${item ? `/item/${item}` : ''}${item && pick ? `/for/${pick}` : ''}${doc ? `/doc/${doc}` : ''}${q ? `?${q}` : ''}`;
  };
  // A job opened from Evals is the running exercise's; the address says which.
  const inExercise = () => (route.view === 'evals' && route.item ? route.query.get('x') : null);
  const go = (target) => address.go(hashFor(target));
  const place = (r) => `${r.item}/${r.doc ?? ''}`;
  // An answered decision is not offered again while the record catches up.
  function openJob() {
    const job = state.job && state.job.id === route.item ? state.job : null;
    const mine = job && unseen.get(job.incarnation);
    if (!mine) return job;
    if ((job.history ?? []).some((entry) => entry.decisionID === mine)) { unseen.delete(job.incarnation); return job; }
    return { ...job, pending: (job.pending ?? []).filter((d) => d.decisionID !== mine) };
  }

  // Rebuild part of the page without losing focus, caret or scroll position.
  function paint(container, html, slots = []) {
    const { scrollLeft: across, ariaLabel: scrolled } = container.querySelector('.board') ?? {};
    const active = container.contains(document.activeElement) ? document.activeElement : null;
    const key = active?.dataset.focus ?? (active?.id ? `#${active.id}` : null);
    const caret = active && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
    const scroll = container.querySelector('[data-scroll]')?.scrollTop;
    container.innerHTML = html;
    slots.forEach((node, i) => container.querySelector(`[data-slot="${i}"]`)?.replaceWith(node()));
    if (canSendText) for (const el of container.querySelectorAll('[data-copy]')) {
      const id = el.dataset.copy;
      if (!/^copy-(tell-|resume$|followup$|adopt-|ask-)/.test(id)) continue;
      el.dataset.sendText = id;
      delete el.dataset.copy;
      el.querySelector('span').textContent = 'Send to chat';
      const help = el.closest('.command')?.querySelector('p');
      if (help && /copy/i.test(help.textContent)) help.textContent = help.textContent
        .replace('Your agent isn’t connected, so copy this to it.', 'Your agent isn’t connected. Send this to a chat in this project.')
        .replace('Copy this to it.', 'Send this to it.')
        .replace('copy all of this into your agent', 'send all of this to your agent');
    }
    if (across) { const board = container.querySelector('.board'); if (board?.ariaLabel === scrolled) board.scrollLeft = across; }
    if (scroll) { const el = container.querySelector('[data-scroll]'); if (el) el.scrollTop = scroll; }
    if (key) {
      const el = (key.startsWith('#') ? container.querySelector(key) : container.querySelector(`[data-focus="${key}"]`)) ?? container.querySelector('[data-focus="outcome"], #panel-title, #view-title');
      el?.focus({ preventScroll: true });
      if (caret && el?.setSelectionRange && caret[0] != null) el.setSelectionRange(...caret);
    }
  }

  function watchStale() {
    if (state.stale && state.error?.code === 'stale') {
      staleTimer ??= setTimeout(() => { showStale = true; render(); }, 3000);
      return;
    }
    clearTimeout(staleTimer);
    staleTimer = null;
    showStale = state.stale;
  }

  // Without the server's say-so, a tab's address shows Needs you.
  const current = () => (OFFERED.includes(route.view) && !state.view?.[route.view] ? 'needs' : route.view);
  const rangeNow = () => (RANGES[route.query.get('r')] ? route.query.get('r') : 'week');
  const toNow = () => (/^\d{4}-\d{2}-\d{2}$/.test(route.query.get('to') ?? '') ? route.query.get('to') : 'latest');

  // Read when the tab is opened, the period changes, or on Refresh. Never on the job poll.
  async function readStats(force, announceRange = true) {
    if (current() !== 'analytics' || !state.view) { if (!route.item) stats.key = null; return; }
    const key = `${rangeNow()}|${toNow()}`;
    if (key === stats.key && !force) return;
    if (stats.reading) { stats.queued = true; return; }
    stats.reading = true;
    stats.key = key;
    const seq = (stats.seq += 1);
    const mine = stats;
    mine.load = { report: mine.load.report, error: '', loading: true };
    let next;
    try {
      const active = () => mine === stats && seq === mine.seq && current() === 'analytics' && state.paired;
      const report = await analyticsReportWhenReady(() => client.analytics(rangeNow(), toNow()), active, () => {
        mine.load = { ...mine.load, waiting: true };
        saidEl.textContent = 'Analytics is getting ready'; render();
      });
      if (!active()) {
        mine.reading = false;
        if (mine === stats && mine.queued && current() === 'analytics') { mine.queued = false; readStats(true); }
        return;
      }
      next = { report, error: '', loading: false };
    } catch (error) { next = { report: mine.load.report, error: error.message, errorCode: error.code, loading: false }; if (mine === stats && seq === mine.seq && current() === 'analytics') saidEl.textContent = `${mine.enable.on ? 'Analytics is on. ' : ''}${error.message}`; }
    mine.reading = false;
    if (mine !== stats) return;
    if (seq !== mine.seq) {
      if (mine.queued && current() === 'analytics') { mine.queued = false; readStats(true); }
      return;
    }
    if (mine.queued) { mine.queued = false; readStats(true); return; }
    mine.load = next;
    if (!next.error && next.report?.enabled === false) mine.enable.on = false;
    mine.range = key.split('|')[0];
    if (announceRange && next.report?.enabled) {
      const at = windows(mine.range, next.report.end);
      saidEl.textContent = `Showing ${span(at.from, at.to)}`;
    }
    render();
  }

  async function enableAnalytics() {
    const mine = stats;
    if (mine.enable.busy || mine.reading || (mine.load.errorCode !== 'analytics_settings' && (mine.enable.on || mine.load.report?.enabled))) return;
    mine.enable = { busy: true }; render();
    try {
      const attempt = mine.enable;
      const active = () => mine === stats && mine.enable === attempt && current() === 'analytics' && state.paired;
      const result = await analyticsActivation(() => client.enableAnalytics(), active, () => {
        mine.enable.waiting = true;
        saidEl.textContent = 'Analytics is getting ready'; render();
      });
      if (!active() || !result) return;
      if (!result.enabled) { mine.enable = { blocked: Boolean(result.left) }; if (!mine.enable.blocked) mine.enable.error = true; render(); return; }
      mine.enable = { on: true };
      mine.load = { report: null, error: '', loading: true };
      saidEl.textContent = 'Analytics is on';
      render();
      await readStats(true, false);
      if (mine === stats && current() === 'analytics') {
        (mine.load.error ? document.querySelector('#main [data-period="refresh"]') : document.getElementById('view-title'))?.focus();
      }
    } catch (error) { if (mine === stats && current() === 'analytics') { mine.enable = error.code === 'analytics_erase_unfinished' ? { blocked: true, message: error.message } : { error }; saidEl.textContent = error.message || 'Couldn’t turn Analytics on.'; render(); } }
  }

  async function readChecks(recheck) {
    if (current() !== 'evals' || !state.view) { if (!route.item) checks.read = false; return; }
    // A running check is the newest answer there will be: nothing reads over it.
    if (checks.busy || (checks.read && !recheck)) return;
    checks.read = true;
    const mine = checks;
    const seq = (mine.seq += 1);
    mine.busy = recheck;
    if (recheck) { mine.notice = null; mine.sent.clear(); }
    let next;
    try { next = { report: await client.evals(recheck), error: '' }; }
    catch (error) { next = { report: null, error: error.message }; }
    if (mine !== checks || seq !== mine.seq) return;
    // A lost connection doesn't take the running chat off the screen.
    if (next.error && !recheck && mine.load.report?.exercise?.current?.state === 'running') next = mine.load;
    Object.assign(mine, { load: next, busy: false, read: current() === 'evals' });
    if (recheck) saidEl.textContent = next.error || 'Checked again';
    render();
    follow();
  }

  // Saved in the project at once, and the checks run again; a press takes it back.
  async function mark(id, notNeeded) {
    const mine = checks;
    mine.seq += 1; // nothing read before this is newer
    Object.assign(mine, { busy: true, notice: null });
    if (sheetId()) closeSheet(true);
    render();
    try {
      const report = await client.markNotNeeded({ project: mine.load.report.project, id, notNeeded });
      if (mine !== checks) return;
      mine.load = { report, error: '' };
      saidEl.textContent = notNeeded ? 'Marked not needed' : 'Suggested again';
    } catch (error) {
      if (mine !== checks) return;
      mine.notice = { title: error.message, names: [] };
      saidEl.textContent = error.message;
    }
    mine.busy = false;
    render();
    appEl.querySelector(`[data-focus="${notNeeded ? 'needed' : 'skip'}-${id}"]`)?.focus();
  }

  // A running exercise changes by itself, so what is new in it is read every second while it lasts.
  let following = null;
  function follow() {
    clearTimeout(following);
    if (checks.load.report?.exercise?.current?.state !== 'running') return;
    // Also while another view is open: the app is still here, and the server ends an exercise nobody asks about.
    following = setTimeout(async () => {
      if (!state.view) return;
      const mine = checks;
      const seq = mine.seq;
      try {
        const now = mine.load.report.exercise.current;
        const { current: next } = await client.exerciseNews(now.chat?.cursor ?? 0);
        const same = next?.state === 'running' && next.id === now.id;
        // Once it has ended, the whole report has the result and the full chat.
        const report = same ? { ...mine.load.report, exercise: { ...mine.load.report.exercise, current: { ...next, chat: mergeChat(now.chat, next.chat) } } } : await client.evals();
        if (mine !== checks || seq !== mine.seq) return;
        mine.load = { report, error: '' };
        mine.talk.lost = false;
        render();
      } catch {
        // The next one tries again.
        if (mine === checks && seq === mine.seq) { mine.talk.lost = true; render(); }
      }
      if (mine === checks) follow();
    }, 1000);
  }

  // The whole report again, after something that may have changed it. What is on screen stays if this fails.
  async function reread() {
    const mine = checks;
    const seq = (mine.seq += 1);
    try {
      const report = await client.evals();
      if (mine !== checks || seq !== mine.seq) return;
      mine.load = { report, error: '' };
      render();
    } catch { /* The next look says what holds. */ }
    if (mine === checks) follow();
  }

  // What the user typed goes to the agent; a waiting question takes it as its answer.
  function sendChat() {
    const mine = checks;
    const now = mine.load.report?.exercise?.current;
    const { talk } = mine;
    const text = talk.draft.trim();
    if (!text || talk.sending || now?.state !== 'running' || now.chat?.agent === 'stopped') return;
    if (new TextEncoder().encode(text).length > 8192) { talk.failed = 'Not sent. A message can be at most 8 KB.'; render(); return; }
    const question = now.chat?.messages.findLast((m) => m.kind === 'question' && !m.answered);
    // The same words sent again keep their ID, so a lost reply is never delivered twice.
    const messageID = talk.unsent?.text === text ? talk.unsent.messageID : `ui-${crypto.randomUUID()}`;
    talk.draft = '';
    deliver({ messageID, text }, { action: question ? 'reply' : 'send', id: now.id, ...(question ? { question: question.id } : {}), messageID, text });
  }

  // A prepared answer is named, never sent as text: the engine has the words.
  function sendCard(id) {
    const now = checks.load.report?.exercise?.current;
    const card = now?.cards?.find((c) => c.id === id);
    if (!card || checks.talk.sending || now.state !== 'running') return;
    deliver({ card: id, text: card.text }, { action: 'card', id: now.id, card: id });
  }

  async function deliver(sending, body) {
    const mine = checks;
    const { talk } = mine;
    Object.assign(talk, { sending, failed: '', jump: true });
    mine.seq += 1;
    render();
    try {
      const report = await client.exercise(body);
      if (mine !== checks) return;
      mine.seq += 1;
      mine.load = { report, error: '' };
      Object.assign(talk, { unsent: null, sending: null });
    } catch (error) {
      if (mine !== checks) return;
      // Without an answer it may have arrived: sending the same words again is then the user's own choice.
      const unknown = error.code === 'no_answer';
      Object.assign(talk, { sending: null, draft: sending.card ? talk.draft : talk.draft || sending.text,
        failed: unknown ? error.message : `Not sent. ${error.message}`, unsent: unknown ? null : sending });
      reread(); // a refusal may mean the question, the card or the exercise is gone
    }
    render();
    follow();
  }

  // The agent's text, formatted once by the same rules as documents: nothing in it is run, loaded or clickable.
  const formatted = new Map();
  function format(text) {
    if (!formatted.has(text)) {
      const box = document.createElement('div');
      box.append(markdown(text, {}, false));
      formatted.set(text, box.innerHTML);
    }
    return formatted.get(text);
  }

  // The chat is read at its newest end.
  const newest = () => { if (appEl.querySelector('.chat')) window.scrollTo(0, document.documentElement.scrollHeight); };

  function openAsk(body, from) {
    ask = { body, from, error: '', busy: false };
    paintAsk();
    dialogEl.showModal();
    dialogEl.querySelector('[data-focus="cancel"]').focus();
  }
  const paintAsk = () => {
    dialogEl.innerHTML = ask.remove ? removeDialog(ask) : exerciseDialog({ ...ask, exercise: checks.load.report?.exercise });
  };
  // Said once: a new message from the agent, or else a change in the exercise. Never the minutes ticking.
  function sayExercise() {
    if (current() !== 'evals' || !checks.load.report) return;
    const now = checks.load.report.exercise?.current;
    const key = now ? `${now.state}|${now.decision?.label ?? ''}` : '';
    const last = now?.chat?.messages.findLast((m) => m.from !== 'user' && m.kind !== 'tool');
    const before = checks.said;
    const heard = checks.talk.heard;
    checks.said = key;
    checks.talk.heard = last?.id ?? '';
    if (before === undefined) return;
    if (last && last.id !== heard) saidEl.textContent = `Agent: ${String(last.text ?? last.label).slice(0, 300)}`;
    else if (before !== key) {
      saidEl.textContent = now?.state === 'running' ? now.decision?.label ?? 'Exercise running'
        : now?.state === 'finished' ? 'Exercise finished' : 'Exercise stopped';
    }
  }
  // The fix of one check, shown in full. Nothing is sent before the button in it is pressed.
  function openFix(id, from) {
    const gap = checks.load.report?.setup?.gaps.find((g) => g.id === id);
    if (!gap) return;
    const fix = client.fix?.(id);
    const send = Boolean(client.sendFix && fix);
    ask = { gap: send ? { ...gap, prompt: fix.prompt } : gap, fix, send, from, session: null, note: '', busy: false, checks };
    dialogEl.innerHTML = fixDialog(ask);
    dialogEl.showModal();
    dialogEl.querySelector('[data-focus="cancel"]').focus();
    paintChat();
  }
  function openText(el, from) {
    const prompt = el.closest('.command')?.querySelector('pre')?.textContent;
    if (prompt === undefined || !client.textFix) return;
    const fix = client.textFix(prompt);
    ask = { gap: { title: 'Send to chat', effect: 'Review the message before sending it.', prompt: fix.prompt }, fix, send: true, text: true, from, session: null, note: '', busy: false, checks };
    dialogEl.innerHTML = fixDialog(ask);
    dialogEl.showModal();
    dialogEl.querySelector('[data-focus="cancel"]').focus();
    paintChat();
  }
  // Changed in place, so it is read out and focus and scrolling stay.
  function paintChat() {
    if (!ask?.send) return;
    const now = client.chat(ask.fix);
    if (ask.replace && (ask.session !== now.session || client.chatQueue?.().waiting?.token !== ask.replace)) {
      ask.replace = false;
      ask.replaceInvalid = true;
      ask.note = 'The waiting message or chat changed. Review before sending again.';
      dialogEl.querySelector('[data-focus="cancel"]')?.focus();
    }
    ask.session = now.session;
    const line = now.title ? `Open chat: “${now.title}”${now.why === 'busy' ? ' (busy)' : ''}.`
      : now.why === 'loading' ? 'Checking which chat is open.'
        : now.why === 'unnamed' ? 'The open chat has no name.' : 'No confirmed chat is available.';
    const destination = dialogEl.querySelector('.dialog-destination');
    if (destination.textContent !== line) destination.textContent = line;
    const status = dialogEl.querySelector('.dialog-error');
    const message = ask.replace ? 'Replace the message already waiting? Cancel keeps it.' : now.why && now.why !== 'loading' && now.why !== 'busy' ? CHAT_SAYS[now.why] : ask.note;
    if (status.textContent !== message) status.textContent = message;
    const run = dialogEl.querySelector('[data-focus="run"]');
    const mayQueue = Boolean(now.why === 'busy' && now.session && now.title && client.queueFix);
    const queuedChoice = Boolean(ask.replace || mayQueue);
    dialogEl.querySelector('[data-focus="copy"]').hidden = !ask.failed && !['none', 'unsupported', 'long', 'loading', 'unconfirmed', 'elsewhere', 'busy', 'unnamed', 'empty'].includes(now.why);
    run.toggleAttribute('aria-disabled', false);
    if ((now.why && !mayQueue) || ask.busy) run.setAttribute('aria-disabled', 'true');
    run.toggleAttribute('data-queue-action', queuedChoice);
    run.querySelector('span').textContent = ask.busy ? 'Sending…' : ask.replace ? 'Replace' : mayQueue ? 'Send when free' : 'Send to chat';
  }
  client.onChat?.(() => {
    const next = Boolean(client.canSendText?.());
    if (next !== canSendText) { canSendText = next; painted = ''; paintedPanel = ''; render(); renderPanel(); }
    if (ask?.send) paintChat();
    syncQueue();
  });
  // A new check result ends what "Sent to chat" said about the one before.
  const stamp = (report) => `${report?.checkedOn}|${report?.history?.at(-1)?.id}`;
  const sentNow = () => new Set([...checks.sent].filter(([, at]) => at === stamp(checks.load.report)).map(([id]) => id));
  async function sendFix() {
    const asked = ask;
    if (asked.busy || dialogEl.querySelector('[data-focus="run"]').hasAttribute('aria-disabled')) return;
    if (asked.replaceInvalid) {
      asked.replaceInvalid = false;
      paintChat();
      dialogEl.querySelector('[data-focus="cancel"]').focus();
      return;
    }
    const shown = asked.session;
    const now = client.chat(asked.fix);
    const waiting = client.chatQueue?.().waiting;
    if (waiting && !asked.replace) {
      asked.replace = waiting.token;
      paintChat();
      dialogEl.querySelector('[data-focus="cancel"]').focus();
      return;
    }
    const expected = asked.replace || undefined;
    if (expected && waiting?.token !== expected) {
      asked.replace = false;
      asked.replaceInvalid = true;
      asked.note = 'The waiting message changed. Review before sending again.';
      paintChat();
      return;
    }
    Object.assign(asked, { busy: true, note: '' });
    const at = stamp(asked.checks.load.report);
    paintChat();
    const admission = new AbortController();
    const page = address.hash;
    asked.admission = admission;
    const options = { signal: admission.signal, expected, replace: Boolean(expected), valid: () => ask === asked && dialogEl.open && address.hash === page };
    const result = now.why === 'busy' && client.queueFix
      ? await client.queueFix(asked.fix, shown, Boolean(expected), options)
      : await client.sendFix(asked.fix, shown, options);
    if (asked.admission === admission) asked.admission = null;
    asked.busy = false;
    if (result.queued) {
      if (ask === asked) closeAsk();
      saidEl.textContent = `Waiting to send to “${now.title}”.`;
      syncQueue();
    } else if (result.sent) {
      if (!asked.text) asked.checks.sent.set(asked.gap.id, at);
      render();
      renderPanel();
      if (ask === asked) closeAsk();
      saidEl.textContent = 'Sent to chat';
    } else if (ask === asked) {
      asked.failed = true;
      asked.note = CHAT_SAYS[result.why];
      paintChat();
    }
  }
  async function copyFix() {
    const asked = ask;
    let said = 'Copied';
    try { await client.copy(asked.gap.prompt); } catch { said = 'Couldn’t copy. Select the text.'; }
    if (ask !== asked) return;
    const status = dialogEl.querySelector('.dialog-error');
    status.textContent = '';
    if (asked.send) asked.note = said;
    status.textContent = said;
  }
  function openRemove(id, from) {
    const remove = (checks.load.report?.setup?.notRelevant ?? []).filter((topic) => id === 'all' || topic.id === id);
    if (!remove.length) return;
    checks.notice = null;
    render();
    const asked = { remove, from, project: checks.load.report.project, digest: null, error: '', busy: false };
    ask = asked;
    paintAsk();
    dialogEl.showModal();
    dialogEl.querySelector('[data-focus="cancel"]').focus();
    confirmation(asked);
  }
  // Remove stays off until the server has handed out its confirmation for what is shown.
  async function confirmation(asked) {
    let handed;
    try { handed = await client.previewRemove({ project: asked.project, topics: asked.remove }); }
    catch (error) {
      if (ask !== asked) return;
      if (refused(error)) return startOver(error.message);
      asked.error = error.message;
    }
    if (ask !== asked) return;
    asked.digest = handed?.digest ?? null;
    const held = document.activeElement?.dataset.focus ?? 'cancel';
    paintAsk();
    dialogEl.querySelector(`[data-focus="${held}"]`)?.focus();
  }
  const refused = (error) => error.code === 'other_project' || error.code === 'expired';
  // The server won't take what was shown: say why and read the list again.
  async function startOver(message) {
    closeAsk();
    const mine = checks;
    await readChecks(true);
    if (mine !== checks) return;
    mine.notice = { title: message, names: [] };
    afterRemove(mine);
  }
  // The answer is shown even if the question was closed meanwhile: files may be gone.
  async function confirmRemove() {
    const asked = ask;
    if (asked.busy || !asked.digest) return;
    Object.assign(asked, { busy: true, error: '' });
    paintAsk();
    dialogEl.querySelector('[data-focus="run"]').focus();
    const mine = checks;
    mine.seq += 1; // nothing read before this is newer
    mine.busy = true;
    render();
    let report;
    try { report = await client.removeUnneeded({ project: asked.project, digest: asked.digest, topics: asked.remove }); }
    catch (error) {
      if (mine !== checks) return;
      mine.busy = false;
      if (refused(error)) await startOver(error.message);
      else if (error.uncertain) {
        if (ask === asked) closeAsk();
        await readChecks(true);
        mine.notice = removalNotice({ unknown: true });
        afterRemove(mine);
      } else {
        // The confirmation is spent, so a retry needs a new one.
        Object.assign(asked, { busy: false, error: error.message, digest: null });
        confirmation(asked);
        if (ask === asked) paintAsk();
        render();
      }
      return;
    }
    if (mine !== checks) return;
    Object.assign(mine, { load: { report, error: '' }, busy: false, notice: removalNotice(report.removal) });
    if (ask === asked) closeAsk();
    afterRemove(mine);
    follow();
  }
  // The card pressed may be gone: focus goes to what happened, else to the next one, else to the title.
  function afterRemove(mine) {
    render();
    saidEl.textContent = mine.notice?.title ?? 'Removed';
    (appEl.querySelector('[data-removal]') ?? appEl.querySelector('[data-remove]') ?? document.getElementById('view-title'))?.focus();
  }
  function closeAsk() {
    if (!ask) return;
    const { from } = ask;
    ask.admission?.abort();
    ask = null;
    // Opened from the cleanup dialog: back to it, on the button it was opened with.
    if (cleanup && dialogEl.open) {
      paintCleanup();
      dialogEl.querySelector(`[data-focus="${from}"]`)?.focus();
      return;
    }
    if (dialogEl.open) dialogEl.close();
    dialogEl.replaceChildren();
    (appEl.querySelector(`[data-focus="${from}"]`) ?? panelEl.querySelector(`[data-focus="${from}"]`) ?? appEl.querySelector('.ex-bar [data-focus]') ?? document.getElementById('view-title'))?.focus();
  }
  async function confirmAsk() {
    if (ask.remove) return confirmRemove();
    if (ask.gap) return sendFix();
    const asked = ask;
    if (asked.busy) return;
    // The key is read once, leaves the field at once and is kept nowhere.
    const box = dialogEl.querySelector('#exercise-key');
    const key = box?.value.trim();
    if (box) {
      const wrong = !key ? 'Paste an API key first.' : /^sk-[\x21-\x7e]{8,509}$/.test(key) ? '' : 'That doesn’t look like an API key. Paste the whole key.';
      box.value = '';
      if (wrong) { asked.error = wrong; paintAsk(); dialogEl.querySelector('#exercise-key').focus(); return; }
    }
    Object.assign(asked, { busy: true, error: '' });
    paintAsk();
    dialogEl.querySelector('[data-focus="run"]').focus();
    const mine = checks;
    try {
      const report = await client.exercise({ ...asked.body, ...(key ? { key } : {}) });
      if (mine !== checks) return;
      mine.seq += 1;
      mine.load = { report, error: '' };
      mine.talk.lost = false;
      render();
      if (ask === asked) closeAsk();
      follow();
    } catch (error) {
      if (ask !== asked) return;
      asked.busy = false;
      asked.error = error.message;
      paintAsk();
      dialogEl.querySelector('#exercise-key, [data-focus="cancel"]').focus();
      // A lost answer may still have started or stopped it: the report says.
      await reread();
      const now = checks.load.report?.exercise?.current;
      if (ask === asked && error.uncertain && (now?.state === 'running') === (asked.body.action === 'start')) closeAsk();
    }
  }
  const checksPage = () => evals({ ...checks, sent: sentNow(), send: Boolean(client.sendFix), talk: { ...checks.talk, format }, tab: route.query.get('t'), sheet: sheetId() });
  // Analytics and Evals show details in the side panel: a list, or one thing. It is kept in the address, so Back closes it.
  const sheetId = () => {
    if (route.item) return null;
    const id = route.query.get('o');
    if (current() === 'evals') return hasSheet(checks.load.report, id) ? id : null;
    if (current() !== 'analytics' || !stats.load.report?.enabled) return null;
    if (hasJob(stats.load.report, id)) return `job:${id}`;
    return route.query.get('s') ? `list:${route.query.get('s')}` : null;
  };
  let sheetTrigger = null;
  let lastSheet = null;
  let listPlace = null; // where the list was when a job was opened from it
  const focusTrigger = () => (appEl.querySelector(`[data-focus="${CSS.escape(sheetTrigger ?? '')}"]`) ?? document.getElementById('view-title'))?.focus({ preventScroll: true });
  const queryWith = (changes) => {
    const query = new URLSearchParams(route.query);
    for (const [name, value] of Object.entries(changes)) if (value) query.set(name, value); else query.delete(name);
    return query;
  };
  // Closes whatever these tabs have open over the page. `stay` leaves focus where the keyboard just put it.
  function closeSheet(stay) {
    const query = queryWith({ s: '', o: '', x: '' });
    const decision = current() === 'evals' && route.item;
    if (route.item) client.open(null);
    Object.assign(ui, { trail: [], full: false, scroll: {}, seen: null, pick: null });
    route = { ...route, item: null, pick: null, doc: null, query };
    listPlace = null;
    address.push(null, hashFor());
    docs.clear();
    render();
    if (stay) return;
    // From an exercise's decision: back to the card or button it was opened from, or where one types.
    if (decision) (appEl.querySelector(`[data-focus="${CSS.escape(ui.trigger ?? '')}"]`) ?? appEl.querySelector('#chat-box') ?? document.getElementById('view-title'))?.focus({ preventScroll: true });
    else focusTrigger();
  }

  function openSheet(id, from) {
    sheetTrigger = from;
    go({ query: queryWith({ o: id }) });
  }

  function checksClick(el, data) {
    if (el.getAttribute('aria-disabled') === 'true') return true;
    // The tab is in the address, so reload, Back and a shared link keep it.
    if (data.tab) go({ query: new URLSearchParams(data.tab === 'status' ? '' : { t: data.tab }) });
    else if (data.sheet || data.sel) openSheet(data.sheet || data.sel, data.focus);
    else if (data.recheck !== undefined) { readChecks(true); render(); }
    else if (data.remove !== undefined) openRemove(data.remove, data.focus);
    else if (data.fix) openFix(data.fix, data.focus);
    else if (data.notNeeded) mark(data.notNeeded, true);
    else if (data.needed) mark(data.needed, false);
    else if (data.send !== undefined) sendChat();
    else if (data.card) sendCard(data.card);
    else if (data.fill) {
      // The box is filled; sending stays the user's own act.
      const question = checks.load.report.exercise?.current?.chat?.messages.find((m) => m.id === data.fill);
      const words = question?.options?.[Number(data.option)];
      if (words) { checks.talk.draft = words; render(); appEl.querySelector('#chat-box')?.focus(); }
    }
    else if (data.exercise === 'stop' || data.exercise === 'finish') openAsk({ action: data.exercise, id: data.id }, data.focus);
    else if (data.exercise) openAsk({ action: 'start', tier: Number(data.tier), prompt: data.prompt }, data.focus);
    else if (data.level) { checks.level = Number(data.level); render(); }
    else if (data.choice) {
      const level = checks.level ?? checks.load.report.picker.tier;
      checks.choice.set(level, data.choice);
      render();
      saidEl.textContent = `${el.querySelector('.card-title')?.textContent ?? el.textContent.trim()} selected`;
    } else if (data.jump) {
      const target = appEl.querySelector(`[data-section="${data.jump}"]`);
      target?.scrollIntoView({ block: 'start' });
      target?.focus({ preventScroll: true });
    } else if (data.disclose) {
      if (!checks.open.delete(data.disclose)) checks.open.add(data.disclose);
      render();
      renderPanel();
    } else return false;
    return true;
  }

  function jobTitles() {
    const known = new Map(state.view.jobs.map((j) => [j.id, j]));
    return {
      has: (id) => known.has(id),
      // The report carries no names: a job is its ID.
      name: (job) => (job ? job.id : 'Unknown job'),
    };
  }
  const statsContext = () => ({ report: stats.load.report, range: rangeNow(), sel: route.query.get('s') ?? '', sort: stats.sort, open: stats.open, live: { jobs: state.view.jobs, hidden } });
  function statsPage() {
    if (!route.item) stats.last = queryWith({ s: '', o: '' }).toString();
    return analytics({ ...statsContext(), enable: stats.enable, load: stats.load, range: stats.load.loading ? stats.range ?? rangeNow() : rangeNow(), latest: toNow() === 'latest',
      measure: route.query.get('m') === 'time' ? 'time' : 'count', unit: route.query.get('u') === 'tokens' ? 'tokens' : 'cost', titles: jobTitles(), narrow,
      resume: state.view.jobs.filter((job) => toResume(job)).length });
  }

  // The choices live in the address. Choosing other dates or numbers closes the panel.
  function setStats(changes) {
    if (route.item) client.open(null);
    route = { ...route, item: null, pick: null, doc: null, query: queryWith({ ...changes, s: '', o: '' }) };
    address.replace(null, hashFor());
    render();
  }

  // A job named in a list or on the page: its own page where there is one, otherwise its times.
  function showJob(id, from, own) {
    if (own) { sheetTrigger = from; listPlace = null; }
    else listPlace = { id: `list:${route.query.get('s')}`, scroll: panelEl.querySelector('[data-scroll]')?.scrollTop ?? 0, focus: from };
    const gone = isArchived(stats.load.report, id) || !state.view.jobs.some((j) => j.id === id);
    go({ item: gone ? null : id, query: queryWith({ o: gone ? id : '', ...(own ? { s: '' } : {}) }) });
  }

  function statsClick(el, data) {
    const report = stats.load.report;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    if (data.sheet) showJob(data.sheet, data.focus, data.own !== undefined);
    else if (data.sort) { stats.sort = data.sort; render(); }
    else if (data.range) setStats({ r: data.range });
    else if (data.period === 'refresh') { readStats(true); render(); }
    else if (data.period && report) {
      const step = RANGES[rangeNow()].days;
      const newest = rangeNow() === 'day' ? report.today : addDays(report.today, -1);
      let to = data.period === 'latest' ? '' : addDays(report.end, data.period === 'earlier' ? -step : step);
      if (to && to >= addDays(report.today, -1) && to >= newest) to = newest === report.today ? newest : '';
      if (to && to > newest) to = newest;
      setStats({ to });
    } else if (data.measure) setStats({ m: data.measure === 'time' ? 'time' : '' });
    else if (data.unit) setStats({ u: data.unit === 'tokens' ? 'tokens' : '' });
    else if (data.sel !== undefined) {
      // The same bar again closes its list.
      if (route.query.get('s') === data.sel && !route.item && !route.query.get('o')) { closeSheet(); return true; }
      stats.open.delete('all');
      sheetTrigger = data.focus;
      listPlace = null;
      go({ query: queryWith({ s: data.sel, o: '' }) });
    } else if (data.jump) {
      const target = appEl.querySelector(`[data-section="${data.jump}"]`);
      target?.scrollIntoView({ block: 'start' });
      target?.focus({ preventScroll: true });
    } else if (data.disclose) {
      if (!stats.open.delete(data.disclose)) stats.open.add(data.disclose);
      render();
    } else return false;
    return true;
  }

  // Fixed addresses: nothing about the project or its jobs goes with them. Icon only, so each says what it is on hover and focus.
  const outside = (url, kind, tip, mark) => `<a class="ext ${kind}" href="${url}" target="_blank" rel="noopener noreferrer" data-external="${url}" data-focus="${kind}" data-tip="${tip}" aria-label="${tip}, opens in a new tab">${mark}</a>`;
  const REPO = 'https://github.com/ninjasitm/ai-assisted-dev-toolkit';
  const extLinks = `${outside(`${REPO}#using-the-factory-app`, 'help-link', 'Help: read the guide on GitHub', icon('help'))}
    ${outside(`${REPO}/issues`, 'report-link', 'Report an issue on GitHub', icon('github'))}
    ${outside('https://ninjasitm.com/', 'site-link', 'Ninjas in the Machine website', logo)}`;

  function shell() {
    const { view } = state;
    const theme = prefs().theme;
    const tab = current();
    const waiting = needsCount(view, hidden);
    const nav = Object.entries(VIEWS).filter(([id]) => !OFFERED.includes(id) || view?.[id]).map(([id, item]) => {
      const count = id === 'needs' ? waiting : 0;
      return `<li><button type="button" class="nav-item" data-nav="${id}" data-focus="nav-${id}" ${tab === id ? 'aria-current="page"' : ''}>${icon(item.icon)}<span>${item.name}</span>${count ? `<span class="nav-count">${count}<span class="sr"> waiting</span></span>` : ''}</button></li>`;
    }).join('');
    // One button showing the current choice, opening the same kind of menu as Actions.
    const [themeId, themeName] = THEMES.find(([id]) => id === theme) ?? THEMES[2];
    const themeOpen = menu === 'theme';
    const themeMenu = `<div class="actions"><button type="button" class="ext theme-button" data-action="menu" data-focus="theme" data-tip="Theme: ${themeName}" aria-label="Theme: ${themeName}" aria-haspopup="menu" aria-expanded="${themeOpen}">${icon(themeId)}</button>
      ${themeOpen ? `<div class="menu" role="menu" aria-label="Theme">${THEMES.map(([id, name]) => `<button type="button" role="menuitemradio" aria-checked="${id === themeId}" tabindex="-1" class="menu-item" data-theme-choice="${id}" data-focus="menu-theme-${id}"><span>${name}</span>${id === themeId ? icon('check') : ''}</button>`).join('')}</div>` : ''}</div>`;
    const news = note ? button(note.text, `data-open="${esc(note.item)}" data-focus="note"`, 'news') : '';
    const checked = state.checkedAt ? ` Last checked ${clock(state.checkedAt)}.` : '';
    const retry = state.error?.reopen ? '' : actions(button('Retry', 'data-action="refresh" data-focus="refresh"', 'primary'));
    const stale = showStale && view ? `<div class="banner" role="status">${icon('info')}<span>Not updating. ${esc(state.error?.message ?? '')}${esc(checked)} Answering is off until it reconnects; drafts are kept.</span>${retry}</div>${remedy(state.error?.code)}` : '';
    const unsaved = view && !state.writable ? '<p class="saving">Settings can’t be saved, so changes last until you close this.</p>' : '';
    let body;
    if (view) body = tab === 'analytics' ? statsPage() : tab === 'evals' ? checksPage() : tab === 'jobs' ? jobs(view, route.query, shown(), hidden, Boolean(menu) && menu !== 'theme', narrow) : needs(view, hidden, client, shown(), narrow);
    else if (state.error) body = `<header class="view-head"><h1 tabindex="-1" id="view-title">${state.error.code === 'no_project' ? 'No project open' : 'Couldn’t load your jobs'}</h1><p class="lead">${esc(state.error.message)}</p></header>${remedy(state.error.code)}${retry}`;
    else body = '<header class="view-head"><h1 tabindex="-1" id="view-title">Factory jobs</h1><p class="lead" role="status">Loading your jobs…</p></header>';
    // Behind the navbar the views are a full screen of their own; beside the page they are the sidebar's.
    const views = `<nav aria-label="Views"><ul>${nav}</ul></nav>`;
    paintViews(folded ? `<button type="button" class="ext" data-action="views-close" data-focus="views-close" aria-label="Close menu" title="Close menu">${icon('close')}</button>${views}` : '');
    const opener = folded ? `<button type="button" class="ext views-open" data-action="views" data-focus="views-open" aria-haspopup="dialog" aria-label="Menu${waiting ? `, ${waiting} waiting` : ''}">${icon('menu')}${waiting ? `<span class="badge" aria-hidden="true">${waiting}</span>` : ''}</button>` : '';
    return `<div class="layout">
      <header class="side"><div class="side-row">
        ${opener}
        <div class="ext-links">${themeMenu}${extLinks}</div>
        <div class="project"><strong>${esc(view?.projectName ?? 'Factory jobs')}</strong></div>
        ${folded ? '' : views}
        <div class="foot">${bar ? '' : news}${bar ? '' : unsaved}</div>
      </div></header>
      <main id="main">${stale}${bar ? news : ''}${body}${bar ? unsaved : ''}${prefsError ? `<div class="banner prefs-error" data-pref-error><span>${esc(prefsError)}</span>${button('Dismiss', 'data-action="prefs-dismiss" data-focus="prefs-dismiss"', 'link')}</div>${remedy(prefsCode, 'prefs')}` : ''}</main></div>`;
  }

  function syncQueue() {
    if (!client.chatQueue) return;
    const { waiting, notice } = client.chatQueue();
    if (notice !== seenQueueNotice) {
      seenQueueNotice = visibleQueueNotice = notice;
      if (notice) saidEl.textContent = notice;
    }
    const target = !panelEl.hidden && appEl.inert ? panelEl : appEl.querySelector('main');
    const old = document.querySelector('[data-chat-queue]');
    const hadFocus = old?.contains(document.activeElement);
    const focusTitle = () => (target === panelEl ? panelEl.querySelector('#panel-title') : document.getElementById('view-title'))?.focus({ preventScroll: true });
    const text = waiting ? waiting.inFlight ? 'Sending to chat…' : `Waiting to send to “${waiting.title}”.` : visibleQueueNotice;
    if (!text) {
      old?.remove();
      if (hadFocus) focusTitle();
      return;
    }
    if (!target) return;
    if (old && old.parentElement === target && old.querySelector('span').textContent === text) return;
    old?.remove();
    const line = document.createElement('div');
    line.className = 'banner';
    line.dataset.chatQueue = '';
    const action = waiting ? waiting.inFlight ? '' : button('Cancel', 'data-action="queue-cancel" data-focus="queue-cancel"')
      : button('Dismiss', 'data-action="queue-dismiss" data-focus="queue-dismiss"');
    line.innerHTML = `<span>${esc(text)}</span>${action}`;
    target.prepend(line);
    if (hadFocus) {
      const next = line.querySelector('button');
      if (next) next.focus({ preventScroll: true }); else focusTitle();
    }
  }

  function paintViews(html) {
    if (!html && viewsEl.open) viewsEl.close();
    if (html !== paintedViews) { paintedViews = html; paint(viewsEl, html); }
  }
  // Opening it is a step in the history, so the browser's Back closes it.
  function openViews() {
    closeMenu(false);
    address.push({ views: true });
    viewsEl.showModal();
    (viewsEl.querySelector('[aria-current]') ?? viewsEl.querySelector('[data-nav]'))?.focus();
  }
  const toOpener = () => appEl.querySelector('[data-focus="views-open"]')?.focus({ preventScroll: true });
  // Closing takes its step out of the history, once. Choosing a view replaces that step instead.
  let leaving = false;
  const closeViews = () => {
    viewsEl.close();
    if (leaving || !address.state?.views) return;
    leaving = true;
    address.back();
    toOpener();
  };
  viewsEl.addEventListener('cancel', (event) => { event.preventDefault(); closeViews(); });
  // The browser can shut it by itself: a second Escape, or a window too wide for it.
  viewsEl.addEventListener('close', () => { if (!viewsEl.open) closeViews(); });
  address.onBack(() => { leaving = false; if (viewsEl.open && !address.state?.views) { viewsEl.close(); toOpener(); } });
  // Focus goes round inside it, and doesn't leave for the browser's own controls.
  viewsEl.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const all = [...viewsEl.querySelectorAll('button')];
    const edge = event.shiftKey ? all[0] : all.at(-1);
    if (document.activeElement === edge) { event.preventDefault(); all.at(event.shiftKey ? -1 : 0).focus(); }
  });
  function choose(view) {
    const target = { view, query: new URLSearchParams(view === 'analytics' ? stats.last : '') };
    if (!viewsEl.open) return go(target);
    if (view === current()) return closeViews();
    viewsEl.close();
    address.replace(null, hashFor(target));
    routeChanged();
  }

  // Keeps anything scrolled into view, by keyboard too, below the navbar.
  function measureBar() {
    const height = bar ? appEl.querySelector('.side')?.offsetHeight ?? 0 : 0;
    // Very large text on a phone, or an open keyboard: a bar that would take over a fifth of the room left
    // scrolls away with the page.
    const tall = height > (window.innerHeight - (parseFloat(root.style.getPropertyValue?.('--keyboard')) || 0)) / 5;
    root.toggleAttribute?.('data-tall-bar', tall);
    root.style.setProperty('--nav-h', `${tall ? 0 : height}px`);
    root.style.setProperty('--foot-h', `${appEl.querySelector('.ex-dock')?.offsetHeight ?? 0}px`);
  }

  // The message box keeps its words across repaints; they are never part of the markup.
  function fillBox() {
    const box = appEl.querySelector('#chat-box');
    if (!box) return;
    if (box.value !== checks.talk.draft) box.value = checks.talk.draft;
    grow(box);
  }

  function render() {
    state = client.getState();
    watchStale();
    root.toggleAttribute('data-narrow', narrow);
    root.toggleAttribute('data-bar', bar);
    const theme = prefs().theme === 'system' && hostTheme ? hostTheme : prefs().theme;
    if (theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
    const html = state.paired ? shell() : pairing(state);
    const had = appEl.querySelector('.chat')?.innerHTML;
    const atBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 48;
    if (html !== painted) {
      painted = html;
      // Cards that changed place travel there; nothing moves for the user's own choices.
      motion(appEl, saidEl, { jobs: state.view?.jobs, page: current(), project: state.view?.projectName, search: route.query.get('q') ?? '', context: [prefs(), narrow, bar] }, () => {
        paint(appEl, html);
        const notice = appEl.querySelector('[data-pref-error]');
        if (notice) {
          const row = appEl.querySelector('main .stick');
          if (row) row.after(notice);
          else appEl.querySelector('main')?.prepend(notice);
        }
        measureBar();
        // It opens at the newest message, and follows only someone who is already there.
        const chat = appEl.querySelector('.chat');
        if (chat && (checks.talk.jump || had === undefined || (atBottom && chat.innerHTML !== had))) {
          checks.talk.jump = false;
          fillBox(); // the box's height is part of where the end is
          measureBar();
          newest();
        }
      });
    }
    // Outside the repaint: a prepared answer changes the box without changing the markup.
    fillBox();
    placeMenu();
    sayExercise();
    if (state.paired) { readStats(false); readChecks(false); }
    if (!state.paired) return hidePanel();
    renderPanel();
    syncQueue();
    appEl.querySelectorAll('button.card[aria-current]').forEach((el) => el.removeAttribute('aria-current'));
    if (route.item) {
      const card = `button.card[data-open="${CSS.escape(route.item)}"]`;
      ((route.pick && appEl.querySelector(`${card}[data-decision="${CSS.escape(route.pick)}"]`)) || appEl.querySelector(card))?.setAttribute('aria-current', 'true');
    }
    // What the panel was opened from stays marked.
    for (const el of appEl.querySelectorAll('[data-own], [data-sheet].card')) el.removeAttribute('aria-current');
    const chosen = route.item ?? route.query.get('o');
    if (chosen && (current() === 'evals' || !route.query.get('s'))) {
      if (current() !== 'jobs' && current() !== 'needs') appEl.querySelector(`[data-sheet="${CSS.escape(chosen)}"]`)?.setAttribute('aria-current', 'true');
    }
    const job = route.item && state.view?.jobs.find((j) => j.id === route.item);
    document.title = `${job ? titleOf(job) : VIEWS[current()].name} · Factory jobs`;
    return undefined;
  }

  // On Analytics and Evals the panel floats over the page, which stays put and in use, unless there's no room or it is full screen.
  function framePanel(open) {
    const beside = open && !narrow && !ui.full && (current() === 'analytics' || current() === 'evals');
    panelEl.hidden = !open;
    scrim.hidden = !open || beside;
    appEl.inert = open && !beside;
    panelEl.setAttribute('aria-modal', String(!beside));
    panelEl.classList.toggle('full', open && ui.full);
    root.toggleAttribute('data-dock', beside);
    document.body.classList.toggle('panel-open', open && !beside);
  }

  function hidePanel() {
    framePanel(false);
    panelEl.replaceChildren();
    paintedPanel = '';
    lastSheet = null;
    syncQueue();
  }

  const context = () => ({
    docs, ui, state, hidden, showStale,
    sent: (job) => ({ id: job && unseen.get(job.incarnation), mine: job && answeredHere.get(job.incarnation) }),
    draft: (job, d) => drafts.read(client, state.view, job, d),
    // An exercise's decision is in no list: the report says whether its exercise still runs, and nothing else is offered next.
    nextJob: inExercise() ? undefined : state.view?.jobs.find((j) => j.id !== route.item && counted(j, hidden).length)?.id,
    exercise: inExercise() ? exerciseOf(inExercise()) : null,
  });
  function exerciseOf(id) {
    const { report } = checks.load;
    const now = report?.exercise?.current;
    return !report ? 'loading' : now?.state === 'running' && now.id === id ? 'running' : 'over';
  }

  function lockForm(job, d) {
    const formEl = panelEl.querySelector('form[data-decision]');
    if (!formEl || !job || !d) return;
    const busy = sending.has(sendKey(job, d));
    if (busy) {
      for (const input of formEl.querySelectorAll('input')) input.disabled = true;
      formEl.querySelector('textarea').readOnly = true;
      formEl.querySelector('[data-action="clear"]')?.setAttribute('aria-disabled', 'true');
      const send = formEl.querySelector('[data-action="send"]');
      send.setAttribute('aria-disabled', 'true');
      send.querySelector('span').textContent = 'Sending…';
      return;
    }
    const draft = drafts.read(client, state.view, job, d);
    if (draft.unsure && draft.sent?.decisionID === d.decisionID) formEl.querySelector('[data-role="error"]').textContent = draft.unsure;
  }

  function renderPanel() {
    state = client.getState();
    const sheet = state.paired ? sheetId() : null;
    if (sheet) return renderSheet(sheet);
    if (!route.item || !state.paired) return hidePanel();
    const job = openJob();
    const d = currentDecision(job, ui);
    if (d && (!ui.seen || ui.seen.id !== job.id || ui.seen.subject !== d.subjectID)) ui.seen = { id: job.id, subject: d.subjectID, digest: d.contentDigest };
    const opening = panelEl.hidden || lastSheet !== null;
    lastSheet = null;
    framePanel(true);
    const fromStats = current() === 'analytics';
    const time = fromStats && stats.load.report?.enabled ? { link: timeLink(statsContext(), route.item), section: timeSection(statsContext(), route.item) } : null;
    // Nothing changed, nothing repainted: preview frames would reload.
    const signature = JSON.stringify([time, context().exercise, route.query.get('s'), route.item, route.doc, job, job ? null : state.view?.jobs.length, showStale, state.error, docs.rev(), ui.full, ui.view, ui.zoom, ui.pick, ui.seen, ui.trail,
      [...ui.tab], [...ui.feedback], [...ui.answered], [...ui.loaded], context().nextJob,
      [...sending], [...repairSends], job && answeredHere.get(job.incarnation)]);
    if (signature === paintedPanel) {
      // Only whether it can be sent may have changed: update the controls without repainting.
      const formEl = panelEl.querySelector('form[data-decision]');
      if (formEl && job && d) sync(job, d, drafts.read(client, state.view, job, d), formEl, gateFor(docs, job, d, ui, staleReason(state)), true);
      lockForm(job, d);
      settle();
      return undefined;
    }
    paintedPanel = signature;
    // While the choices aren't pinned the panel itself scrolls, and repainting it would lose the place.
    const here = `${route.item}/${route.doc ?? ''}`;
    const scrolled = !opening && here === paintedPlace ? panelEl.scrollTop : null;
    paintedPlace = here;
    const { html, slots } = panel({ ...context(), time, ui: { ...ui, canBack: Boolean(route.doc) || ui.trail.length > 0 || Boolean(fromStats && route.query.get('s')) } }, job, route);
    const hadTitle = document.activeElement?.id === 'panel-title';
    const shownForm = panelEl.querySelector('form[data-decision]');
    const message = shownForm && { id: shownForm.dataset.decision, text: shownForm.querySelector('[data-role="error"]').textContent };
    paint(panelEl, html, slots);
    syncQueue();
    const nowForm = panelEl.querySelector('form[data-decision]');
    if (message && nowForm?.dataset.decision === message.id) nowForm.querySelector('[data-role="error"]').textContent = message.text;
    lockForm(job, d);
    const field = panelEl.querySelector('form textarea');
    if (field?.value) grow(field);
    settle();
    if (scrolled !== null) panelEl.scrollTop = scrolled;
    if (opening || hadTitle) panelEl.querySelector('#panel-title')?.focus({ preventScroll: true });
    if (focusOutcome && panelEl.querySelector('[data-focus="outcome"]')) {
      focusOutcome = false;
      const card = panelEl.querySelector('[data-focus="outcome"]');
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: 'nearest' });
    }
    // A file the decision needs that can't be shown at all moves it out of what's counted.
    if (job && d && state.view) {
      const gone = gateFor(docs, job, d, ui, staleReason(state)).gone;
      if (gone && !hidden.has(d.decisionID)) { hidden.set(d.decisionID, gone); render(); }
      else if (!gone && hidden.delete(d.decisionID)) render();
    }
    return undefined;
  }

  // Nothing comes between the question and its answer. While the content is short the choices follow it and
  // the job's tabs go below them; once it has to scroll they are pinned and the tabs end the scrolling part.
  // A short screen or a grown text box can leave the pinned bar too little room: then it is one scroll too.
  // Decided without the tabs, so changing tab never moves the choices.
  function settle(resized) {
    const box = panelEl.querySelector('.job-more');
    const bar = panelEl.querySelector('.bar');
    const page = panelEl.querySelector('.panel-body > .page');
    if (!box || !bar || !page) { panelEl.removeAttribute('data-flow'); return; }
    const body = page.parentElement;
    const at = [panelEl.scrollTop, body.scrollTop];
    const held = box.contains(document.activeElement) ? document.activeElement : null;
    const flowed = panelEl.hasAttribute('data-flow');
    panelEl.removeAttribute('data-flow');
    box.hidden = true;
    const fits = bar.scrollHeight <= bar.clientHeight + 1;
    const pinned = fits && body.scrollHeight > body.clientHeight + 1;
    box.hidden = false;
    if (pinned) { if (box.parentElement !== page) page.append(box); } else {
      panelEl.setAttribute('data-flow', fits ? '' : 'tight');
      if (box.previousElementSibling !== bar) bar.after(box);
    }
    [panelEl.scrollTop, body.scrollTop] = at;
    held?.focus({ preventScroll: true });
    // The box being typed in moved or grew, or the screen around it changed.
    const field = document.activeElement;
    if ((resized === true || flowed === pinned) && field?.matches('textarea') && bar.contains(field)) field.scrollIntoView({ block: 'nearest' });
  }
  // A box that grows while typing can push its line out of sight; settling may move it too.
  for (const type of ['click', 'input']) panelEl.addEventListener(type, ({ target }) => window.requestAnimationFrame?.(() => {
    settle();
    if (type === 'input' && target.matches('textarea') && target === document.activeElement) reveal(target);
  }));

  function renderSheet(id) {
    const changed = lastSheet !== id;
    lastSheet = id;
    framePanel(true);
    const back = current() === 'analytics' && id.startsWith('job:') && route.query.get('s');
    const body = current() === 'evals' ? evalSheet(checks.load.report, id, checks.open, { send: Boolean(client.sendFix), sent: sentNow(), busy: checks.busy })
      : id.startsWith('job:') ? archivedSheet(statsContext(), id.slice(4), jobTitles()) : listSheet(statsContext(), jobTitles());
    const html = frame(head(null, { ...ui, canBack: Boolean(back) }), body);
    if (html !== paintedPanel) { paintedPanel = html; paint(panelEl, html); }
    syncQueue();
    if (!changed) return undefined;
    const scroller = panelEl.querySelector('[data-scroll]');
    if (listPlace?.id === id) {
      scroller.scrollTop = listPlace.scroll;
      (panelEl.querySelector(`[data-focus="${CSS.escape(listPlace.focus)}"]`) ?? panelEl.querySelector('#panel-title'))?.focus({ preventScroll: true });
      listPlace = null;
    } else {
      scroller.scrollTop = 0;
      panelEl.querySelector('#panel-title')?.focus({ preventScroll: true });
    }
    return undefined;
  }

  function close() {
    if (inPanel) {
      if (route.doc) return go({ item: route.item, pick: route.pick });
      if (ui.trail.length) return go({ item: ui.trail.pop() });
      if ((route.item || route.query.get('o')) && current() === 'analytics' && route.query.get('s')) {
        ui.full = false;
        return go({ query: queryWith({ o: '' }) });
      }
    }
    if (current() === 'analytics' || current() === 'evals') return closeSheet();
    const id = route.item;
    Object.assign(ui, { trail: [], full: false, scroll: {}, seen: null, pick: null });
    ui.answered.clear();
    route = { ...route, item: null, pick: null, doc: null };
    address.push(null, hashFor());
    client.open(null);
    docs.clear();
    render();
    (appEl.querySelector(`[data-focus="${ui.trigger}"]`) || appEl.querySelector(`button.card[data-open="${CSS.escape(id)}"]`) || document.getElementById('view-title'))?.focus();
  }

  // ---------- Menus, and the archive or delete dialog ----------

  // Its left edge lines up with the button's, and moves only to stay in the window.
  function placeMenu() {
    const el = appEl.querySelector('.menu');
    if (!el) return;
    const button = el.parentElement.getBoundingClientRect();
    Object.assign(el.style, { left: '0px', top: '0px' });
    // In the navbar, "fixed" counts from the navbar rather than the window.
    const origin = el.getBoundingClientRect();
    const left = Math.max(8, Math.min(button.left, document.documentElement.clientWidth - origin.width - 8));
    Object.assign(el.style, { left: `${left - origin.left}px`, top: `${button.bottom + 4 - origin.top}px` });
  }
  const menuItems = () => [...appEl.querySelectorAll('.menu [role^="menuitem"]')];
  function openMenu(from, at = 0) {
    menu = from;
    render();
    menuItems().at(at)?.focus();
  }
  function closeMenu(restore) {
    if (!menu) return;
    const from = menu;
    menu = null;
    render();
    if (restore) appEl.querySelector(`[data-focus="${from}"]`)?.focus();
  }

  // Says so while there are names below the fold.
  function cue() {
    const el = dialogEl.querySelector('.dialog-list');
    el?.parentElement.toggleAttribute('data-more', el.scrollHeight - el.scrollTop - el.clientHeight > 4);
  }
  dialogEl.addEventListener('scroll', cue, true);

  function paintCleanup() {
    if (ask) return; // a message opened from it has the dialog; closing that brings it back
    paint(dialogEl, cleanupDialog(cleanup));
    // Sending takes over the dialog, so it waits for the cleanup to end. Copy stays.
    if (cleanup.busy) for (const el of dialogEl.querySelectorAll('[data-send-text]')) el.setAttribute('aria-disabled', 'true');
    cue();
    // Focus starts on Cancel, and never drops out of the dialog.
    if (document.activeElement === dialogEl || !dialogEl.contains(document.activeElement)) dialogEl.querySelector('[data-focus="cancel"]')?.focus();
  }

  function openCleanup(action) {
    const from = menu ?? 'actions';
    closeMenu(false);
    cleanup = { action, all: false, abandoned: false, plan: null, result: null, note: '', error: '', busy: false, from, titles: new Map(), seq: 0 };
    dialogEl.innerHTML = '';
    dialogEl.showModal();
    previewCleanup('');
  }

  function closeCleanup() {
    if (!cleanup) return;
    const { from } = cleanup;
    cleanup = null;
    if (dialogEl.open) dialogEl.close();
    dialogEl.replaceChildren();
    appEl.querySelector(`[data-focus="${from}"]`)?.focus();
  }

  // Looking changes nothing. Only the answer to the latest question is shown.
  async function previewCleanup(note, error = '') {
    const current = cleanup;
    const seq = (current.seq += 1);
    Object.assign(current, { plan: null, result: null, note, error: '', busy: false });
    paintCleanup();
    const { action, all, abandoned } = current;
    let plan = null;
    let problem = error;
    try { plan = await client.previewCleanup({ action, all, abandoned }); }
    catch (failure) { problem = failure.message; }
    if (cleanup !== current || current.seq !== seq) return;
    for (const job of state.view?.jobs ?? []) current.titles.set(job.id, titleOf(job));
    for (const entry of [...(plan?.jobs ?? []), ...(plan?.skipped ?? [])]) if (entry.feature) current.titles.set(entry.id, entry.feature);
    Object.assign(current, { plan, error: problem });
    paintCleanup();
  }

  async function runCleanup() {
    const current = cleanup;
    const { action, all, abandoned, plan } = current;
    if (current.busy || !plan?.jobs.length) return;
    Object.assign(current, { busy: true, error: '', note: '' });
    paintCleanup();
    let result;
    try { result = await client.runCleanup({ action, all, abandoned, digest: plan.digest }); }
    catch (failure) {
      if (cleanup !== current) return;
      // Never sent again by itself: look again and let the person decide.
      if (failure.code === 'changed') previewCleanup('The list changed while you were looking, so nothing was done. Check it again.');
      else if (failure.uncertain) previewCleanup('It may or may not have happened. This is what’s there now.');
      else { Object.assign(current, { busy: false, error: failure.message }); paintCleanup(); }
      return;
    }
    if (cleanup !== current) return;
    Object.assign(current, { busy: false, result });
    paintCleanup();
    if (!ask) dialogEl.querySelector('[data-focus="cancel"]')?.focus();
  }

  dialogEl.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (ask) { if (ask.gap || !ask.busy) closeAsk(); }
    else if (!cleanup?.busy) closeCleanup();
  });
  // Some browsers close on a second Escape whatever is asked.
  // A stopped browser dialog closes late, so only one that is really shut ends what was asked.
  dialogEl.addEventListener('close', () => { if (!dialogEl.open) { closeCleanup(); closeAsk(); } });

  // A decision that wasn't there before. Read out, and shown in the flow only when no job is open.
  function announce() {
    if (!state.view) return;
    const now = pendingDecisions(state.view.jobs, hidden).map((p) => ({ id: p.d.decisionID, ...p }));
    const fresh = known && now.find((item) => !known.has(item.id));
    known = new Set(now.map((item) => item.id));
    if (!fresh) return;
    const text = `${titleOf(fresh.job)}: ${WAITING[kindOf(fresh.d)]}`;
    saidEl.textContent = text;
    if (route.item) return;
    note = { item: fresh.job.id, text };
    clearTimeout(noteTimer);
    const fade = () => {
      if (appEl.querySelector('.news') === document.activeElement) { noteTimer = setTimeout(fade, 4000); return; }
      note = null;
      render();
    };
    noteTimer = setTimeout(fade, 10000);
  }

  address.onChange(routeChanged);
  function routeChanged() {
    // A one-time code is the client's business, not a page.
    if (address.hash && !address.hash.startsWith('#/')) return;
    const previous = route;
    route = parse();
    if (ask?.gap && hashFor(previous) !== hashFor(route)) closeAsk();
    if (previous.view !== route.view || previous.item !== route.item ||
        (route.view === 'evals' && previous.query.get('t') !== route.query.get('t'))) {
      prefsScreenGeneration++;
      prefsError = '';
    }
    if (previous.view === 'analytics' && route.view !== 'analytics') { stats.seq += 1; stats.enable = {}; stats.key = null; }
    menu = null;
    // A refusal has been read once the person leaves where it was said.
    if (route.view !== previous.view || (previous.item && !route.item)) for (const [key, entry] of repairSends) if (entry.error) repairSends.delete(key);
    const moved = route.item !== previous.item || route.pick !== previous.pick || route.doc !== previous.doc;
    if (moved) focusOutcome = false;
    ui.pick = route.pick;
    const body = () => panelEl.querySelector('[data-scroll]');
    if (moved && previous.item && body()) ui.scroll[place(previous)] = body().scrollTop;
    if (moved) { ui.view = null; ui.zoom = 1; }
    if (route.item !== previous.item) {
      ui.seen = null;
      ui.answered.clear();
      paintedPanel = '';
      docs.clear();
      client.open(route.item, inExercise());
    }
    if (route.item) note = null;
    if (!route.item) Object.assign(ui, { trail: [], full: false, scroll: {} });
    render();
    if (route.item && moved && state.paired) {
      // Coming back restores where you were and the card you left from.
      const back = previous.doc && !route.doc && previous.item === route.item;
      if (body()) body().scrollTop = back ? ui.scroll[place(route)] ?? 0 : 0;
      const from = back && panelEl.querySelector(`[data-focus="doc-${previous.doc}"]`);
      (from || panelEl.querySelector('#panel-title'))?.focus({ preventScroll: true });
    } else if (route.view !== previous.view) {
      window.scrollTo(0, 0);
      newest();
      document.getElementById('view-title')?.focus({ preventScroll: true });
    } else if (route.view === 'evals' && !route.item && !previous.item && !route.query.get('o') && route.query.get('t') !== previous.query.get('t')) {
      window.scrollTo(0, 0);
      newest();
      appEl.querySelector('.tabs [aria-current]')?.focus({ preventScroll: true });
    } else if (!route.item && !panelEl.hidden) {
      // The list or detail beside the page has placed focus itself.
    } else if ((previous.query.get('s') || previous.query.get('o')) && panelEl.hidden) {
      focusTrigger();
    } else if (previous.item && !route.item) {
      (appEl.querySelector(`[data-focus="${ui.trigger}"]`) || document.getElementById('view-title'))?.focus();
    }
  }

  const toggle = (set, key) => { if (!set.delete(key)) set.add(key); renderPanel(); };
  async function copyText(el, id) {
    const text = document.getElementById(id).textContent;
    let result = 'Copied';
    try { await client.copy(text); }
    catch {
      result = 'Couldn’t copy. Select the text.';
      document.getElementById(id).hidden = false; // some text is kept out of sight until it is needed
      document.getElementById(id).classList.add('shown'); // and some is cut short
    }
    const label = el.querySelector('span');
    label.dataset.label ??= label.textContent;
    label.textContent = saidEl.textContent = result;
    setTimeout(() => { label.textContent = label.dataset.label; }, 2000);
  }

  document.addEventListener('click', (event) => {
    if (menu && !event.target.closest('.actions')) closeMenu(false);
    const el = event.target.closest('button, a[data-external]');
    if (!el) return;
    // A real link, opened the way every outside link is: inside OpenChamber, by the host.
    if (el.tagName === 'A') event.preventDefault();
    const data = el.dataset;
    if (data.themeChoice || data.layout || data.column || data.action === 'closed' || data.action === 'expand-all') {
      prefsTrigger = data.themeChoice ? 'theme' : data.focus;
    }
    const d = currentDecision(openJob(), ui);
    if (current() === 'analytics' && el.closest('#main, #panel') && (data.sheet || data.sort || data.range || data.period || data.measure || data.unit || data.sel !== undefined || data.disclose || data.jump) && statsClick(el, data)) return;
    if (current() === 'evals' && (!route.item || el.closest('#main')) && el.closest('#main, #panel') && (data.sheet || data.sel || data.tab || data.recheck !== undefined || data.remove !== undefined || data.fix || data.notNeeded || data.needed || data.exercise || data.level || data.choice || data.jump || data.disclose || data.send !== undefined || data.fill || data.card) && checksClick(el, data)) return;
    if (data.action === 'skip') {
      const target = document.getElementById('view-title');
      target?.focus();
      target?.scrollIntoView();
    } else if (data.action === 'prefs-dismiss') {
      prefsError = '';
      render();
      const target = [...appEl.querySelectorAll('[data-focus]')].find((item) => item.dataset.focus === prefsTrigger);
      (target ?? appEl.querySelector('[data-column], #view-title'))?.focus({ preventScroll: true });
    }
    else if (data.action === 'analytics-on') enableAnalytics();
    else if (data.action === 'menu') {
      if (menu && (menu === 'theme') === (data.focus === 'theme')) closeMenu(false); else openMenu(data.focus);
    }
    else if (data.cleanup) openCleanup(data.cleanup);
    else if (data.action === 'ask-close') { if (ask?.gap || !ask?.busy) closeAsk(); }
    else if (data.action === 'ask-confirm') confirmAsk();
    else if (data.action === 'queue-cancel') { client.cancelChatQueue?.(); syncQueue(); }
    else if (data.action === 'queue-dismiss') { visibleQueueNotice = ''; syncQueue(); }
    else if (data.action === 'fix-copy') copyFix();
    else if (data.action === 'cleanup-close') { if (!cleanup.busy) closeCleanup(); }
    else if (data.action === 'cleanup-run') runCleanup();
    else if (data.action === 'cleanup-check') { if (!cleanup.busy) previewCleanup(''); }
    else if (data.themeChoice) { closeMenu(true); savePrefs({ theme: data.themeChoice }); }
    else if (data.retry) docs.retry(data.retry);
    else if (data.layout) savePrefs({ [narrow ? PHONE[data.pref] : data.pref]: data.layout });
    else if (data.action === 'closed') savePrefs({ showClosed: !prefs().showClosed });
    else if (data.column) {
      const keys = data.keys.split(' ');
      const { collapsed } = prefs();
      const folded = keys.every((key) => collapsed.includes(key));
      savePrefs({ collapsed: folded ? collapsed.filter((key) => !keys.includes(key)) : [...new Set([...collapsed, ...keys])] },
        { fold: Object.fromEntries(keys.map((key) => [key, !folded])) });
    } else if (data.action === 'expand-all') {
      // Needs you's folded columns are its own.
      savePrefs({ collapsed: prefs().collapsed.filter((key) => key.startsWith('needs-')) },
        { fold: Object.fromEntries(Object.keys(STAGES).map((key) => [key, false])) });
      appEl.querySelector('[data-column]')?.focus();
    } else if (data.open) {
      if (!route.item) ui.trigger = data.focus;
      else if (route.item !== data.open) ui.trail.push(route.item);
      go({ item: data.open, pick: data.decision, ...(current() === 'evals' ? { query: queryWith({ x: checks.load.report?.exercise?.current?.id }) } : {}) });
    } else if (data.nav) choose(data.nav);
    else if (data.action === 'views') openViews();
    else if (data.action === 'views-close') closeViews();
    else if (data.doc) go({ item: route.item, pick: route.pick, doc: data.doc });
    else if (data.pick) go({ item: route.item, pick: data.pick });
    else if (data.external) client.external(data.external).catch?.(() => { saidEl.textContent = 'Couldn’t open the link.'; });
    else if (data.view) { ui.view = data.view; renderPanel(); }
    else if (data.zoom) {
      ui.zoom = data.zoom === 'fit' ? 1 : Math.min(3, Math.max(0.5, ui.zoom + (data.zoom === 'in' ? 0.5 : -0.5)));
      const image = panelEl.querySelector('.image-stage img');
      if (image) image.dataset.scale = ui.zoom * 100;
    } else if (data.sendText) { if (!cleanup?.busy) openText(el, data.focus); }
    else if (data.copy) copyText(el, data.copy);
    else if (data.repair) sendRepair(el.dataset);
    else if (data.action === 'send') sendAnswer(el.closest('form'));
    else if (data.action === 'to-time') {
      const section = panelEl.querySelector('[data-time]');
      section?.scrollIntoView({ block: 'start' });
      section?.focus({ preventScroll: true });
    } else if (data.action === 'refresh') client.refresh();
    else if (data.action === 'close') close();
    else if (data.action === 'back' && current() === 'analytics' && !route.doc && !ui.trail.length && route.query.get('s')) { ui.full = false; go({ query: queryWith({ o: '' }) }); }
    else if (data.action === 'back') go(route.doc ? { item: route.item, pick: route.pick } : { item: ui.trail.pop() });
    else if (data.action === 'full') {
      const body = panelEl.querySelector('[data-scroll]');
      const ratio = body.scrollTop / Math.max(1, body.scrollHeight);
      ui.full = !ui.full;
      renderPanel();
      const next = panelEl.querySelector('[data-scroll]');
      next.scrollTop = ratio * next.scrollHeight;
    } else if (data.jobtab) { ui.tab.set(route.item, data.jobtab); renderPanel(); }
    else if (data.action === 'feedback') {
      ui.feedback.add(d.decisionID);
      renderPanel();
      panelEl.querySelector('form textarea')?.focus();
    } else if (data.action === 'clear') {
      if (el.getAttribute('aria-disabled') === 'true') return;
      const job = openJob();
      drafts.write(client, state.view, job, d, { ...drafts.read(client, state.view, job, d), selected: [] });
      paintedPanel = '';
      renderPanel();
      panelEl.querySelector('form input')?.focus();
    } else if (data.action === 'reviewed') {
      ui.seen = { ...ui.seen, digest: d.contentDigest };
      renderPanel();
      panelEl.querySelector('form input, form textarea')?.focus();
    }
  });

  // Two rows to start with, taller as you write, up to a point.
  function grow(field) {
    // Shrinking it to measure can shorten the page and move it: it is put back.
    const scroller = field.closest('#panel') ?? document.documentElement;
    const at = scroller.scrollTop;
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight + 2, 128)}px`;
    scroller.scrollTop = at;
  }

  // The job and decision a form belongs to, if they are still what's on screen.
  function formTarget(formEl) {
    const job = openJob();
    const d = job?.pending?.find((entry) => entry.decisionID === formEl.dataset.decision);
    return d ? { job, d } : null;
  }

  function capture(target) {
    const formEl = target.closest('form[data-decision]');
    const found = formTarget(formEl);
    if (!found || sending.has(sendKey(found.job, found.d))) return;
    const { job, d } = found;
    const draft = drafts.read(client, state.view, job, d);
    draft.selected = [...formEl.querySelectorAll('input:checked')].map((input) => input.value);
    draft.feedback = formEl.querySelector('textarea').value;
    drafts.write(client, state.view, job, d, draft);
    sync(job, d, draft, formEl, gateFor(docs, job, d, ui, staleReason(state)));
  }

  // Images being decided on count only once they have arrived.
  document.addEventListener('load', (event) => {
    const src = event.target.dataset?.load;
    if (!src || ui.loaded.has(src)) return;
    ui.loaded.add(src);
    renderPanel();
  }, true);
  document.addEventListener('error', (event) => {
    if (event.target.dataset?.load) docs.broken(event.target.dataset.load);
  }, true);

  document.addEventListener('reveal', (event) => reveal(event.target)); // the panel, when the keyboard opens
  document.addEventListener('input', (event) => {
    if (event.target.id === 'chat-box') { checks.talk.draft = event.target.value; grow(event.target); reveal(event.target); }
    if (event.target.matches('form textarea')) grow(event.target);
    if (event.target.closest('form[data-decision]')) capture(event.target);
    else if (event.target.dataset.filter) {
      const query = new URLSearchParams(route.query);
      if (event.target.value) query.set(event.target.dataset.filter, event.target.value); else query.delete(event.target.dataset.filter);
      route = { ...route, query };
      address.replace(null, hashFor());
      document.getElementById('results').innerHTML = jobResults(state.view, query, shown(), hidden);
      painted = '';
    }
  });
  document.addEventListener('change', (event) => {
    const option = event.target.dataset.cleanupOption;
    if (option && cleanup) { cleanup[option] = event.target.checked; previewCleanup(''); }
    if (event.target.closest('form[data-decision]')) capture(event.target);
  });

  // Nothing is ever submitted by the browser.
  document.addEventListener('submit', (event) => event.preventDefault());

  async function sendAnswer(formEl) {
    const found = formTarget(formEl);
    const send = formEl.querySelector('[data-action="send"]');
    if (found && sending.has(sendKey(found.job, found.d))) return;
    if (!found || send.getAttribute('aria-disabled') === 'true') {
      (formEl.querySelector('textarea[required]') ?? formEl.querySelector('input, textarea'))?.focus();
      return;
    }
    const { job, d } = found;
    const project = state.view;
    const draft = drafts.read(client, project, job, d);
    const answer = { selected: isOptional(d) ? [d.choices[0].id] : draft.selected, feedback: draft.feedback };
    const request = { job: job.id, incarnation: job.incarnation, decisionID: d.decisionID, viewedDigest: d.contentDigest, answer };
    // The same answer again keeps its ID, so a lost reply is never recorded twice.
    const same = draft.sent && JSON.stringify({ ...draft.sent, replyID: undefined }) === JSON.stringify({ ...request, replyID: undefined });
    const body = same ? draft.sent : { ...request, replyID: `ui-${crypto.randomUUID()}` };
    drafts.write(client, project, job, d, { ...draft, sent: body, unsure: undefined });
    const key = sendKey(job, d);
    sending.add(key);
    formEl.querySelector('[data-role="error"]').textContent = '';
    lockForm(job, d);
    // The reply may arrive after the page has moved on. It acts on the screen only while that still shows
    // what was sent (or nothing newer), and on the draft only while that is still this submission's.
    const onScreen = () => {
      const now = openJob();
      if (now?.id !== job.id || now.incarnation !== job.incarnation) return false;
      const shown = currentDecision(now, ui);
      return !shown || (shown.decisionID === d.decisionID && shown.contentDigest === d.contentDigest);
    };
    const settle = (next) => drafts.settle(client, project, job, d, body.replyID, next);
    const fail = (message) => {
      const here = onScreen();
      paintedPanel = '';
      renderPanel();
      const error = here && panelEl.querySelector('form[data-decision] [data-role="error"]');
      if (error) error.textContent = message;
      else saidEl.textContent = `${titleOf(job)}: ${message}`;
    };
    let receipt;
    try { receipt = await client.answer(body); }
    catch (error) {
      sending.delete(key);
      const moved = error.code === 'project_changed';
      // It may have arrived: the same body goes again, so it can't be recorded twice.
      if (error.uncertain) {
        const message = `${moved ? 'The project changed before a reply came.' : error.message} The first attempt may have been saved. Sending again is safe.`;
        settle({ ...draft, sent: body, unsure: message });
        return fail(message);
      }
      settle({ ...draft, sent: null, unsure: undefined });
      return fail(moved ? 'The project changed, so this wasn’t sent. Your text is kept. Open the job again to answer.' : error.message);
    }
    sending.delete(key);
    if (receipt.outcome === 'recorded' || receipt.outcome === 'feedback') {
      const here = onScreen();
      settle(null);
      noteMerge(d);
      unseen.set(job.incarnation, d.decisionID);
      if (here) {
        answeredHere.set(job.incarnation, d.decisionID);
        ui.answered.add(job.id);
        // What comes next is a new decision, not a change to the one just answered.
        ui.seen = null;
        focusOutcome = !route.doc;
      }
      paintedPanel = '';
      if (current() === 'analytics') readStats(true); // the answer is part of the history now
      render();
      return undefined;
    }
    settle({ ...draft, sent: null, unsure: undefined });
    return fail(receipt.outcome === 'superseded' ? 'This changed or was already answered, so nothing was recorded. Your text is kept.' : 'This answer wasn’t accepted. Nothing was recorded.');
  }

  // Tabbing to something the floating panel covers closes it, so what has focus can be seen.
  document.addEventListener('keyup', (event) => {
    if (event.key !== 'Tab' || !root.hasAttribute('data-dock') || !appEl.contains(document.activeElement)) return;
    const at = document.activeElement.getBoundingClientRect();
    const over = panelEl.getBoundingClientRect();
    if (at.left + at.width / 2 > over.left && at.top + at.height / 2 > over.top) closeSheet(true);
  });

  // Sends the notice that was on screen, by its digest and never its text. Nothing is approved by it.
  async function sendRepair({ repair: decisionID, slot, job, incarnation, digest }) {
    const key = repairKey(incarnation, decisionID, slot);
    const before = repairSends.get(key);
    if (before?.busy) return;
    // A retry of the same notice keeps its ID, so a lost reply never sends it twice.
    const replyID = before?.digest === digest ? before.replyID : `ui-${crypto.randomUUID()}`;
    const show = (next) => {
      repairSends.set(key, { replyID, digest, ...next });
      paintedPanel = '';
      render();
    };
    show({ busy: true });
    let receipt;
    try { receipt = await client.answer({ job, incarnation, decisionID, viewedDigest: digest, replyID, repair: true }); }
    catch (error) {
      const problem = error.code === 'project_changed' ? 'The project changed. Open the job again to send this.'
        : error.uncertain ? `${error.message} It may have been sent. Sending again is safe.`
          : `${error.message}${/retry|again/i.test(error.message) ? '' : ' Try again.'}`;
      show({ error: problem });
      saidEl.textContent = problem;
      return;
    }
    const sent = receipt.outcome === 'feedback' || receipt.reason === 'already_sent';
    const message = sent ? 'Response sent'
      : receipt.reason === 'changed_subject' ? 'This changed, so nothing was sent.'
        : receipt.reason === 'already_decided' ? 'This was already decided, so nothing was sent.' : 'Nothing was sent. Try again.';
    // The reply is used up: another try is a new one.
    repairSends.set(key, sent ? { sent: digest } : { error: message });
    paintedPanel = '';
    render();
    saidEl.textContent = message;
  }

  document.addEventListener('keydown', (event) => {
    // Enter sends; Shift+Enter gives a new line.
    if (event.target.id === 'chat-box' && event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); sendChat(); return; }
    if (event.target.id === 'exercise-key' && event.key === 'Enter') { event.preventDefault(); confirmAsk(); return; }
    // The dialog is modal: the browser keeps focus in it and reports Escape itself.
    if (cleanup || ask) return;
    if (event.target.closest?.('.actions')) {
      const items = menuItems();
      const at = items.indexOf(event.target);
      if (event.key === 'Escape' && menu) { event.preventDefault(); closeMenu(true); }
      else if (event.key === 'Tab' && menu) closeMenu(true);
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        if (!menu) openMenu(event.target.dataset.focus, step === 1 ? 0 : -1);
        else items.at((at + step) % items.length)?.focus();
      } else if ((event.key === 'Home' || event.key === 'End') && menu) { event.preventDefault(); items.at(event.key === 'Home' ? 0 : -1).focus(); }
      return;
    }
    // Up and down move between cards; on the board, left and right move between columns.
    if (event.key.startsWith('Arrow') && event.target.matches('button.card')) {
      const column = event.target.closest('.column');
      const list = [...(column ?? event.target.closest('#panel, main')).querySelectorAll('button.card')].filter((el) => !el.closest('[hidden]'));
      const index = list.indexOf(event.target);
      let next = event.key === 'ArrowDown' ? list[index + 1] : event.key === 'ArrowUp' ? list[index - 1] : null;
      if (column && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        let other = column;
        do { other = event.key === 'ArrowLeft' ? other.previousElementSibling : other.nextElementSibling; } while (other && (other.classList.contains('collapsed') || !other.querySelector('button.card')));
        const cards = other?.querySelectorAll('button.card');
        next = cards?.[Math.min(index, cards.length - 1)];
      }
      if (next) { event.preventDefault(); next.focus(); next.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
      return;
    }
    if ((!route.item && !sheetId()) || panelEl.hidden) return;
    // Escape steps back out of a file first, then closes the job.
    if (event.key === 'Escape') { event.preventDefault(); if (route.doc) go({ item: route.item, pick: route.pick }); else close(); }
    else if (event.key === 'Tab' && !root.hasAttribute('data-dock')) {
      const list = [...panelEl.querySelectorAll('button, input, textarea, select, iframe, [tabindex="0"]')].filter((el) => !el.disabled && el.offsetParent !== null);
      const first = list[0];
      const last = list.at(-1);
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panelEl)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });

  scrim.addEventListener('click', close);
  document.querySelector('.skip')?.addEventListener('click', (event) => {
    event.preventDefault();
    (route.item ? panelEl.querySelector('#panel-title') : document.getElementById('view-title'))?.focus();
  });

  window.addEventListener('resize', () => {
    const next = window.innerWidth <= COMPACT;
    const nextBar = window.innerWidth <= NAVBAR;
    const nextFolded = window.innerWidth <= HAMBURGER;
    const closingViews = viewsEl.open && folded && !nextFolded;
    if (next !== narrow || nextBar !== bar || nextFolded !== folded) { narrow = next; bar = nextBar; folded = nextFolded; render(); }
    if (closingViews) appEl.querySelector('nav[aria-label="Views"] [aria-current]')?.focus({ preventScroll: true });
    measureBar();
    settle(true);
    placeMenu();
    if (cleanup) cue();
  });

  // Another window, or an editor, may have changed things while this one was away.
  const lookAgain = () => {
    if (document.hidden || current() !== 'evals') return;
    checks.read = false;
    render();
  };
  window.addEventListener('focus', lookAgain);
  document.addEventListener('visibilitychange', lookAgain);

  themeChanged = render;
  // A host's text size or a late font repaints nothing, so a line of the same text is watched.
  if (window.ResizeObserver && document.body) {
    const probe = document.body.appendChild(document.createElement('span'));
    probe.className = 'probe';
    probe.setAttribute('aria-hidden', 'true');
    probe.textContent = 'Factory jobs';
    new window.ResizeObserver(measureBar).observe(probe);
  }
  client.subscribe(() => {
    const wasStale = state.stale;
    state = client.getState();
    // The server is back after a gap, perhaps a new one: its checks are read again.
    if (wasStale && !state.stale) checks.read = false;
    if (!state.paired) checks = freshChecks();
    if (hadView && !state.view) {
      prefsGeneration++;
      prefsError = '';
      hidden.clear();
      known = null;
      note = null;
      for (const key of Object.keys(local)) delete local[key];
      menu = null;
      stats = fresh();
      checks = freshChecks();
      closeCleanup();
      if (!ask?.gap) closeAsk();
      if (inPanel) {
        // The new project need not offer the old view. Reset its sheet, job and
        // filters without consulting that view or touching its saved drafts.
        route = { view: route.view, item: null, pick: null, doc: null, query: new URLSearchParams() };
        address.replace(null, hashFor());
        if (viewsEl.open) viewsEl.close();
        leaving = false;
        listPlace = sheetTrigger = null;
        Object.assign(ui, { full: false, view: null, zoom: 1, trail: [], trigger: null, scroll: {}, seen: null, pick: null });
        for (const field of [ui.loaded, ui.tab, ui.feedback, ui.answered]) field.clear();
        docs.clear();
      } else if (route.item) close();
    }
    hadView = Boolean(state.view);
    announce();
    render();
  });
  render();
  client.open(route.item, inExercise());
}
