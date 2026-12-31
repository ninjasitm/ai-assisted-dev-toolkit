// The OpenChamber panel's transport (the extension service, through the host) and its boot.
// Built into one classic script; the sandboxed panel cannot load modules or use storage.
import { connectHost } from '@openchamber/sdk';
import { createClient, restAdapter, httpsURL, withTimeout, fail, TIMEOUT } from '../../../internal/factoryui/web/app/client.js';
import { start } from '../../../internal/factoryui/web/app/app.js';
import { setDiagramSource } from '../../../internal/factoryui/web/app/diagram.js';

const HOST = {
  NO_SERVICE: 'The Factory service isn’t allowed yet (Settings → Extensions).',
  NOT_GRANTED: 'The Factory service isn’t allowed yet (Settings → Extensions).',
  DISABLED: 'The Factory extension is paused in Settings.',
  UNSUPPORTED: 'This OpenChamber is too old for Factory.',
};
const HOST_CODES = new Set([
  'HOST_UNAVAILABLE', 'HOST_TIMEOUT', 'HOST_REJECTED', 'DISCONNECTED', 'DISABLED', 'BAD_PATH',
  'NO_INTEGRATION', 'NO_SERVICE', 'SERVICE_FAILED', 'REQUEST_FAILED', 'RESPONSE_TOO_LARGE',
  'NO_SESSION', 'SESSION_BUSY', 'NOT_GRANTED', 'NO_DIRECTORY', 'NOT_FOUND', 'FILE_TOO_LARGE',
  'DENIED', 'NO_MODEL', 'MODEL_FAILED', 'TOO_MANY_NOTIFICATIONS', 'UNSUPPORTED',
]);
const HOST_FAILURES = {
  HOST_TIMEOUT: 'OpenChamber did not answer in time.',
  HOST_UNAVAILABLE: 'The connection to OpenChamber is unavailable.',
  HOST_REJECTED: 'OpenChamber could not handle the request.',
  REQUEST_FAILED: 'The Factory request failed.',
  SERVICE_FAILED: 'The Factory service could not answer.',
  DISCONNECTED: 'OpenChamber is disconnected.',
  BAD_PATH: 'OpenChamber refused this request.',
  FILE_TOO_LARGE: 'The file is too large for OpenChamber.',
  RESPONSE_TOO_LARGE: 'The Factory reply is too large for OpenChamber.',
};
// The most text the host takes in one message. It cuts longer text, so longer is never handed to it.
const CHAT_MAX = 16000;
const PROMPT_REFUSALS = { SESSION_BUSY: 'busy', NO_SESSION: 'none', NOT_GRANTED: 'denied', HOST_TIMEOUT: 'unknown', UNSUPPORTED: 'unsupported', HOST_REJECTED: 'failed' };
// The session list is only read, so a lost answer leaves nothing in doubt.
const LOOKUP_REFUSALS = { NOT_GRANTED: 'denied', UNSUPPORTED: 'unsupported' };

// Refusals the host makes before anything reaches the service.
const NOT_SENT = new Set([...Object.keys(HOST), 'BAD_PATH', 'FILE_TOO_LARGE']);

