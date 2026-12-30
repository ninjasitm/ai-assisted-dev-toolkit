// The OpenChamber panel's transport (the extension service, through the host) and its boot.
// Built into one classic script; the sandboxed panel cannot load modules or use storage.
import { connectHost } from '@openchamber/sdk';
import { createClient, restAdapter, httpsURL, withTimeout, fail, TIMEOUT } from '../../../internal/factoryui/web/app/client.js';
import { start } from '../../../internal/factoryui/web/app/app.js';
import { setDiagramSource } from '../../../internal/factoryui/web/app/diagram.js';

const HOST = {
  NO_SERVICE: 'Allow the Factory service in Settings → Extensions, then retry.',
  NOT_GRANTED: 'Allow the Factory service in Settings → Extensions, then retry.',
  DISABLED: 'The Factory extension is paused in Settings.',
  UNSUPPORTED: 'This OpenChamber is too old for Factory. Update it.',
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
  let sending = false;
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
    session = next ?? null;
    if (session && (home?.id !== session.id || home.epoch !== epoch)) confirm();
    chatMoved();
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
    if (!directory) throw fail('no_project', 'Open a project to see its jobs.');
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
    if (next?.setup) { report = { epoch, gaps: next.setup.gaps ?? [] }; chatMoved(); }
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
    if (home?.id !== session.id || home.epoch !== epoch) return { why: why ?? 'loading' };
    if (home.why || home.folder !== directory) return { why: why ?? home.why ?? 'none' };
    return { session: session.id, title: sessionName(), ...(why ? { why } : {}) };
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
          ...fail(error.code, 'The host connection is not answering. Close and reopen the panel. (HOST_TIMEOUT)'),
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
      const fix = Object.freeze({ id, source, prompt: source.trim(), epoch });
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
    async sendFix(fix, shown) {
      if (!fixes.has(fix)) return { why: 'changed' };
      const before = sendable(fix);
      if (before) return { why: before };
      if (session.id !== shown) return { why: 'switched' };
      if (sending) return { why: 'sending' };
      sending = true;
      try {
        const found = await lookUp(shown);
        // Everything is looked at again: any of it may have changed while the list was read.
        const why = sendable(fix) ?? (session.id !== shown ? 'switched' : found.why || found.folder !== directory ? found.why ?? 'none' : session.busy ? 'busy' : null);
        if (why) return { why };
        const { sent } = await host.prompt({ text: fix.prompt, send: true });
        return sent === 'sent' ? { sent: true } : { why: sent === 'no-model' || sent === 'skipped' ? sent : 'failed' };
      } catch (error) {
        return { why: PROMPT_REFUSALS[error?.code] ?? 'unknown' };
      } finally { sending = false; }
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
    dispose() { clearTimeout(again); looks += 1; unsubscribe.forEach((off) => off?.()); },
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
