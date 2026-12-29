// The browser's transport (fetch to the local server) and the terminal app's boot.
import { createClient, restAdapter, httpsURL, fail, TIMEOUT } from './client.js';
import { start } from './app.js';

const TOKEN = 'factory:token';
const DRAFT = 'factory:draft:';

// Tab storage keeps pairing and drafts over a reload. When it is blocked they live in memory.
function tabStore(win) {
  const memory = new Map();
  return {
    get(key) {
      // Memory only holds what storage refused, so it is the newer of the two.
      if (memory.has(key)) return memory.get(key);
      try { return win.sessionStorage.getItem(key); } catch { return null; }
    },
    set(key, value) {
      try { win.sessionStorage.setItem(key, value); memory.delete(key); } catch { memory.set(key, value); }
    },
    delete(key) {
      memory.delete(key);
      try { win.sessionStorage.removeItem(key); } catch { /* storage blocked */ }
    },
  };
}

export function createBrowserTransport(win = globalThis) {
  const store = tabStore(win);
  const unreachable = (write) => fail('unavailable', 'Could not reach Factory. Retry.', 0, write);

  async function send({ method, path, incarnation, body }, paired = true) {
    const headers = {};
    const token = store.get(TOKEN);
    if (paired) {
      if (!token) throw fail('pair_required', 'Open the link printed in your terminal.', 401);
      headers['X-Factory-Token'] = token;
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (incarnation !== undefined) headers['X-Factory-Incarnation'] = incarnation;
    let reply;
    try {
      const response = await win.fetch(path, { method, headers, body, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT) });
      reply = { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
    } catch { throw unreachable(method !== 'GET'); }
    // Only forget the token that was refused, not one paired since.
    if (reply.status === 401 && paired && store.get(TOKEN) === token) store.delete(TOKEN);
    return reply;
  }

  return {
    ...restAdapter(send),
    paired: () => Boolean(store.get(TOKEN)),
    async pair(code) {
      const { status, bytes } = await send({ method: 'POST', path: '/api/pair', body: JSON.stringify({ code }) }, false);
      let value = null;
      try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* handled below */ }
      if (status !== 200 || typeof value?.token !== 'string') {
        throw fail(value?.error?.code ?? 'internal', value?.error?.message ?? 'That link did not work. Press Enter in the terminal for a new one.', status);
      }
      store.set(TOKEN, value.token);
    },
    async external(url) {
      win.open(httpsURL(url), '_blank', 'noopener,noreferrer');
    },
    async copy(text) {
      try { await win.navigator.clipboard.writeText(text); }
      catch { throw fail('copy_failed', 'Couldn’t copy. Select the text instead.'); }
    },
    drafts: {
      get(key) {
        try { return JSON.parse(store.get(DRAFT + key)); } catch { return null; }
      },
      set(key, value) { store.set(DRAFT + key, JSON.stringify(value)); },
      delete(key) { store.delete(DRAFT + key); },
    },
  };
}

// The one-time code arrives after the #. Take it out of the address and history at once.
export function takeCode(win) {
  const match = /^#([A-Za-z0-9_-]{20,128})$/.exec(win.location.hash);
  if (!match) return null;
  win.history.replaceState(null, '', win.location.pathname);
  return match[1];
}

export function boot(win) {
  let code = takeCode(win);
  const client = createClient(createBrowserTransport(win));
  const pair = () => { if (code) client.pair(code).catch(() => {}); code = null; };
  // A renewed link opened in this tab only changes the fragment. Registered before the app's router.
  win.addEventListener('hashchange', () => { code = takeCode(win); pair(); });
  start(client);
  pair();
  return client;
}

if (typeof window !== 'undefined') boot(window);