export function createPanelTransport(host) {
  let directory; // undefined until the host says
  let epoch = 0;
  let features = {};
  let onSwitch = () => {};
  let arrived;
  const ready = new Promise((resolve) => { arrived = resolve; });
  const bound = new Map(); // incarnation, reply ID or cleanup digest → the project it belongs to
  const drafts = new Map();
  let session = null; // the open chat, as the host last said
  let home; // { id, epoch, directory | why }: the folder the session list gives for that chat
  let report = null; // { epoch, gaps }: the check results last read here, the only text that can be sent
  const fixes = new WeakSet();
  let sending = null;
  let waiting = null;
  let notice = '';
  let queueTimer;
  let receiptTimer;
  let recentSend = null;
  let disposed = false;
  let looks = 0;
  let missedChecks = 0;
  let again; // the next look at a list that was still loading
  const onChats = new Set();
  const chatMoved = () => onChats.forEach((fn) => fn());

  function moveTo(next) {
    const value = next || null;
    if (value === directory) return;
    const first = directory === undefined;
    directory = value;
    epoch += 1;
    if (waiting) clearQueue(waiting.inFlight ? 'The open chat changed while sending, so the message may be in another chat.' : 'The project changed, so the waiting message was cancelled.');
    if (recentSend) uncertainDestination();
    missedChecks = 0;
    session = null; // the chat known so far was said of the folder before
    if (!first) onSwitch();
    chatMoved();
  }
  // A chat notice says nothing about its folder, and notices can come late or in any order.
  // The session list does say it, but only a ready list that covers this folder is believed: a loading
  // or failed one can still hold old records.
  async function folderOf(id) {
    const listed = await host.listProjects();
    if (listed.state !== 'ready') return { why: listed.state === 'loading' ? 'loading' : 'unconfirmed' };
    const lists = [];
    for (const project of listed.projects) {
      const list = await host.listSessions(project.id);
      const covers = list.coverage?.find((c) => c.directory === directory);
      if (covers && list.state === 'ready' && covers.state === 'ready') {
        const found = list.sessions.find((s) => s.id === id);
        if (found) return { folder: found.directory };
      }
      lists.push({ state: list.state, covers });
    }
    if (lists.some((l) => l.covers && l.state === 'ready' && l.covers.state === 'ready')) return { folder: null };
    // The list with this folder decides; while none names it, one still loading may.
    const mine = lists.filter((l) => l.covers);
    return { why: (mine.length ? mine : lists).some((l) => l.state === 'loading') ? 'loading' : 'unconfirmed' };
  }
  // Only the latest look counts, and a list still loading is looked at again.
  async function lookUp(id) {
    const at = epoch;
    const mine = (looks += 1);
    clearTimeout(again);
    const found = await folderOf(id).catch((error) => ({ why: LOOKUP_REFUSALS[error?.code] ?? 'unconfirmed' }));
    if (mine === looks && at === epoch && session?.id === id) {
      home = { id, epoch: at, ...found };
      if (found.why === 'loading') again = setTimeout(confirm, 1000);
      chatMoved();
    }
    return found;
  }
  function confirm() {
    if (session) lookUp(session.id);
  }
  function heard(next) {
    const previous = session;
    session = next ?? null;
    const changed = previous?.id !== session?.id || Boolean(previous?.busy) !== Boolean(session?.busy);
    if (waiting && changed) {
      const item = waiting;
      item.revision += 1;
      if (item.inFlight && sending?.item === item && session?.id !== item.id) sending.destinationChanged = true;
      if (!item.inFlight) {
        item.blocked = false;
        item.since = session?.id === item.id && !session.busy ? Date.now() : null;
      }
    }
    if (recentSend && session?.id !== recentSend.id) uncertainDestination();
    if (session && (home?.id !== session.id || home.epoch !== epoch)) confirm();
    chatMoved();
    checkQueue();
  }
  const unsubscribe = [
    // moveTo first: it forgets the chat, and this message names the one that goes with its folder.
    host.onReady((context) => { missedChecks = 0; features = context.features ?? {}; moveTo(context.directory); heard(context.session); arrived(); }),
    host.onDirectory(moveTo),
    host.onSession?.(heard),
  ];

  const switched = (write) => fail('project_changed', 'The project changed. Open the job again.', 0, write);

  function hostFailure(error, write) {
    const code = HOST_CODES.has(error?.code) ? error.code : null;
    const message = HOST[code] ?? HOST_FAILURES[code] ?? 'Could not reach Factory.';
    return {
      ...fail(code ? code.toLowerCase() : 'unavailable', `${message}${code ? ` (${code})` : ''}`, 0, write && !NOT_SENT.has(error?.code)),
      ...(!Object.hasOwn(HOST, code) ? { transient: true } : {}),
    };
  }

  function heardReply(round) {
    if (round && !round.current()) return;
    if (round) round.replied = true;
    missedChecks = 0;
  }

  // `project` pins a write to the project its content was read in.
  async function send({ method, path, incarnation, body }, project, round) {
    const write = method !== 'GET';
    // The project this call was made in, noted before any wait. The host's first word is epoch 1.
    const asked = directory === undefined ? 1 : epoch;
    try { await withTimeout(ready, TIMEOUT, { code: 'HOST_TIMEOUT' }); }
    catch (error) { throw hostFailure(error, false); }
    if (!features.serviceBytes) throw fail('unsupported', HOST.UNSUPPORTED);
    // Nothing has left yet. Only an answer may be a retry of one that did.
    const mayRepeat = path === '/api/answer' || path === '/api/evals/exercise';
    if (asked !== epoch) throw switched(mayRepeat);
    if (!directory) throw fail('no_project', 'Jobs appear here when a project is open.');
    if (project !== undefined && project !== directory) throw switched(mayRepeat);
    // The host takes the path and its parameters apart. Only an exercise's news has one.
    const [route, after] = path.split('?after=');
    const query = { directory, ...(incarnation === undefined ? {} : { incarnation }), ...(after === undefined ? {} : { after }) };
    let reply;
    try {
      reply = await withTimeout(
        host.serviceRequest({ method, path: route, query, ...(body === undefined ? {} : { body }), responseType: 'bytes' }),
        TIMEOUT, { code: 'HOST_TIMEOUT' },
      );
    } catch (error) {
      if (asked !== epoch) throw switched(write);
      if (error?.code !== 'HOST_TIMEOUT') heardReply(round);
      throw hostFailure(error, write);
    }
    if (asked !== epoch) throw switched(write);
    heardReply(round);
    return reply;
  }

  const read = restAdapter((request) => send(request));
  // send() drops a reply that outlived its project, so a report that arrives belongs to the open one.
  const checked = async (reading) => {
    const next = await reading;
    if (Array.isArray(next?.setup?.gaps)) {
      report = { epoch, gaps: next.setup.gaps };
      if (waiting && !waiting.inFlight && !waiting.fix.text && !report.gaps.some((gap) => gap.id === waiting.fix.id && snapshot(gap) === waiting.fix.reviewed)) clearQueue('The check changed or was resolved, so the waiting message was cancelled.');
      chatMoved();
    }
    return next;
  };

  // What must hold for a fix to be sent, apart from where the open chat lives.
  const sessionName = () => {
    const name = typeof session?.title === 'string' ? session.title.trim() : '';
    return name && name !== session?.id ? name : '';
  };
  function sendable(fix) {
    if (typeof host.prompt !== 'function' || typeof host.listSessions !== 'function') return 'unsupported';
    // A fix opened before a project switch is done with, also after switching back.
    if (fix.epoch !== epoch) return 'elsewhere';
    if (!fix.text && (report?.epoch !== epoch || !report.gaps.some((gap) => gap.id === fix.id && gap.prompt === fix.source))) return 'changed';
    if (!fix.prompt) return 'empty';
    if (fix.prompt.length > CHAT_MAX) return 'long';
    if (!session) return 'none';
    if (session.busy) return 'busy';
    return sessionName() ? null : 'unnamed';
  }
  function chat(fix) {
    const why = sendable(fix);
    if (!session || fix.epoch !== epoch) return { why };
    if (home?.id !== session.id || home.epoch !== epoch) return { why: why === 'busy' ? 'loading' : why ?? 'loading' };
    if (home.why || home.folder !== directory) return { why: why === 'busy' ? home.why ?? 'none' : why ?? home.why ?? 'none' };
    return { session: session.id, title: sessionName(), ...(why ? { why } : {}) };
  }

  function clearQueue(message = '') {
    waiting = null;
    notice = message;
    clearTimeout(queueTimer);
    chatMoved();
  }
  function uncertainDestination() {
    recentSend = null;
    clearTimeout(receiptTimer);
    notice = 'The open chat changed while sending, so the message may be in another chat.';
    chatMoved();
  }
  const snapshot = (value) => JSON.stringify(value, (_key, item) => item && !Array.isArray(item) && typeof item === 'object'
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
  function scheduleQueue() {
    clearTimeout(queueTimer);
    if (waiting && !disposed && !waiting.inFlight) {
      const remaining = waiting.since === null ? 1000 : Math.max(0, waiting.since + 2000 - Date.now());
      queueTimer = setTimeout(checkQueue, remaining ? Math.min(1000, remaining) : 1000);
    }
  }
  async function checkQueue() {
    const item = waiting;
    if (!item || disposed || item.checking) return;
    item.checking = true;
    const revision = item.revision;
    try {
      const found = await folderOf(item.id).catch(() => ({ why: 'unconfirmed' }));
      if (waiting !== item || disposed) return;
      if (!found.why && found.folder !== directory) {
        clearQueue('The chat was deleted or moved, so the waiting message was cancelled.');
        return;
      }
      if (!item.fix.text) {
        try {
          const fresh = await checked(read.evals());
          if (!Array.isArray(fresh?.setup?.gaps)) return;
        } catch { return; }
        if (waiting !== item || disposed) return;
      }
      if (found.why || item.blocked || item.revision !== revision || item.since === null || Date.now() - item.since < 2000 || session?.id !== item.id || session.busy) return;
      const attempt = makeAttempt(item.fix, item.id, { item, revision });
      const result = await runAttempt(attempt);
      if (waiting !== item || disposed) return;
      if (result.why === 'busy') {
        item.inFlight = false;
        item.blocked = item.revision === revision;
        item.since = item.blocked || session?.id !== item.id || session.busy ? null : Date.now();
        chatMoved();
      } else if (attempt.destinationChanged) clearQueue('The open chat changed while sending, so the message may be in another chat.');
      else if (result.sent) {
        recentSend = item;
        clearTimeout(receiptTimer);
        receiptTimer = setTimeout(() => { if (recentSend === item) recentSend = null; }, 3000);
        clearQueue('Sent to chat.');
      }
      else if (result.why === 'unknown') clearQueue('OpenChamber did not answer, so it may have been sent.');
      else if (!['loading', 'unconfirmed', 'switched', 'none', 'sending'].includes(result.why)) clearQueue('The waiting message could not be sent.');
    } finally {
      item.checking = false;
      scheduleQueue();
    }
  }
  function makeAttempt(fix, id, options = {}) {
    return { fix, id, epoch, slot: waiting, ...options };
  }
  function admit(attempt, found) {
    const { fix, id, slot, item, revision, queue, expected, signal, valid } = attempt;
    if (disposed || signal?.aborted || (valid && !valid()) || !fixes.has(fix)) return 'changed';
    if (attempt.epoch !== epoch || waiting !== slot || (expected !== undefined && slot?.token !== expected)) return 'switched';
    if (slot && !item && !attempt.replace) return 'replace';
    if (queue && sending && (!slot || slot.inFlight)) return 'sending';
    if (slot?.inFlight && slot !== item) return 'sending';
    const why = sendable(fix);
    if (why && !(queue && why === 'busy')) return why;
    if (queue && (why !== 'busy' || !sessionName())) return why ?? 'switched';
    if (session?.id !== id) return 'switched';
    if ((queue || item || attempt.replace) && !fix.text && !report?.gaps.some((gap) => gap.id === fix.id && snapshot(gap) === fix.reviewed)) return 'changed';
    if (item && (item !== slot || item.revision !== revision || item.since === null || Date.now() - item.since < 2000)) return 'switched';
    return found.why || (found.folder !== directory ? 'none' : null);
  }
  async function runAttempt(attempt) {
    const { fix, id, queue, item } = attempt;
    if (!fixes.has(fix)) return { why: 'changed' };
    if (sending && (!queue || !waiting || waiting.inFlight)) return { why: 'sending' };
    if (waiting && !item && !attempt.replace) return { why: 'replace' };
    if (!queue) sending = attempt;
    try {
      const found = await lookUp(id);
      const why = admit(attempt, found);
      if (why) return { why };
      if (queue) {
        waiting = { fix, id, title: sessionName(), token: Object.freeze({}), blocked: false, checking: false, inFlight: false, since: null, revision: 0 };
        notice = '';
        chatMoved();
        scheduleQueue();
        return { queued: true };
      }
      if (attempt.replace) { waiting = null; clearTimeout(queueTimer); notice = ''; }
      if (item) item.inFlight = true;
      // The host picks the open chat when it receives the message, not when we check it.
      const pending = host.prompt({ text: fix.prompt, send: true });
      if (item || attempt.replace) chatMoved();
      const { sent } = await pending;
      if (item) await Promise.resolve();
      return sent === 'sent' ? { sent: true } : { why: sent === 'no-model' || sent === 'skipped' ? sent : 'failed' };
    } catch (error) {
      return { why: PROMPT_REFUSALS[error?.code] ?? 'unknown' };
    } finally { if (sending === attempt) sending = null; }
  }

  // Remember which project each job version was read in.
  const learn = (jobs, project) => jobs.forEach((job) => { if (job?.incarnation) bound.set(job.incarnation, project); });
  const readers = (adapter) => ({
    preferences: adapter.preferences,
    async list() {
      const view = await adapter.list();
      learn(view.jobs ?? [], directory);
      return view;
    },
    async job(id, exercise) {
      const job = await adapter.job(id, exercise);
      learn([job], directory);
      return job;
    },
  });

  return {
    ...read,
    ...readers(read),
    async poll(current, check) {
      const round = { current, replied: false };
      const requests = [];
      const adapter = restAdapter((request) => {
        const pending = send(request, undefined, round);
        requests.push(pending);
        return pending;
      });
      try { return await check(readers(adapter)); }
      catch (error) {
        if (error.status !== 0 || error.code !== 'host_timeout' || !current()) throw error;
        // A reply from any member of this check breaks the streak, even after its first timeout.
        await Promise.allSettled(requests);
        if (!current() || round.replied || ++missedChecks < 3) throw error;
        throw {
          ...fail(error.code, 'The host connection is not answering. Closing and reopening the panel restarts it. (HOST_TIMEOUT)'),
          reopen: true,
        };
      }
    },
    evals: () => checked(read.evals()),
    checkSetup: () => checked(read.checkSetup()),
    removeUnneeded: (confirmed) => checked(read.removeUnneeded(confirmed)),
    markNotNeeded: (body) => checked(read.markNotNeeded(body)),
    exercise: (body) => checked(read.exercise(body)),
    // The one way text leaves for the chat: the prompt of a check read here, named by its ID.
    fix(id) {
      const gap = report?.epoch === epoch ? report.gaps.find((g) => g.id === id) : null;
      if (!gap) return null;
      const source = String(gap.prompt);
      const fix = Object.freeze({ id, source, prompt: source.trim(), epoch, reviewed: snapshot(gap) });
      fixes.add(fix);
      confirm(); // ask again for each fix opened
      return fix;
    },
    canSendText: () => Boolean(session && home?.id === session.id && home.epoch === epoch && home.folder === directory &&
      typeof host.prompt === 'function' && typeof host.listSessions === 'function'),
    textFix(prompt) {
      const fix = Object.freeze({ prompt: prompt.trim(), epoch, text: true });
      fixes.add(fix);
      confirm();
      return fix;
    },
    chat,
    // Rechecks the shown chat before asking the host to send, once at a time.
    sendFix: (fix, shown, options = {}) => runAttempt(makeAttempt(fix, shown, options)),
    queueFix: (fix, shown, replace = false, options = {}) => runAttempt(makeAttempt(fix, shown, { ...options, queue: true, replace })),
    chatQueue: () => ({ waiting: waiting ? { title: waiting.title, inFlight: waiting.inFlight, token: waiting.token } : null, notice }),
    cancelChatQueue(expected) {
      if (!waiting || waiting.inFlight || (expected !== undefined && waiting.token !== expected)) return false;
      clearQueue();
      return true;
    },
    onChat(fn) { onChats.add(fn); return () => onChats.delete(fn); },
    async previewCleanup(options) {
      const plan = await read.previewCleanup(options);
      bound.set(plan.digest, directory);
      return plan;
    },
    async runCleanup(options) {
      // Only where it was previewed.
      const project = bound.get(options.digest) ?? directory ?? undefined;
      return restAdapter((request) => send(request, project)).runCleanup(options);
    },
    async answer(body, exercise) {
      // A retry goes where the first send went; a first send, where the job was read.
      const project = bound.get(body.replyID) ?? bound.get(body.incarnation) ?? directory ?? undefined;
      if (project !== undefined) bound.set(body.replyID, project);
      return restAdapter((request) => send(request, project)).answer(body, exercise);
    },
    paired: () => true,
    async pair() { /* the host's approval of the service is the pairing */ },
    // The panel's frame can fetch nothing itself: the service hands it the packaged diagram library.
    async diagramLibrary() {
      const reply = await send({ method: 'GET', path: '/api/diagram-library' });
      if (reply.status !== 200) throw fail('unavailable', 'Could not load diagrams.');
      return reply.bytes;
    },
    onProject(fn) { onSwitch = fn; },
    async external(url) {
      const href = httpsURL(url);
      try { await host.openUrl(href); } catch { throw fail('open_failed', 'Couldn’t open the link.'); }
    },
    async copy(text) {
      try { await host.writeClipboard(text); } catch { throw fail('copy_failed', 'Couldn’t copy. Select the text instead.'); }
    },
    drafts: {
      get: (key) => (drafts.has(key) ? JSON.parse(drafts.get(key)) : null),
      set: (key, value) => { drafts.set(key, JSON.stringify(value)); },
      delete: (key) => { drafts.delete(key); },
    },
    dispose() { disposed = true; waiting = null; recentSend = null; clearTimeout(receiptTimer); clearTimeout(queueTimer); clearTimeout(again); looks += 1; unsubscribe.forEach((off) => off?.()); },
  };
}

export function boot(host) {
  const transport = createPanelTransport(host);
  setDiagramSource(() => transport.diagramLibrary());
  const client = createClient(transport);
  start(client, { inPanel: true });
  liftAboveKeyboard(host);
  return client;
}

// A phone's keyboard can cover the foot of the panel. The host says by how much; an older one says nothing.
function liftAboveKeyboard(host) {
  let covered = 0;
  host.onReady(({ device }) => {
    const next = device?.keyboard > 0 ? device.keyboard : 0;
    if (next === covered) return;
    covered = next;
    document.documentElement.style.setProperty('--keyboard', `${next}px`);
    // The app fits its bars to the room that is left, as for any change of size.
    window.dispatchEvent(new Event('resize'));
    const field = document.activeElement;
    if (next && field?.matches('input, textarea')) field.scrollIntoView({ block: 'nearest' });
    if (next && field?.matches('textarea')) field.dispatchEvent(new Event('reveal', { bubbles: true })); // a box taller than the room left
  });
}

if (typeof window !== 'undefined' && window.parent !== window) {
  const host = connectHost();
  const client = boot(host);
  window.addEventListener('pagehide', () => { client.dispose(); host.dispose(); }, { once: true });
}
