// The data layer shared by the browser and the OpenChamber panel. It knows nothing about either:
// an adapter (transport) does the talking, createClient keeps the views current.

export const TIMEOUT = 20000; // the server gives up after 15 s
const POLL = 2000;
const ID = /^(?!\.)[A-Za-z0-9._-]{1,200}$/;

export const fail = (code, message, status = 0, uncertain = false) => ({ status, code, message, uncertain });
// Switching on is idempotent: an unknown result can safely be attempted again.
export async function analyticsActivation(run, active, waiting, clock = {}) {
  const now = clock.now ?? Date.now;
  const wait = clock.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const start = now();
  let failures = 0, delays = 0, announced = false;
  while (active()) {
    try { return await run(); } catch (error) {
      if (!active()) return null;
      if (error.code === 'analytics_not_ready') {
        if (!announced) { announced = true; waiting(); }
        if (now() - start >= 30000) throw fail('analytics_not_ready_timeout', 'Analytics is taking longer than expected. Try again.');
      } else if ((error.status === 503 || error.status === 0 && (error.code === 'unavailable' || error.transient)) && ++failures < 3) {
        // Retry only a connection failure or a temporary server failure.
      } else throw error;
      const delay = delays++ === 0 ? 500 : 1500;
      await wait(Math.min(delay, Math.max(0, 30000 - (now() - start))));
    }
  }
  return null;
}

export async function analyticsReportWhenReady(run, active, waiting, clock = {}) {
  const now = clock.now ?? Date.now;
  const wait = clock.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const start = now();
  let tries = 0;
  while (active()) {
    try { return await run(); } catch (error) {
      if (!active()) return null;
      if (error.code !== 'analytics_not_ready') throw error;
      if (!tries) waiting();
      if (now() - start >= 30000) throw fail('analytics_not_ready_timeout', 'Analytics is taking longer than expected. Try again.');
      await wait(Math.min(tries++ ? 1500 : 500, Math.max(0, 30000 - (now() - start))));
    }
  }
  return null;
}

const UNREACHABLE = 'Could not reach Factory. Retry.';
const defaults = () => ({ theme: 'system', view: 'list', showClosed: false, collapsed: [], needsView: 'list' });

const segment = (value) => {
  if (typeof value !== 'string' || !ID.test(value)) throw fail('invalid_request', 'That is not a valid name.');
  return encodeURIComponent(value);
};

export function withTimeout(promise, ms, error) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(error), ms); })])
    .finally(() => clearTimeout(timer));
}

function parse(bytes) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

// The routes of HTTP v1. `send({method, path, incarnation?, body?})` resolves to {status, bytes} and rejects
// with a fail() object when no answer arrived.
export function restAdapter(send) {
  async function call(method, path, { body, incarnation, file = false, receipt = false } = {}) {
    const write = method !== 'GET';
    const reply = await send({ method, path, incarnation, body: body === undefined ? undefined : JSON.stringify(body) });
    const { status, bytes } = reply;
    if (file && status === 200) return bytes;
    const value = file && status === 200 ? null : parse(bytes);
    if (receipt && value && typeof value.outcome === 'string' && value.replyID === body.replyID && [200, 409, 422].includes(status)) return value;
    if (!receipt && status === 200 && value) return value;
    const error = value?.error;
    throw fail(
      typeof error?.code === 'string' ? error.code : 'internal',
      typeof error?.message === 'string' ? error.message : UNREACHABLE,
      status,
      // A write that got no clear refusal may have been recorded.
      write && (status >= 500 || status === 200),
    );
  }
  const guarded = (fn) => async (...args) => fn(...args);
  // The server refuses unknown keys, so only the contract's are sent.
  const choice = ({ action, all, abandoned }) => ({ action, all, abandoned });
  const jobs = (exercise) => (exercise ? `/api/evals/exercise/${segment(exercise)}/jobs` : '/api/jobs');
  const named = (topics) => topics.map(({ id, digest }) => ({ id, digest }));
  return {
    list: guarded(() => call('GET', '/api/jobs')),
    // `exercise` names the running exercise a job belongs to. Such a job is in no list and has its own routes.
    job: guarded((id, exercise) => call('GET', `${jobs(exercise)}/${segment(id)}`)),
    document: guarded(({ job, incarnation, decisionID, id, exercise }) => {
      const tail = decisionID === undefined || decisionID === null
        ? `artifacts/${segment(id)}` : `decisions/${segment(decisionID)}/inputs/${segment(id)}`;
      segment(incarnation);
      return call('GET', `${jobs(exercise)}/${segment(job)}/${tail}`, { incarnation, file: true });
    }),
    answer: guarded((body, exercise) => (exercise ? call('POST', '/api/evals/exercise', { body: { action: 'answer', id: exercise, ...body }, receipt: true })
      : call('POST', '/api/answer', { body, receipt: true }))),
    enableAnalytics: guarded(() => call('POST', '/api/analytics/on', { body: {} })),
    analytics: guarded((range, end) => call('GET', `/api/analytics/${segment(range)}/${segment(end)}`)),
    evals: guarded(() => call('GET', '/api/evals')),
    // Only offered when the report says an exercise can be started.
    exercise: guarded((body) => call('POST', '/api/evals/exercise', { body })),
    exerciseNews: guarded((after) => call('GET', `/api/evals/exercise?after=${segment(String(after))}`)),
    // Reads the project again; it changes nothing.
    checkSetup: guarded(() => call('POST', '/api/evals/check', { body: {} }).catch((error) => { throw { ...error, uncertain: false }; })),
    // Records in the project's settings that a suggestion is not needed, or takes that back.
    markNotNeeded: guarded(({ project, id, notNeeded }) => call('POST', '/api/evals/not-needed', { body: { project, id, notNeeded } })
      .catch((error) => { throw { ...error, uncertain: false }; })),
    // Deletes project files. Parts are named as they were shown, never files.
    removeUnneeded: guarded(({ project, digest, topics }) => call('POST', '/api/evals/remove', { body: { project, digest, topics: named(topics) } })),
    // The one-time confirmation for what a removal dialog shows.
    previewRemove: guarded(({ project, topics }) => call('POST', '/api/evals/remove/preview', { body: { project, topics: named(topics) } })
      .catch((error) => { throw { ...error, uncertain: false }; })),
    // A preview changes nothing, so a lost reply leaves nothing in doubt.
    previewCleanup: guarded((options) => call('POST', '/api/cleanup/preview', { body: choice(options) })
      .catch((error) => { throw { ...error, uncertain: false }; })),
    runCleanup: guarded((options) => call('POST', '/api/cleanup', { body: { ...choice(options), digest: options.digest } })),
    preferences: guarded(() => call('GET', '/api/preferences')),
    savePreferences: guarded(({ theme, view, showClosed, fold, needsView, phoneView, phoneNeedsView }) => call('PUT', '/api/preferences', { body: { theme, view, showClosed, fold, needsView, phoneView, phoneNeedsView } })),
  };
}

