'use strict';
// The chat of one exercise: the only way from the app to a practice OpenCode. It offers six operations of the chat, and
// "prepare" before it, and calls six
// routes of OpenCode's server, listed in ROUTES. No input ever becomes part of a route: ids are looked up, and text
// travels as the "text" of a prompt, where OpenCode 2.6.7 gives "!", "/" and "@" no meaning.
// The chat is kept in memory only. OpenCode's folders, <state>/opencode, are deleted when it ends; "kept" lists absolute paths still there.

const fs = require('fs');
const path = require('path');
const contain = require('./contain');
const { prepare } = require('./prepare');
const profile = require('./profile');
const repository = require('./git');
const session = require('./session');

const MAX_TEXT = 8 << 10; // bytes: one message of the user, and one event's text
const MAX_CHAT = 1 << 20; // bytes of all events of one exercise
const MAX_PAGE = 128 << 10; // bytes of events in one answer
const PAGE_GONE = 10 * 60 * 1000; // milliseconds without anybody asking for events

const ROUTES = {
  create: () => ['POST', '/api/session'],
  prompt: (s) => ['POST', `/api/session/${s}/prompt`],
  messages: (s, n) => ['GET', `/api/session/${s}/message?order=desc&limit=${n}`],
  questions: (dir) => ['GET', `/api/form?location%5Bdirectory%5D=${encodeURIComponent(dir)}`],
  reply: (s, f) => ['POST', `/api/session/${s}/form/${f}/reply`],
  cancel: (s, f) => ['DELETE', `/api/session/${s}/form/${f}`],
};
const SESSION = /^ses_[A-Za-z0-9]{8,64}$/;
const FORM = /^frm_[A-Za-z0-9]{8,64}$/;

function providerError({ type, status, message }) {
  const credit400 = status === 400 && typeof message === 'string' && message.startsWith('Your credit balance is too low to access the Anthropic API.');
  let cause;
  switch (type) {
    // OpenCode groups authentication and authorization under provider.auth; distinguish them by status.
    case 'provider.auth': cause = status === 403 ? 'access' : 'auth'; break;
    case 'provider.quota':
    case 'provider.budget-limit':
    case 'provider.model-budget-limit': cause = 'credit'; break;
    case 'provider.transport':
    case 'provider.timeout': cause = 'transport'; break;
    case 'provider.internal': cause = 'unavailable'; break;
    case 'provider.content-filter': cause = 'content-filter'; break;
    case 'provider.rate-limit': cause = 'rate-limit'; break;
    case 'provider.invalid-request': cause = credit400 ? 'credit' : 'request'; break;
    default:
      cause = 'failed';
      if (Number.isInteger(status)) {
        cause = credit400 ? 'credit' : ({ 400: 'request', 401: 'auth', 402: 'credit', 403: 'access', 429: 'rate-limit' })[status]
          || (status >= 500 && status <= 599 ? 'unavailable' : 'failed');
      }
  }
  const text = {
    auth: 'The provider rejected the API key. Check that the key is correct.',
    access: 'The provider did not allow access to this model. Check your account’s permissions.',
    request: 'The provider refused the request. Try changing it.',
    credit: 'The provider reported a credit, quota or budget limit. Check your provider account.',
    transport: 'Could not reach the provider. Check the network connection and try again.',
    'rate-limit': 'The provider is rate-limiting requests. Wait and try again.',
    'content-filter': 'The provider blocked this request under its content policy.',
    unavailable: 'The provider is unavailable or overloaded. Try again later.',
    failed: 'The request failed. The cause is unknown.',
  }[cause];
  return { code: `provider.${cause}`, text };
}

/** A refusal the app may show. code is stable. */
class Refusal extends Error { constructor(code, message) { super(message); this.code = code; } }

const bytes = (t) => Buffer.byteLength(t, 'utf8');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const short = (v, n) => { const t = typeof v === 'string' ? v : ''; return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// Deletes what an exercise's programs keep outside the project, then looks whether it is gone. Returns what is still
// there, or cannot be ruled out. After a crash nobody does this: the engine's clean-up at the next start is best effort.
function cleared(state, remove) {
  let names = ['opencode', 'snaps'];
  try { names = names.concat(fs.readdirSync(state).filter((n) => /^(nitm-check-|test-run-)/.test(n))); } catch { /* seen below */ }
  const all = names.map((n) => path.join(state, n));
  if (remove) for (const p of all) try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* seen below */ }
  // The cleanup folder is useful; arbitrary names left inside it are not.
  return [...new Set(all.flatMap((p, i) => contain.remains(p) ? [i < 2 ? p : state] : []))];
}