// Only explicit HTTPS source links ever open.
export function httpsURL(value) {
  let url = null;
  try { url = new URL(value); } catch { /* not a link */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password) throw fail('invalid_request', 'Only HTTPS links can be opened.');
  return url.href;
}

// The list and the job are two reads. They agree when they show the same job version and the same decisions.
const version = (job) => job && JSON.stringify([job.incarnation, (job.pending ?? []).map((d) => [d.decisionID, d.contentDigest]).sort()]);

export function createClient(transport) {
  const listeners = new Set();
  let state = {
    view: null, job: null, preferences: defaults(), writable: false,
    paired: transport.paired ? transport.paired() : true, stale: false, checkedAt: null, error: null,
  };
  let epoch = 0; // the project
  let turn = 0; // anything that makes an older read out of date
  let wanted = null;
  let within = null; // the exercise that job belongs to
  let running = null;
  let loadedPreferences = false;
  let disposed = false;
  let shown = '';
  let torn = false; // the last read disagreed with itself

  function set(patch) {
    state = { ...state, ...patch };
    const { checkedAt, ...rest } = state;
    const next = JSON.stringify(rest);
    if (next === shown || disposed) return;
    shown = next;
    listeners.forEach((fn) => fn(state));
  }

  function refresh() {
    if (disposed || !state.paired) return Promise.resolve();
    if (running?.turn === turn) return running.promise;
    const mine = ++turn;
    const current = () => !disposed && mine === turn;
    const want = wanted;
    const exercise = within;
    let again = false;
    const check = async (read) => {
      const preferences = loadedPreferences ? null : read.preferences().catch(() => null);
      const [view, job] = await Promise.all([
        read.list(),
        want === null ? null : read.job(want, ...(exercise ? [exercise] : [])).catch((error) => { if (error.status === 404) return null; throw error; }),
      ]);
      return { view, job, saved: await preferences };
    };
    const promise = (async () => {
      try {
        const { view, job, saved } = await (transport.poll?.(current, check) ?? check(transport));
        if (!current()) return;
        if (!exercise && job?.id === want && job && version(job) !== version(view.jobs?.find((j) => j.id === want))) {
          // Show neither half and hold answers. Read once more at once, then at the usual pace.
          again = !torn;
          torn = true;
          set({ stale: true, error: fail('stale', 'This changed while it was loading. Retry.') });
          return;
        }
        torn = false;
        const patch = { view, job: job?.id === want ? job : null, stale: false, checkedAt: Date.now(), error: null };
        if (saved && !loadedPreferences) {
          loadedPreferences = true;
          Object.assign(patch, { preferences: saved.preferences, writable: saved.writable });
        }
        set(patch);
      } catch (error) {
        if (!current()) return;
        if (error.code === 'no_project') set({ view: null, job: null, stale: false, error });
        else if (error.status === 401) set({ paired: false, stale: true, error });
        else set({ stale: true, error });
      }
    })().finally(() => { if (running?.promise === promise) running = null; })
      .then(() => (again && current() ? refresh() : undefined));
    running = { turn: mine, promise };
    return promise;
  }

  const changed = () => { turn += 1; return refresh(); };

  transport.onProject?.(() => {
    epoch += 1;
    wanted = null;
    within = null;
    loadedPreferences = false;
    set({ view: null, job: null, preferences: defaults(), writable: false, stale: false, checkedAt: null, error: null });
    changed();
  });

  const hidden = () => globalThis.document?.hidden === true;
  const timer = setInterval(() => { if (!hidden()) refresh(); }, POLL);
  const visible = () => { if (!hidden()) refresh(); };
  globalThis.document?.addEventListener?.('visibilitychange', visible);
  queueMicrotask(refresh);

  // Whether what was asked for is still what's on screen.
  const digest = (ref) => state.job?.id === ref.job ? state.job.pending?.find((d) => d.decisionID === ref.decisionID)?.contentDigest : undefined;
  const outdated = (ref, asked, seen) => {
    if (asked !== epoch) return true;
    const job = state.job;
    if (!job || job.id !== ref.job) return false;
    if (job.incarnation !== ref.incarnation) return true;
    if (!ref.decisionID) return false;
    return !(job.pending ?? []).some((d) => d.decisionID === ref.decisionID) || (seen !== undefined && digest(ref) !== seen);
  };
  const stale = () => fail('stale', 'This changed while it was loading. Retry.');

  return {
    getState: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    open(jobID, exercise = null) {
      if (jobID === wanted && exercise === within) return refresh();
      wanted = jobID ?? null;
      within = exercise;
      set({ job: null });
      return changed();
    },
    refresh,
    dispose() {
      disposed = true;
      clearInterval(timer);
      globalThis.document?.removeEventListener?.('visibilitychange', visible);
      listeners.clear();
      transport.dispose?.();
    },
    async pair(code) {
      try { await transport.pair(code); }
      catch (error) { set({ error }); throw error; }
      set({ paired: true, stale: false, error: null });
      changed();
    },
    list: () => transport.list(),
    job: (id) => transport.job(id),
    async document(ref) {
      const asked = epoch;
      const seen = digest(ref);
      let bytes;
      try { bytes = await transport.document(within && ref.job === wanted ? { ...ref, exercise: within } : ref); }
      catch (error) { throw outdated(ref, asked, seen) ? stale() : error; }
      if (outdated(ref, asked, seen)) throw stale();
      return bytes;
    },
    // Sent exactly as given: retry a lost reply by passing the same body again. The receipt doesn't wait
    // for the refresh it starts.
    answer: (body) => transport.answer(body, ...(within && body.job === wanted ? [within] : [])).finally(() => { changed(); }),
    previewCleanup: (options) => transport.previewCleanup(options),
    // Read only when the Analytics tab asks; never on the two-second poll.
    async enableAnalytics() {
      const asked = epoch;
      const result = await transport.enableAnalytics();
      if (asked !== epoch) throw stale();
      return result;
    },
    async analytics(range, end) {
      const asked = epoch;
      const report = await transport.analytics(range, end);
      if (asked !== epoch) throw stale();
      return report;
    },
    // Read when the Evals tab opens, and checked again only when asked.
    async evals(recheck = false) {
      const asked = epoch;
      const report = await (recheck ? transport.checkSetup() : transport.evals());
      if (asked !== epoch) throw stale();
      return report;
    },
    async previewRemove(shown) {
      const asked = epoch;
      const handed = await transport.previewRemove(shown);
      if (asked !== epoch) throw stale();
      return handed;
    },
    async removeUnneeded(confirmed) {
      const asked = epoch;
      const report = await transport.removeUnneeded(confirmed);
      if (asked !== epoch) throw stale();
      return report;
    },
    async markNotNeeded(mark) {
      const asked = epoch;
      const report = await transport.markNotNeeded(mark);
      if (asked !== epoch) throw stale();
      return report;
    },
    async exercise(body) {
      const asked = epoch;
      const report = await transport.exercise(body);
      if (asked !== epoch) throw stale();
      return report;
    },
    async exerciseNews(after) {
      const asked = epoch;
      const news = await transport.exerciseNews(after);
      if (asked !== epoch) throw stale();
      return news;
    },
    // Never repeated here: after an uncertain result, the refreshed view and a new preview say what happened.
    runCleanup: (options) => transport.runCleanup(options).finally(() => { changed(); }),
    preferences: () => transport.preferences(),
    async savePreferences(four) {
      const asked = epoch;
      const saved = await transport.savePreferences(four);
      if (asked === epoch) {
        loadedPreferences = true;
        set({ preferences: saved.preferences, writable: saved.writable });
      }
      return saved;
    },
    external: (url) => transport.external(url),
    copy: (text) => transport.copy(text),
    // Only where there is a chat to send to.
    ...(transport.sendFix ? { fix: transport.fix, textFix: transport.textFix, canSendText: transport.canSendText, chat: transport.chat, sendFix: transport.sendFix, onChat: transport.onChat, queueFix: transport.queueFix, chatQueue: transport.chatQueue, cancelChatQueue: transport.cancelChatQueue } : {}),
    drafts: transport.drafts,
  };
}