// Whole characters, at most MAX_TEXT bytes each.
function pieces(text) {
  const out = []; let part = ''; let size = 0;
  for (const c of text) {
    const n = bytes(c);
    if (size + n > MAX_TEXT) { out.push(part); part = ''; size = 0; }
    part += c; size += n;
  }
  return [...out, part];
}

function fields(data, allowed) {
  if (!isObject(data) || Object.keys(data).some((k) => !allowed.includes(k))) throw new Refusal('invalid', 'unknown field');
  return data;
}
function message(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Refusal('invalid', 'the message is empty');
  if (bytes(text) > MAX_TEXT) throw new Refusal('too_long', 'a message can hold 8 KB');
  return text;
}

/**
 * setup, from this program and never from the app: opencode, engine, node and ripgrep (absolute paths; without ripgrep
 * OpenCode looks for one itself and may download it), toolkit (the folder of templates), agents, skills, and for checks providers, poll, pageGone and contained. Returns { handle, close }.
 */
function createRelay(setup) {
  const { opencode, engine, node, ripgrep, toolkit, agents, skills, providers, poll = 500, pageGone = PAGE_GONE, contained = true } = setup;
  let x = null; // the one exercise

  function add(event) {
    if (x.ended) return;
    const e = { n: x.events.length + 1, ...event };
    x.size += bytes(JSON.stringify(e));
    if (x.size > MAX_CHAT && event.type !== 'ended') return void finish('chat_full', 'this chat reached its limit of 1 MB');
    x.events.push(e);
    if (event.type === 'ended') x.ended = true;
  }
  const hide = (t) => x.hide(t);
  const say = (role, id, text) => { const all = pieces(hide(text)); all.forEach((t, i) => add({ type: 'message', id, role, text: t, part: i + 1, parts: all.length })); };
  const busy = (now) => { if (x.busy !== now) { x.busy = now; add({ type: 'state', busy: now }); } };

  // Asks for the end; "ended" follows once every process has ended.
  function finish(reason, text) {
    if (x.reason) return;
    x.reason = reason; x.text = text;
    if (x.server) x.server.end(reason);
  }

  async function call(route, body) {
    const r = await x.server.request(route[0], route[1], body);
    if (r.status < 200 || r.status > 299) throw Object.assign(new session.Failure('open_code_refused', r.status), { status: r.status });
    return r.body;
  }

  // What a tool step is about, in a few words: a path inside the folder or a name, never contents or output.
  function about(name, input) {
    if (!isObject(input)) return '';
    const p = [input.path, input.filePath, input.ref, input.pattern, input.agent, input.id, input.name, input.job].find((v) => typeof v === 'string');
    const paths = Array.isArray(input.paths) ? input.paths.filter((v) => typeof v === 'string').join(' ') : '';
    const t = p || paths;
    return short(hide(t.startsWith(`${x.practice}/`) ? t.slice(x.practice.length + 1) : t), 200);
  }

  function readMessage(m) {
    const time = m.time || {};
    if (m.type === 'user') { if (!x.seen.has(m.id)) say('user', m.id, String(m.text || '')); x.seen.add(m.id); return; }
    if (m.type === 'idle') { if (!x.seen.has(m.id)) { x.seen.add(m.id); busy(false); } return; }
    if (m.type !== 'assistant') return void x.seen.add(m.id);
    if (!x.seen.has(m.id)) { x.seen.add(m.id); busy(true); }
    const content = Array.isArray(m.content) ? m.content : [];
    content.forEach((c, i) => {
      const id = `${m.id}/${i}`;
      if (c.type === 'text' && !x.seen.has(id) && (time.completed || i < content.length - 1)) {
        x.seen.add(id);
        if (String(c.text || '').trim()) say('agent', id, c.text);
      }
      if (c.type === 'tool' && c.name !== 'question') { // questions have their own events
        const at = (c.state || {}).status;
        const status = { completed: 'done', error: 'failed' }[at] || (at === 'running' ? 'running' : '');
        if (status && x.steps.get(id) !== status && !['done', 'failed'].includes(x.steps.get(id))) {
          x.steps.set(id, status);
          add({ type: 'step', id, tool: short(hide(c.name), 60), about: about(c.name, c.state.input), status });
        }
      }
    });
    if (m.error && m.error.type !== 'aborted' && !x.seen.has(`${m.id}/error`)) {
      x.seen.add(`${m.id}/error`);
      add({ type: 'error', ...providerError(m.error) });
    }
  }

  function readForms(list) {
    const now = new Set();
    for (const f of list) {
      if (!isObject(f) || !FORM.test(f.id) || !SESSION.test(f.sessionID)) continue;
      now.add(f.id);
      if (x.questions.has(f.id)) continue;
      const known = isObject(f.metadata) && f.metadata.kind === 'question' && Array.isArray(f.fields) && f.fields.length > 0 && f.fields.length <= 10 && f.fields.every((q) => ['string', 'multiselect'].includes(q.type));
      const q = { session: f.sessionID, open: known, fields: known ? f.fields : [] };
      x.questions.set(f.id, q);
      // Anything else that asks would wait unseen, so it is turned away.
      if (!known) { call(ROUTES.cancel(q.session, f.id)).catch(() => {}); continue; }
      add({ type: 'question', id: f.id, fields: q.fields.map((k) => ({
        title: short(hide(k.title || ''), 200), text: short(hide(k.description || ''), 4000), multiple: k.type === 'multiselect', custom: k.custom === true,
        options: (k.options || []).slice(0, 20).map((o) => ({ label: short(hide(o.label || o.value), 200), description: short(hide(o.description || ''), 500) })) })) });
    }
    for (const [id, q] of x.questions) if (q.open && !q.sending && !now.has(id)) { q.open = false; add({ type: 'question_closed', id, outcome: 'closed', answers: [] }); }
  }

  async function look() {
    let list = (await call(ROUTES.messages(x.session, 20))).data;
    if (list.length === 20 && !x.seen.has(list[19].id)) list = (await call(ROUTES.messages(x.session, 100))).data;
    for (const m of list.reverse()) readMessage(m);
    readForms((await call(ROUTES.questions(x.practice))).data);
  }

  async function follow() {
    const mine = x; let wrong = 0;
    while (x === mine && !x.reason && !x.gone) {
      try { await look(); wrong = 0; } catch (e) { wrong += 1; if (wrong >= 20) finish('crashed', 'OpenCode no longer answers'); }
      if (!x.reason && Date.now() - x.asked > pageGone) finish('page_gone', 'the page was closed');
      await new Promise((ok) => setTimeout(ok, poll));
    }
  }

  async function run({ provider, model, key, request }) {
    const mine = x;
    const base = path.join(mine.state, 'opencode');
    let result = { reason: '', left: [], complete: true };
    let failed;
    try {
      const dirs = Object.fromEntries(['home', 'config', 'data', 'state', 'cache', 'tmp', 'run'].map((d) => [d, path.join(base, d)]));
      if (contained) {
        const test = await contain.selfTest({ node, engine, parent: mine.state });
        if (!test.ok) throw new Refusal(test.code, test.message); // locally generated safety report
        if (mine.reason) throw new Error(mine.text); // stopped meanwhile
      }
      fs.mkdirSync(base, { mode: 0o700 }); // must be new
      for (const d of Object.values(dirs)) fs.mkdirSync(d, { mode: 0o700 });
      const at = path.join(base, 'operations');
      const operations = { at, command: [node, path.join(__dirname, 'tools.js'), mine.practice, mine.state, engine, node, ...(contained ? [] : ['--already-contained'])] };
      const config = profile.globalConfig({ provider, model, agents, skills, providers, practice: mine.practice, operations: [node, path.join(__dirname, 'bridge.js'), at] });
      const own = path.join(mine.practice, 'AGENTS.md');
      profile.checkpoint(mine.practice); // before the file below is read
      try { repository.assertRepository(mine.practice); } catch { throw new session.Failure('repository_changed'); }
      profile.writeProfile(dirs, config, fs.existsSync(own) ? fs.readFileSync(own, 'utf8') : '');
      const server = await session.serve({ opencode, practice: mine.practice, state: mine.state, env: profile.environment({ dirs, provider, ripgrep }), operations, ownTable: contained, secrets: { [profile.KEY_VARIABLES[provider]]: key } });
      mine.server = server; mine.hide = server.hide;
      server.over.then(() => { mine.gone = true; }, () => { mine.gone = true; });
      if (mine.reason) server.end(mine.reason); // stopped while it started
      else {
        const lead = Object.keys(agents).find((a) => agents[a].mode === 'primary');
        const made = (await call(ROUTES.create(), { agent: lead, location: { directory: mine.practice } })).data;
        if (!SESSION.test(made.id)) throw new Error('OpenCode gave an unknown session id');
        mine.session = made.id;
        add({ type: 'started' });
        await send(request);
        follow();
      }
      result = await server.over;
    } catch (e) {
      failed = e instanceof session.Failure || e instanceof Refusal ? e
        : e instanceof profile.StopSession ? new session.Failure(session.protection(e.code))
          : e.code === 'namespaces_blocked' ? new Refusal(e.code, contain.blocked()) : new session.Failure('startup_failed');
      if (mine.server) { mine.server.end(failed.code); result = await mine.server.over.catch(() => result); }
      else if (Array.isArray(e.left)) result = { reason: '', left: e.left, complete: e.complete };
    }
    const kept = cleared(mine.state, !result.left.length);
    const stopped = failed?.code === 'stopped' || result.reason === 'stopped';
    const reason = mine.reason || (stopped ? 'stopped' : failed ? 'not_started' : result.reason ? 'protection' : 'crashed');
    const diagnostic = stopped ? new session.Failure('stopped') : failed ||
      (reason === 'protection' ? new session.Failure(session.protection(result.reason)) : new session.Failure('open_code_exit', result.code));
    // The kernel PID helps cleanup; the executable filename can be chosen by that process.
    const left = result.left.filter((p) => Number.isSafeInteger(p.pid) && p.pid > 0).map(({ pid }) => ({ pid, path: 'unknown' }));
    add({ type: 'ended', reason, code: mine.reason || diagnostic.code, text: mine.text || diagnostic.message, left, complete: result.complete, kept });
    mine.finished();
  }

  async function send(text) {
    const r = await call(ROUTES.prompt(x.session), { text }); // never files, agents or skills
    if (!x.seen.has(r.data.id)) { x.seen.add(r.data.id); say('user', r.data.id, text); }
    busy(true);
  }

  const running = (id) => {
    if (!x || id !== x.id) throw new Refusal('unknown', 'no such exercise');
    return x;
  };
  const ready = (id) => { running(id); if (x.reason || x.ended || x.gone) throw new Refusal('ended', 'the exercise has ended'); if (!x.session) throw new Refusal('not_ready', 'the exercise is still starting'); };
  const question = (id) => { const q = typeof id === 'string' && x.questions.get(id); if (!q || !q.open || q.sending) throw new Refusal('question_closed', 'this question is no longer open'); return q; };

  async function close(q, id, outcome, answers, act) {
    q.sending = true;
    try { await act(); } catch (e) {
      if (e.status) throw new Refusal('question_closed', 'this question is no longer open');
      throw e;
    } finally { q.sending = false; }
    q.open = false;
    add({ type: 'question_closed', id, outcome, answers });
  }

  const OPERATIONS = {
    'exercise.prepare': (data) => {
      const { practice } = fields(data, ['practice']);
      if (x && !x.ended) throw new Refusal('busy', 'an exercise is already running');
      if (typeof practice !== 'string' || !path.isAbsolute(practice)) throw new Refusal('invalid', 'the practice folder is not usable');
      try { prepare({ practice, toolkit, skills }); } catch {
        throw new Refusal('not_prepared', 'Could not prepare the practice repository. Check that the folder is new and Git is available.');
      }
      return {};
    },
    'exercise.start': (data) => {
      const { id, practice, state, provider, model, key, request } = fields(data, ['id', 'practice', 'state', 'provider', 'model', 'key', 'request']);
      if (x && !x.ended) throw new Refusal('busy', 'an exercise is already running');
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) throw new Refusal('invalid', 'the exercise id is not valid');
      for (const p of [practice, state]) if (typeof p !== 'string' || !path.isAbsolute(p) || path.normalize(p) !== p || !fs.existsSync(p) || fs.realpathSync(p) !== p) throw new Refusal('invalid', 'a folder of the exercise is not usable');
      const within = (a, b) => !path.relative(a, b).startsWith('..');
      if (within(practice, state) || within(state, practice)) throw new Refusal('invalid', 'the folders of the exercise overlap');
      if (!Object.prototype.hasOwnProperty.call(profile.KEY_VARIABLES, provider)) throw new Refusal('provider', 'this provider cannot be used for exercises');
      if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,100}$/.test(model)) throw new Refusal('invalid', 'the model is not valid');
      const secret = key === undefined ? process.env[profile.KEY_VARIABLES[provider]] : key;
      if (typeof secret !== 'string' || !/^[\x21-\x7e]{8,512}$/.test(secret)) throw new Refusal('key', 'an API key is needed');
      message(request);
      let finished; const over = new Promise((ok) => { finished = ok; });
      x = { id, practice, state, events: [], size: 0, seen: new Set(), steps: new Map(), questions: new Map(), asked: Date.now(), hide: (t) => String(t).split(secret).join('[hidden]'), finished, over };
      run({ provider, model, key: secret, request });
      return {};
    },
    'exercise.send': async (data) => { const { id, text } = fields(data, ['id', 'text']); ready(id); await send(message(text)); return {}; },
    'exercise.reply': async (data) => {
      const { id, question: which, answers } = fields(data, ['id', 'question', 'answers']);
      ready(id);
      const q = question(which);
      if (!Array.isArray(answers) || answers.length !== q.fields.length) throw new Refusal('invalid', 'answer every part of the question');
      const out = {}; const shown = [];
      q.fields.forEach((f, i) => {
        const { selected = [], text = '' } = fields(answers[i], ['selected', 'text']);
        const options = (f.options || []).slice(0, 20);
        if (!Array.isArray(selected) || new Set(selected).size !== selected.length || selected.some((n) => !Number.isInteger(n) || n < 0 || n >= options.length)) throw new Refusal('invalid', 'an option does not exist');
        if (text !== '') { message(text); if (f.custom !== true) throw new Refusal('invalid', 'this question takes only its options'); }
        const all = [...selected.map((n) => options[n].value), ...(text === '' ? [] : [text])];
        if (!all.length || (f.type !== 'multiselect' && all.length > 1)) throw new Refusal('invalid', 'answer every part of the question');
        out[f.key] = f.type === 'multiselect' ? all : all[0];
        shown.push(short(hide(all.join(', ')), 1000));
      });
      await close(q, which, 'answered', shown, () => call(ROUTES.reply(q.session, which), { answer: out }));
      return {};
    },
    'exercise.cancel': async (data) => { const { id, question: which } = fields(data, ['id', 'question']); ready(id); const q = question(which); await close(q, which, 'cancelled', [], () => call(ROUTES.cancel(q.session, which))); return {}; },
    // Never waits for another operation. "ended" follows in the events.
    'exercise.stop': (data) => {
      const { id, finished = false } = fields(data, ['id', 'finished']);
      running(id);
      if (typeof finished !== 'boolean') throw new Refusal('invalid', 'unknown value');
      if (!x.ended) finish(finished ? 'finished' : 'stopped', finished ? 'the exercise is finished' : 'stopped by the user');
      return {};
    },
    'exercise.events': (data) => {
      const { id, after } = fields(data, ['id', 'after']);
      running(id);
      if (!Number.isInteger(after) || after < 0) throw new Refusal('invalid', 'the event number is not valid');
      x.asked = Date.now();
      const events = []; let size = 0;
      for (const e of x.events.slice(after)) { size += bytes(JSON.stringify(e)); if (events.length && size > MAX_PAGE) break; events.push(e); }
      const next = events.length ? events[events.length - 1].n : Math.min(after, x.events.length);
      return { events, next, more: next < x.events.length, ended: Boolean(x.ended) };
    },
  };

  /** One operation. Always resolves: { ok: true, ... } or { ok: false, code, message }. */
  async function handle(op, data) {
    try {
      if (typeof op !== 'string' || !Object.prototype.hasOwnProperty.call(OPERATIONS, op)) throw new Refusal('unknown_operation', 'no such operation');
      return { ok: true, ...(await OPERATIONS[op](data)) };
    } catch (e) {
      if (e instanceof Refusal || e instanceof session.Failure) return { ok: false, code: e.code, message: e.message };
      return { ok: false, code: 'failed', message: 'OpenCode did not take this' };
    }
  }
  /** Ends a running exercise and waits for it. For when this program ends. */
  async function closeAll() { if (x && !x.ended) { finish('stopped', 'the app was closed'); await x.over; } }
  return { handle, close: closeAll };
}

module.exports = { createRelay, ROUTES, OPERATIONS: ['prepare', 'start', 'send', 'reply', 'cancel', 'stop', 'events'].map((o) => `exercise.${o}`) };
