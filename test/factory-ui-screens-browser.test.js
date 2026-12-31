'use strict';

require('./helpers/tmp-clean.js');
// The screens in a real browser against a server whose replies can be held back. Uses an installed Chrome or
// Chromium (set CHROME to choose one) with Node's WebSocket (Node 22+); without both these are skipped.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'internal', 'factoryui', 'web');
const CHROME = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe']
  .find((file) => file && fs.existsSync(file));
const SKIP = !CHROME ? 'no Chrome or Chromium installed' : typeof WebSocket !== 'function' ? 'needs Node 22+ (WebSocket)' : false;
const PANEL_TOOLS = process.env.FACTORY_PANEL_TOOLS;
const PANEL_TEXT_ZOOM = process.env.FACTORY_PANEL_TEXT_ZOOM === '1';

const AT = '2026-03-02T10:00:00Z';
const question = (id, prompt) => ({ decisionID: id, kind: 'question', subjectID: `s-${id}`, contentDigest: `sha256:${id}`, publishedAt: AT, counted: true,
  selection: 'one', prompt, subject: prompt, inputs: [], choices: [{ id: 'one', label: 'One', effect: 'answer' }, { id: 'two', label: 'Two', effect: 'answer' }] });
const spec = { decisionID: 'd-spec', kind: 'spec_confirmation', status: 'recorded', channel: 'local-browser', at: AT, selected: ['approve'], delivery: 'picked_up' };
const answered = (id, selected) => ({ decisionID: id, kind: 'question', status: 'recorded', channel: 'local-browser', at: '2026-03-02T11:00:00Z', selected, delivery: 'saved', requiresPickup: true });

describe('screens against a slow server', { skip: SKIP }, () => {
  let dir;
  let server;
  let origin;
  let chrome;
  let socket;
  let sequence = 0;
  const pending = new Map();
  let world;
  let guestStyles = '';

  // ---------- The server ----------

  const reset = (decisions = [question('d1', 'First question?')]) => {
    world = {
      job: { id: 'job', incarnation: 'i', feature: 'A job', stage: 'build', updatedAt: AT, pending: decisions, blocked: [], history: [spec], delivery: { receiver: 'session' } },
      analytics: false, analyticsEnabled: true, evals: false, asked: [], preferences: null, saved: [],
      hold: new Set(), held: [], posts: [], previews: [], refuse: {}, reply: 'recorded', plan: (options) => ({ ...options, digest: 'sha256:p', jobs: [], skipped: [] }),
    };
  };
  const release = (route, index = 0) => {
    const found = world.held.filter((entry) => entry.route === route)[index];
    assert.ok(found, `nothing held on ${route}`);
    world.held.splice(world.held.indexOf(found), 1);
    found.send();
  };
  const releaseAll = (route) => { world.hold.delete(route); while (world.held.some((entry) => entry.route === route)) release(route); };

  function handle(request, response, body) {
    const url = new URL(request.url, origin);
    const reply = (type, data) => { response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); response.end(data); };
    const json = (value, status = 200) => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value)); };
    // A held reply is made when it is asked for, as a slow network would deliver it.
    const api = (route, value) => {
      const data = JSON.parse(JSON.stringify(value));
      const answer = () => {
        const how = route === 'answer' ? world.reply : 'recorded';
        if (how === 'dropped') return response.destroy();
        if (how === 'error') return json({ error: { code: 'unavailable', message: 'The server failed.' } }, 500);
        if (how === 'recorded') return json(data);
        if (how === 'invalid') return json({ error: { code: 'invalid_request', message: 'That request isn’t valid.' } }, 400);
        return json({ ...data, outcome: how, ...(how === 'superseded' ? { reason: 'changed_subject' } : {}) }, how === 'superseded' ? 409 : 422);
      };
      if (world.hold.has(route)) world.held.push({ route, send: answer });
      else answer();
    };
    const other = url.searchParams.get('directory') === '/b';
    const offered = !other || !world.noOtherViews;
    const view = { analytics: offered && world.analytics, evals: offered && world.evals, projectName: other ? 'b' : (world.projectName ?? 'a'), jobs: other ? [] : [world.job, ...(world.extraJobs ?? [])], unadopted: world.unadopted ?? [], problems: [] };
    if (url.pathname === '/api/pair') return json({ token: 'test' });
    if (url.pathname === '/api/preferences') {
      if (request.method === 'PUT') {
        const change = JSON.parse(body);
        world.saved.push(change);
        if (world.refuse.preferences) {
          const message = world.refuse.preferences;
          if (world.hold.has('preferences')) {
            world.held.push({ route: 'preferences', send: () => json({ error: { code: 'settings_lock', message } }, 503) });
            return;
          }
          return json({ error: { code: 'settings_lock', message } }, 503);
        }
        const { fold, ...fields } = change;
        const collapsed = new Set(world.preferences?.collapsed ?? []);
        for (const [key, value] of Object.entries(fold ?? {})) { if (value) collapsed.add(key); else collapsed.delete(key); }
        world.preferences = { ...world.preferences, ...fields, collapsed: [...collapsed] };
      }
      return json({ preferences: world.preferences ?? { theme: 'system', view: 'list', showClosed: false, collapsed: [] }, writable: Boolean(world.preferences) });
    }
    if (url.pathname === '/api/jobs') return api('list', view);
    if (url.pathname === '/api/jobs/job') return api('job', world.job);
    if (url.pathname === '/api/jobs/job/artifacts/note') return reply('text/plain', '# The recorded note');
    if (url.pathname === '/api/analytics/on') { world.asked.push('analytics-on'); world.analyticsEnabled = true; return api('analytics-on', { enabled: true }); }
    if (url.pathname.startsWith('/api/analytics/')) {
      if (world.refuse.analytics) return json({ error: { code: world.refuse.analytics === true ? 'unavailable' : world.refuse.analytics, message: 'Could not read the history.' } }, world.refuse.analytics === 'analytics_settings' ? 409 : 503);
      const [range, end] = url.pathname.split('/').slice(3);
      world.asked.push(`${range}/${end}`);
      const found = { ...report(range, end), enabled: world.analyticsEnabled };
      return api('analytics', found);
    }
    if (url.pathname === '/api/evals') { world.asked.push('evals'); return api('evals', other ? { ...checks, checkout: 'b', setup: { ...checks.setup, gaps: [{ ...checks.setup.gaps[0], title: 'Only in b' }] } } : checks); }
    if (url.pathname === '/api/evals/exercise') {
      if (request.method === 'GET') return world.refuse.news ? json({ error: world.refuse.news }, 503) : json({ current: checks.exercise.current });
      const sent = JSON.parse(body);
      world.posts.push(sent);
      if (sent.action === 'start') {
        if (sent.key !== 'sk-good-key') return json({ error: { code: 'invalid_request', message: 'That key isn’t valid.' } }, 400);
        checks.exercise.current = world.running;
      }
      if (sent.action === 'card') {
        const now = checks.exercise.current;
        const card = now.cards.find((c) => c.id === sent.card);
        checks.exercise.current = { ...now, cards: [], chat: { ...now.chat, cursor: now.chat.cursor + 1, messages: [...now.chat.messages, { id: card.id, from: 'user', text: card.text }] } };
      }
      if (sent.action === 'answer') { checks.exercise.current = { ...world.running, decision: null, finish: true }; return json({ outcome: 'recorded', replyID: sent.replyID }); }
      return json(checks);
    }
    if (url.pathname === `/api/evals/exercise/${EXERCISE}/jobs/practice`) { world.asked.push('practice job'); return json({ ...world.job, id: 'practice', feature: 'Cutoff' }); }
    if (url.pathname === '/api/evals/remove/preview') {
      world.previews.push(JSON.parse(body));
      if (world.refuse.preview) return json({ error: world.refuse.preview }, 409);
      return api('confirm', { digest: 'c'.repeat(64) });
    }
    if (url.pathname === '/api/evals/check') { world.asked.push('check'); return api('evals', { ...checks, setup: { ...checks.setup, notRelevant: world.unneeded ?? [] } }); }
    if (url.pathname === '/api/evals/remove') {
      if (world.refuse.remove) { world.posts.push(JSON.parse(body)); return json({ error: world.refuse.remove }, 409); }
      const sent = JSON.parse(body);
      world.posts.push(sent);
      const gone = new Set(world.removal.changed ? [] : sent.topics.map((t) => t.id));
      world.unneeded = world.unneeded.filter((t) => !gone.has(t.id));
      return api('remove', { ...checks, setup: { ...checks.setup, notRelevant: world.unneeded }, removal: world.removal });
    }
    if (url.pathname === '/api/answer') {
      const sent = JSON.parse(body);
      world.posts.push(sent);
      return api('answer', { outcome: sent.repair ? 'feedback' : 'recorded', replyID: sent.replyID });
    }
    if (url.pathname === '/api/cleanup/preview') return api('preview', world.plan(JSON.parse(body)));
    if (url.pathname === '/api/cleanup') {
      world.posts.push(JSON.parse(body));
      return api('cleanup', { action: 'prune', done: ['old'], failed: [] });
    }
    // The extension's panel, with a stand-in for OpenChamber's package.
    if (url.pathname === '/panel-wrapper.html') {
      const panel = path.join(ROOT, 'extensions', 'factory', 'panel');
      const inline = (script) => `<script>${script.replace(/<\/script/gi, '<\\/script')}</script>`;
      let guest = fs.readFileSync(path.join(panel, 'index.html'), 'utf8')
        .replace('<link rel="stylesheet" href="app.css">', () => `<style>${fs.readFileSync(path.join(panel, 'app.css'), 'utf8')}</style>`)
        .replace('<script src="main.js"></script>', () => inline(`(${guestProbe})(${jobScrollLayout})`) + inline(fs.readFileSync(path.join(panel, 'main.js'), 'utf8')));
      const zoom = url.searchParams.has('textZoom');
      const guestZoom = url.searchParams.get('guestZoom') ?? (zoom ? '130' : null);
      if (guestZoom !== null) guest = guest.replace('</head>', `<style>:root{-webkit-text-size-adjust:${Number(guestZoom)}%}</style></head>`)
        .replace('<body>', '<body><span id="zoom-probe" style="position:absolute;visibility:hidden;display:block;width:100px;font-size:100px">x</span>');
      if (url.searchParams.has('hostStyles')) guest = guest.replace(/^(<!doctype[^>]*>)/i, '$1<meta name="color-scheme" content="light dark">') + guestStyles;
      const wrapper = `<meta http-equiv="Content-Security-Policy" content="frame-src 'none'"><style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style><body>` + inline(`(${guestWrapper})(${JSON.stringify(guest)})`);
      const appearance = { fontSize: url.searchParams.get('fontSize'), formFactor: url.searchParams.get('formFactor'), zoom };
      return reply('text/html', '<!doctype html><body>' + inline(`(${panelHost})(${JSON.stringify(wrapper)},${Number(url.searchParams.get('width'))},${JSON.stringify(appearance)})`));
    }
    if (url.pathname === '/panel.html') return reply('text/html', `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/app.css"><script type="importmap">{"imports":{"@openchamber/sdk":"/sdk.js"}}</script><script type="module" src="/panel-boot.js"></script>`);
    if (url.pathname === '/sdk.js') return reply('text/javascript', 'export const connectHost = () => null;');
    if (url.pathname === '/panel-boot.js') {
      return reply('text/javascript', `import { boot } from '/extensions/factory/src/panel.js';
        let move;
        window.switchTo = (directory) => move(directory);
        // A pretend chat: nothing is ever sent anywhere.
        const chat = window.chat = { sends: [], result: 'sent', error: null, wait: 0, open: { id: 's1', title: 'Tidy the docs', busy: false } };
        boot({
          onReady(fn) {
            const context = () => ({ directory: '/a', features: { serviceBytes: true }, session: chat.open });
            (window.hostReady ??= []).push((device) => fn({ ...context(), device }));
            queueMicrotask(() => fn(context()));
          },
          onDirectory(fn) { move = fn; },
          onSession(fn) { chat.talk = (next) => { chat.open = next; fn(next); }; fn(chat.open); },
          async listProjects() { return { state: 'ready', projects: [{ id: 'pa', directory: '/a' }] }; },
          async listSessions() { if (chat.holdLookup) await chat.holdLookup(); if (chat.lookupWait) await new Promise(resolve => setTimeout(resolve, chat.lookupWait)); const state = chat.list ?? 'ready'; return { state, coverage: [{ directory: '/a', state }], sessions: [{ id: 's1', directory: chat.folder ?? '/a' }, { id: 's9', directory: chat.folder ?? '/a' }] }; },
          async prompt(request) {
            chat.sends.push(request);
            await new Promise((resolve) => setTimeout(resolve, chat.wait));
            if (chat.error) throw Object.assign(new Error(chat.error), { code: chat.error });
            return { sent: chat.result };
          },
          async serviceRequest({ method, path, query, body }) {
            const response = await fetch(path + '?' + new URLSearchParams(query), { method, body });
            return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
          },
        });`);
    }
    const name = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = /^\/(internal|extensions)\//.test(name) ? path.join(ROOT, name) : path.join(WEB, name);
    if (!fs.existsSync(file)) { response.writeHead(404); return response.end(); }
    return reply(name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html', fs.readFileSync(file));
  }

  // Just enough history for one merged job, built slow to fill more than a screen.
  const report = (range, end) => {
    const last = end === 'latest' ? '2026-03-01' : end;
    return { schemaVersion: 1, range, end: last, today: '2026-03-02', enabled: true, warnings: [], proposal: null,
      sources: { history: true, reported: false, pluginDays: [0, 0] }, jobs: [{ id: 'job', incarnation: 'i', archived: false }],
      now: { open: [0], stopped: [], pending: [] },
      rows: [[last, 'merged', 'full_feature', 0, 1], [last, 'lead', '', 0, 7200], [last, 'stage', 'build', 0, 3600], [last, 'review', 'code:CHANGES', 0, 1]] };
  };

  const checks = { schemaVersion: 1, project: 'p'.repeat(64), checkout: 'a', harness: 'OpenCode', version: '7.0.0', checkedOn: '2026-03-02', history: [],
    setup: { status: 'gaps', bytes: 2048, delta: null, passed: [], unchecked: [], notRelevant: [],
      gaps: [{ id: 'g', level: 'blocker', title: 'A blank is unfilled', effect: 'It cannot start.', detail: 'Details.', prompt: 'Fill the blank.' }] },
    picker: { tier: 1, levels: [{ tier: 1, name: 'Small fix', again: 'a', time: [{ finish: null, planned: { minutes: [5, 10], tokens: [10000, 30000] } }], choices: [{ id: 'a', name: 'Open', prompt: 'Fix the open count.' }] }] },
    practice: [] };

  const EXERCISE = 'e'.repeat(32);

  // OpenChamber's document source: both frames are opaque; a second guest load
  // retires the bridge and its requests no longer reach the host.
  function guestWrapper(html) {
    const guest = document.createElement('iframe');
    guest.setAttribute('sandbox', 'allow-scripts');
    guest.srcdoc = html;
    let loaded = false, connected = false, retired = false;
    guest.addEventListener('load', () => {
      if (loaded) { retired = true; parent.postMessage('retired', '*'); }
      loaded = true;
    });
    addEventListener('message', (event) => {
      if (retired) return;
      if (event.source === guest.contentWindow) {
        if (event.data?.type === 'hello') { if (connected) return; connected = true; }
        if (connected) parent.postMessage(event.data, '*', event.ports);
      } else if (connected && event.source === parent) guest.contentWindow.postMessage(event.data, '*', event.ports);
    });
    document.body.append(guest);
  }

  function panelHost(html, width, { formFactor, fontSize, zoom }) {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.style.cssText = `width:${width}px;height:750px`;
    frame.srcdoc = html;
    window.probe = { requests: 0, retires: 0, errors: [], links: 0 };
    if (zoom) {
      document.documentElement.style.cssText = `font-size:${fontSize};-webkit-text-size-adjust:130%;--text-markdown:1rem`;
      const computed = getComputedStyle(document.documentElement);
      // OpenChamber 2.12.1 reads a computed root size and a raw markdown rem factor.
      fontSize = `${Math.round(parseFloat(computed.fontSize) * parseFloat(computed.getPropertyValue('--text-markdown')) * 100) / 100}px`;
    }
    probe.fontSize = fontSize;
    window.askPanel = (message) => {
      return new Promise((resolve) => {
        const onReply = (event) => {
          if (event.source !== frame.contentWindow.frames[0] || !event.data?.probeReply) return;
          removeEventListener('message', onReply);
          resolve(event.data.reply);
        };
        addEventListener('message', onReply);
        frame.contentWindow.frames[0].postMessage(message, '*');
      });
    };
    addEventListener('message', async (event) => {
      const data = event.data;
      if (event.source === frame.contentWindow.frames[0] && data?.probeError) { probe.errors.push(data.probeError); return; }
      if (event.source !== frame.contentWindow) return;
      if (data === 'retired') { probe.retires++; return; }
      if (data?.channel !== 'openchamber.sdk') return;
      const send = (message) => event.source.postMessage({ channel: data.channel, v: 1, ...message }, '*');
      if (data.type === 'hello') {
        const payload = { directory: '/a', features: { serviceBytes: true }, session: null };
        if (fontSize) {
          const colors = 'background elevated foreground muted subtle border hover selection focus primary mutedSurface elevatedForeground active selectionForeground primaryForeground primaryText successText warningText errorText infoText success warning error info';
          const tokens = Object.fromEntries(colors.split(' ').map((key) => [key, '#777']));
          Object.assign(tokens, { font: 'system-ui', mono: 'monospace', radius: '8px', fontSize });
          Object.assign(payload, { theme: { mode: 'light', tokens }, locale: 'en', surface: 'panel', connection: { connected: true, account: '' }, settings: {}, item: null });
          if (formFactor) payload.device = { formFactor, pointer: formFactor === 'phone' ? 'coarse' : 'fine', keyboard: 0, insets: { top: 0, right: 0, bottom: 0, left: 0 } };
          window.setPanelFont = (fontSize, font) => send({ type: 'ready', payload: {
            ...payload, theme: { ...payload.theme, tokens: { ...tokens, fontSize, font } },
          } });
        }
        send({ type: 'ready', payload });
      }
      if (data.type === 'open-url') {
        probe.links++;
        send({ type: 'result', id: data.id, ok: true });
      }
      if (data.type !== 'service-request') return;
      probe.requests++;
      const { method, path, query, body } = data.payload;
      if (probe.fail && path === '/api/jobs') {
        send({ type: 'result', id: data.id, ok: false, error: 'Private host details', code: probe.fail });
        return;
      }
      const response = await fetch(path + '?' + new URLSearchParams(query), { method, body });
      const bytes = new Uint8Array(await response.arrayBuffer());
      send({ type: 'result', id: data.id, ok: true, payload: { status: response.status, bytes } });
    });
    document.body.append(frame);
  }

  function jobScrollLayout() {
    const panel = document.querySelector('#panel');
    const body = panel.querySelector('.panel-body');
    const box = body.getBoundingClientRect();
    return { outer: panel.offsetWidth, client: body.clientWidth, gutter: body.offsetWidth - body.clientWidth,
      content: body.querySelector('.page').offsetWidth, height: body.clientHeight, scroll: body.scrollHeight,
      top: body.scrollTop, x: box.left, y: box.top, right: box.right, hover: body.matches(':hover'),
      rootHover: document.documentElement.matches(':hover'), moving: panel.getAnimations().length > 0,
      scrolling: body.hasAttribute('data-oc-scrolling'), mode: getComputedStyle(body).colorScheme };
  }

  function guestProbe(measure) {
    const error = (value) => parent.parent.postMessage({ probeError: value }, '*');
    addEventListener('error', (event) => error(event.message));
    addEventListener('unhandledrejection', (event) => error(String(event.reason)));
    addEventListener('message', (event) => {
      if (event.source !== parent.parent) return;
      const { selector, click, property, textZoom } = event.data;
      const element = selector && document.querySelector(selector);
      const root = document.documentElement;
      if (textZoom !== undefined) root.style.webkitTextSizeAdjust = `${textZoom}%`;
      if (property === 'escape') element?.dispatchEvent(new Event('cancel', { cancelable: true }));
      if (click) element?.click();
      if (property === 'panel-size') {
        const reply = { base: parseFloat(root.style.getPropertyValue('--base')), font: parseFloat(getComputedStyle(element).fontSize), family: root.style.getPropertyValue('--sans') };
        event.source.postMessage({ probeReply: true, reply }, '*');
        return;
      }
      if (property === 'box') {
        const rect = element?.getBoundingClientRect();
        const reply = rect && { font: parseFloat(getComputedStyle(element).fontSize), width: rect.width, height: rect.height, overflow: element.scrollWidth - element.clientWidth };
        event.source.postMessage({ probeReply: true, reply }, '*');
        return;
      }
      if (property === 'project-bar') {
        const bar = element.closest('.side');
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        const reply = {
          text: element.textContent,
          lines: Math.round(rect.height / parseFloat(style.lineHeight)),
          ellipsis: style.textOverflow === 'ellipsis' && style.overflowX !== 'visible' && element.scrollWidth > element.clientWidth,
          fits: rect.right <= bar.querySelector('.ext-links').getBoundingClientRect().left && document.documentElement.scrollWidth <= innerWidth,
          barHeight: bar.getBoundingClientRect().height,
          controls: [...bar.querySelectorAll('button, a')].map((control) => {
            const { x, y, width, height } = control.getBoundingClientRect();
            return [x, y, width, height];
          }),
        };
        event.source.postMessage({ probeReply: true, reply }, '*');
        return;
      }
      const reply = property === 'scroll-layout' ? measure() : property === 'hash' ? location.hash : property === 'text' ? element?.innerText ?? '' : Boolean(element);
      event.source.postMessage({ probeReply: true, reply }, '*');
    });
  }

  // ---------- The browser ----------

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    sequence += 1;
    pending.set(sequence, { resolve, reject });
    socket.send(JSON.stringify({ id: sequence, method, params }));
  });
  const run = async (expression) => {
    const out = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text);
    return out.result.value;
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function until(check, label, tries = 200) {
    for (let i = 0; i < tries; i += 1) {
      const value = await Promise.resolve().then(check).catch(() => null);
      if (value) return value;
      await wait(25);
    }
    throw new Error(`timed out waiting for ${label}`);
  }
  const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const has = (selector) => run(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
  const text = (selector) => run(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
  const see = (selector, pattern) => until(async () => pattern.test(await text(selector)), `${pattern} in ${selector}`);
  async function visit(where) {
    await send('Page.navigate', { url: 'about:blank' });
    await send('Page.navigate', { url: `${origin}${where}` });
    await until(() => has('main button.card, main .empty'), 'the app');
  }
  const open = () => visit('/#abcdefghijklmnopqrstuvwxyz');

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ui-screens-browser-'));
    server = http.createServer((request, response) => {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => handle(request, response, Buffer.concat(chunks).toString()));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
    chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run',
      '--no-default-browser-check', '--disable-gpu', '--disable-background-networking', '--disable-component-update',
      '--disable-sync', '--window-size=1440,900',
      ...(PANEL_TEXT_ZOOM ? ['--blink-settings=textSizeAdjustEnabled=true'] : []), 'about:blank'], { stdio: 'ignore' });
    const port = await until(() => fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0], 'Chrome');
    const page = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'), 'a page');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result);
    };
  });

  after(async () => {
    socket?.close();
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
      const gone = new Promise((resolve) => chrome.once('exit', resolve));
      chrome.kill();
      await gone;
    }
    server?.closeAllConnections();
    server?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  beforeEach(async () => {
    await send('Page.navigate', { url: 'about:blank' });
    reset();
  });

  for (const width of [390, 1450]) {
    it(`keeps the srcdoc panel bridge alive while navigating at ${width}px`, async () => {
      world.evals = world.analytics = true;
      world.job.artifacts = [{ id: 'note', name: 'note.md', kind: 'document', available: true }];
      await send('Page.navigate', { url: `${origin}/panel-wrapper.html?width=${width}` });
      await until(() => run('window.probe?.requests > 1'), 'panel boot');
      const guest = (selector, property, click) => run(`askPanel(${JSON.stringify({ selector, property, click })})`);
      const seeGuest = (selector, value) => until(async () => (await guest(selector, 'text')) === value, value);
      const tap = async (selector) => assert.ok(await guest(selector, null, true), selector);
      const phone = width < 1024;
      await seeGuest('main h1', 'Needs you');
      for (const [id, title] of [['evals', 'Evals'], ['analytics', 'Analytics'], ['needs', 'Needs you'], ['jobs', 'Jobs']]) {
        if (phone) await tap('[data-action="views"]');
        await tap(`[data-nav="${id}"]`);
        await seeGuest('main h1', title);
      }
      if (phone) {
        await tap('[data-action="views"]');
        await tap('[data-action="views-close"]');
        await until(async () => !(await guest('dialog[open] [data-nav]')), 'closed phone menu');
        await tap('[data-action="views"]');
        await guest('dialog[open]', 'escape');
        await until(async () => !(await guest('dialog[open] [data-nav]')), 'Escape closes the phone menu');
      }
      await tap('[data-layout="board"]');
      await tap('[data-layout="list"]');
      await tap('[data-focus="theme"]');
      await tap('[data-theme-choice="dark"]');
      await tap('[data-focus="help-link"]');
      await until(() => run('probe.links === 1'), 'Help handed to host');
      await tap('.skip');
      await tap('main [data-open="job"]');
      await seeGuest('#panel-title', 'A job');
      await tap('#panel [data-jobtab="artifacts"]');
      await tap('#panel [data-doc="note"]');
      await seeGuest('#panel-title', 'note.md');
      await seeGuest('#panel .doc-main h3', 'The recorded note');
      await tap('#panel [data-action="back"]');
      await seeGuest('#panel-title', 'A job');
      await tap('#panel [data-doc="note"]');
      await seeGuest('#panel-title', 'note.md');
      await tap('#panel [data-action="close"]');
      await seeGuest('#panel-title', 'A job');
      if (phone) {
        await tap('#panel [data-doc="note"]');
        await seeGuest('#panel-title', 'note.md');
        await tap('#scrim:not([hidden])');
        await seeGuest('#panel-title', 'A job');
      }
      await tap('#panel [data-action="close"]');
      await seeGuest('main h1', 'Jobs');
      await until(async () => !(await guest('#panel:not([hidden])')), 'closed job');
      assert.equal(await guest(null, 'hash'), '');
      const count = await run('probe.requests');
      await until(() => run(`probe.requests > ${count}`), 'a new service request after navigation');
      assert.deepEqual(await run('[probe.retires, probe.errors]'), [0, []]);
    });
  }

  it('recovers on the next scheduled check and removes Retry after repeated panel timeouts', async () => {
    await send('Page.navigate', { url: `${origin}/panel-wrapper.html?width=1450` });
    await until(() => run('window.probe?.requests > 1'), 'panel boot');
    const guest = (selector, property) => run(`askPanel(${JSON.stringify({ selector, property })})`);
    const banner = () => guest('main .banner', 'text');
    await run('probe.fail = "HOST_REJECTED"');
    await until(async () => /\(HOST_REJECTED\)/.test(await banner()), 'a host rejection');
    assert.doesNotMatch(await banner(), /Private host details|reopen/i);
    assert.ok(await guest('main [data-action="refresh"]'));
    await run('probe.fail = null');
    await until(async () => !(await banner()), 'recovered without pressing Retry');
    await run('probe.fail = "HOST_TIMEOUT"');
    await until(async () => /Closing and reopening the panel restarts it\./.test(await banner()), 'advice after three missed checks', 320);
    assert.match(await banner(), /\(HOST_TIMEOUT\)/);
    assert.equal(await guest('main [data-action="refresh"]'), false);
  });

  // ---------- Answering ----------

  const choice = (value) => `#panel input[value="${value}"]`;
  const SEND = '#panel [data-action="send"]';
  const locked = () => run(`[...document.querySelectorAll('#panel form input')].every((el) => el.disabled)
    && document.querySelector('#panel textarea').readOnly && document.querySelector('${SEND}').getAttribute('aria-disabled') === 'true'`);
  async function answerFirst() {
    await click('main button.card');
    await until(() => has(SEND), 'the form');
    await click(choice('one'));
    world.hold.add('answer');
    await click(SEND);
    await until(() => world.posts.length === 1, 'the answer to leave');
  }

  it('sends one answer while one is on its way, through repaints and reopening', async () => {
    await open();
    await answerFirst();
    const tryAgain = async (when) => {
      assert.ok(await locked(), `locked ${when}`);
      await click(choice('two'));
      await click(SEND);
      await wait(100);
      assert.equal(world.posts.length, 1, `one answer ${when}`);
      assert.ok(await run(`document.querySelector('${choice('one')}').checked`), `the choice stays ${when}`);
    };
    await tryAgain('straight away');
    world.job.feature = 'A job, renamed';
    await see('#panel-title', /renamed/);
    await tryAgain('after a repaint');
    await click('#panel [data-action="close"]');
    await click('main button.card');
    await until(() => has(SEND), 'the form again');
    await tryAgain('after reopening');
    world.job.pending = [];
    world.job.history.push(answered('d1', ['one']));
    releaseAll('answer');
    await see('#panel', /You answered here/);
  });

  it('keeps the same answer when the project changes before the reply', async () => {
    await visit('/panel.html');
    await answerFirst();
    await run(`window.switchTo('/b')`);
    await see('main', /This project has no jobs yet/);
    releaseAll('answer');
    await wait(200);
    await run(`window.switchTo('/a')`);
    await until(() => has('main button.card'), 'the first project');
    await click('main button.card');
    await see('#panel [data-role="error"]', /may have been saved/);
    await click(SEND);
    await until(() => world.posts.length === 2, 'the second try');
    assert.equal(world.posts[1].replyID, world.posts[0].replyID);
    assert.deepEqual(world.posts[1], world.posts[0]);
  });

  it('shows its own answer, never an older one, while the refresh is slow', async () => {
    await open();
    await answerFirst();
    world.hold.add('list').add('job');
    releaseAll('answer');
    await see('#panel', /Saved\. Refreshing…/);
    assert.doesNotMatch(await text('#panel .outcome'), /confirmed the Spec/);
    assert.ok(!(await has(SEND)), 'the answered question is not offered again');
    await click('#panel [data-action="close"]');
    await click('main button.card');
    await wait(100);
    assert.doesNotMatch(await text('#panel .outcome'), /confirmed the Spec/);
    world.job.pending = [];
    world.job.history.push(answered('d1', ['one']));
    world.held.length = 0;
    world.hold.clear();
    // The held reads are dropped; the next poll, or this retry, brings the new state.
    await run(`location.reload()`);
    await see('#panel', /You answered here/);
  });

  it('opens the decision whose card was chosen, and comes back to that card', async () => {
    reset([question('d1', 'First question?'), question('d2', 'Second question?')]);
    await open();
    const keys = await run(`[...document.querySelectorAll('main button.card')].map((el) => el.dataset.focus)`);
    assert.equal(new Set(keys).size, keys.length, `separate focus keys: ${keys}`);
    await run(`document.querySelectorAll('main button.card')[1].click()`);
    await see('#panel', /Second question\?/);
    assert.match(await run('location.hash'), /d2/);
    await click('#panel [data-action="close"]');
    await until(() => run(`document.activeElement === document.querySelectorAll('main button.card')[1]`), 'focus on the second card');
    await run(`document.querySelectorAll('main button.card')[0].click()`);
    await see('#panel', /First question\?/);
    await click('#panel [data-action="close"]');
    await run(`document.querySelectorAll('main button.card')[1].click()`);
    await see('#panel', /Second question\?/);
    await run(`location.reload()`);
    await wait(300);
    await see('#panel', /Second question\?/);
  });

  // ---------- A reply that arrives after the page has moved on ----------

  const version = (id, subject) => ({ ...question(id, `Question ${id}?`), subjectID: subject });
  const FIELD = '#panel textarea';
  const REVIEWED = '#panel [data-action="reviewed"]';
  const write = async (words) => {
    if (!(await run(`Boolean(document.querySelector('${BOX}')?.offsetParent)`))) await click('#panel [data-action="feedback"]');
    await run(`(() => { const el = document.querySelector('${BOX}'); el.focus(); el.value = ${JSON.stringify(words)}; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  };
  const untouched = async (words, when) => {
    assert.equal(await run(`document.querySelector('${BOX}').value`), words, `feedback ${when}`);
    assert.equal(await text('#panel [data-role="error"]'), '', `no message about another decision ${when}`);
    assert.doesNotMatch(await text('#panel'), /You answered here|Saved\. Refreshing|first attempt/, `no outcome of another decision ${when}`);
  };

  for (const how of ['recorded', 'superseded', 'refused', 'error', 'dropped']) {
    it(`leaves a newer version of the same subject alone when the old reply is ${how}`, async () => {
      reset([version('d1', 's')]);
      world.reply = how;
      await open();
      await answerFirst();
      world.job.pending = [version('d2', 's')];
      await see('#panel', /Question d2\?/);
      await until(() => has(REVIEWED), 'the new version');
      await click(REVIEWED);
      await write('Words for the new version');
      releaseAll('answer');
      await wait(400);
      await untouched('Words for the new version', 'after the reply');
      assert.ok(await run(`document.activeElement.matches('${BOX}')`), 'focus stays where it was');
      await click('#panel [data-action="close"]');
      await click('main button.card');
      await until(() => has(BOX), 'the form again');
      await untouched('Words for the new version', 'after reopening');
    });
  }

  it('keeps the newer version\u2019s own error message when the old reply arrives', async () => {
    reset([version('d1', 's')]);
    await open();
    await answerFirst();
    world.job.pending = [version('d2', 's')];
    await see('#panel', /Question d2\?/);
    await until(() => has(REVIEWED), 'the new version');
    await click(REVIEWED);
    await click(choice('two'));
    world.hold.delete('answer');
    world.reply = 'refused';
    await click(SEND);
    await see('#panel [data-role="error"]', /wasn.t accepted/);
    world.reply = 'recorded';
    releaseAll('answer');
    await wait(400);
    assert.match(await text('#panel [data-role="error"]'), /wasn.t accepted/);
  });

  it('still asks for the new version to be read after a late reply for another decision', async () => {
    reset([version('d1', 's1'), version('d2', 's2')]);
    await open();
    await answerFirst();
    await click('#panel [data-action="close"]');
    await run(`document.querySelector('main button.card[data-decision="d2"]').click()`);
    await see('#panel', /Question d2\?/);
    // The server has the first answer already; only its reply is late.
    world.job.pending = [version('d3', 's2')];
    await see('#panel', /Question d3\?/);
    await until(() => has(REVIEWED), 'the new version');
    await click(choice('one'));
    releaseAll('answer');
    await wait(400);
    assert.ok(await has(REVIEWED), 'still asks for it to be read');
    assert.equal(await run(`document.querySelector('${SEND}').getAttribute('aria-disabled')`), 'true');
    await click(SEND);
    await wait(150);
    assert.equal(world.posts.length, 1);
    assert.doesNotMatch(await text('#panel'), /You answered here|Saved\. Refreshing/);
  });

  // ---------- Archive and delete ----------

  it('shows the latest list and deletes exactly once', async () => {
    world.plan = (options) => ({ ...options, digest: `sha256:${options.all}`, skipped: [{ id: 'kept', reason: 'folder_missing' }],
      jobs: [{ id: 'old', feature: options.all ? 'Latest list' : 'Earlier list', stage: 'merged', closedAt: AT }] });
    await visit('/panel.html'); // the panel, where the message can also be sent
    assert.ok(!(await has('[data-focus="actions"]')), 'Actions is on the Jobs page only');
    await click('[data-nav="jobs"]');
    assert.ok(await run(`document.querySelectorAll('[data-focus="actions"]').length === 1 && Boolean(document.querySelector('#main .page-title [data-focus="actions"]'))`));
    world.hold.add('preview');
    await click('[data-focus="actions"]');
    await click('[data-cleanup="prune"]');
    await until(() => world.held.length === 1, 'the first preview');
    await click('#cleanup [data-cleanup-option="all"]');
    await until(() => world.held.length === 2, 'the second preview');
    release('preview', 1);
    await see('#cleanup', /Latest list/);
    release('preview', 0);
    await wait(200);
    assert.match(await text('#cleanup'), /Latest list/);
    assert.doesNotMatch(await text('#cleanup'), /Earlier list/);
    world.hold.add('cleanup');
    const run1 = '#cleanup [data-action="cleanup-run"]';
    await run(`for (let i = 0; i < 3; i += 1) document.querySelector('${run1}').click()`);
    await click(run1);
    await wait(150);
    // Nothing else starts while it runs: no new look, and so no second delete.
    const held = world.held.length;
    await run(`document.querySelector('#cleanup [data-action="cleanup-check"]')?.click()`);
    await wait(150);
    assert.equal(world.held.length, held, 'no new preview while deleting');
    assert.equal(await run(`document.querySelector('#cleanup [data-action="cleanup-check"]').getAttribute('aria-disabled')`), 'true');
    // Nor is its message sent: that would take the dialog from under the deletion.
    const sendIt = '#cleanup [data-send-text="copy-ask-job-kept"]';
    assert.equal(await run(`document.querySelector('${sendIt}').getAttribute('aria-disabled')`), 'true');
    await click(sendIt);
    await wait(150);
    assert.ok(!(await has('#cleanup [data-focus="run"][data-action="ask-confirm"]')), 'no message opens while deleting');
    assert.equal(world.posts.length, 1);
    assert.equal(world.posts[0].digest, 'sha256:true');
    releaseAll('cleanup');
    await see('#cleanup', /Deleted 1 job/);
    assert.equal(world.posts.length, 1);
  });

  for (const how of ['cancel', 'send']) {
    it(`returns to the cleanup dialog after a message opened from it: ${how}`, async () => {
      world.plan = (options) => ({ ...options, digest: 'sha256:h', jobs: [], skipped: [{ id: 'held', feature: 'Held', reason: 'folder_missing', path: 'factory/jobs/a-rather-long-folder-name-for-a-held-job' }] });
      await device(390, 844, true, async () => {
      await visit('/panel.html');
      await go('jobs');
      await click('[data-focus="actions"]');
      await click('[data-cleanup="prune"]');
      const action = '#cleanup [data-send-text="copy-ask-job-held"]';
      await until(() => has(action), 'Send to chat in the cleanup dialog');
      assert.ok(await run('innerWidth === 390 && document.documentElement.scrollWidth <= 390'), `no sideways scroll: ${await run('[innerWidth, document.documentElement.scrollWidth]')}`);
      await click(action);
      await until(async () => (await run(`document.querySelector('#cleanup [data-focus="run"]')?.getAttribute('aria-disabled')`)) === null, 'ready');
      await click(how === 'cancel' ? '#cleanup [data-focus="cancel"]' : '#cleanup [data-focus="run"]');
      await until(() => has(action), 'the cleanup dialog again');
      assert.ok(await has('#cleanup[open]'));
      assert.ok(await run(`document.activeElement === document.querySelector('${action}')`), 'focus back on its button');
      await click('#cleanup [data-action="cleanup-close"]');
      await until(async () => !(await has('#cleanup[open]')), 'closed');
      // The keyboard works again: the Actions menu opens with an arrow.
      await run(`document.querySelector('[data-focus="actions"]').focus()`);
      await press1('ArrowDown', 40);
      await until(() => has('[role="menu"]'), 'the menu by keyboard');
      });
    });
  }

  // ---------- Analytics ----------

  const size = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });

  it('offers no Analytics tab, and reads nothing, where the server has no report', async () => {
    await open();
    assert.ok(!(await has('[data-nav="analytics"]')));
    await run(`location.hash = '#/analytics'`);
    await see('#view-title', /Needs you/);
    assert.deepEqual(world.asked, []);
  });

  it('offers a fresh start when settings are damaged', async () => {
    world.analytics = true; world.refuse.analytics = 'analytics_settings';
    await open(); await click('[data-nav="analytics"]');
    await see('#main', /previous.*history.*no longer/i);
    assert.ok(!(await has('[data-period="refresh"]')));
    delete world.refuse.analytics;
    await click('[data-action="analytics-on"]');
    await see('.period-dates', /2026/);
  });

  it('can restart after settings become damaged while a previous report is visible', async () => {
    world.analytics = true;
    await open(); await click('[data-nav="analytics"]');
    await see('.period-dates', /2026/);
    world.refuse.analytics = 'analytics_settings';
    await click('[data-period="refresh"]');
    await see('[data-action="analytics-on"]', /Turn on/);
    delete world.refuse.analytics;
    await click('[data-action="analytics-on"]');
    await see('.period-dates', /2026/);
    assert.equal(world.asked.filter((x) => x === 'analytics-on').length, 1);
  });

  it('never offers activation again while the enabled report is getting ready', async () => {
    world.analytics = true; world.analyticsEnabled = false;
    await open(); await click('[data-nav="analytics"]');
    await see('[data-action="analytics-on"]', /Turn on/);
    world.hold.add('analytics');
    await click('[data-action="analytics-on"]');
    await see('#said', /Analytics is on/);
    await until(() => world.held.some((entry) => entry.route === 'analytics'), 'report request');
    assert.ok(!(await has('[data-action="analytics-on"]')));
    assert.doesNotMatch(await text('#main'), /turned off/i);
    assert.equal(world.asked.filter((x) => x === 'analytics-on').length, 1);
    releaseAll('analytics');
    await see('.period-dates', /2026/);
  });

  it('can turn Analytics back on after a later report says it was turned off', async () => {
    world.analytics = true; world.analyticsEnabled = false;
    await open(); await click('[data-nav="analytics"]');
    await see('[data-action="analytics-on"]', /Turn on/);
    await click('[data-action="analytics-on"]');
    await see('.period-dates', /2026/);
    world.analyticsEnabled = false;
    await click('[data-range="month"]');
    await see('[data-action="analytics-on"]', /Turn on/);
    await click('[data-action="analytics-on"]');
    await see('.period-dates', /2026/);
    assert.equal(world.asked.filter((x) => x === 'analytics-on').length, 2);
  });

  it('announces activation before reading, without losing it to the date range', async () => {
    world.analytics = true; world.analyticsEnabled = false;
    await open(); await click('[data-nav="analytics"]');
    await see('[data-action="analytics-on"]', /Turn on/);
    world.hold.add('analytics');
    await click('[data-action="analytics-on"]');
    await see('#said', /Analytics is on/);
    await until(() => world.held.some((entry) => entry.route === 'analytics'), 'report request');
    releaseAll('analytics');
    await see('.period-dates', /2026/);
    assert.match(await text('#said'), /Analytics is on/);
    assert.equal(await run('document.activeElement.id'), 'view-title');
  });

  it('keeps activation clear and focuses Retry when reading fails', async () => {
    world.analytics = true; world.analyticsEnabled = false;
    await open(); await click('[data-nav="analytics"]');
    await see('[data-action="analytics-on"]', /Turn on/);
    world.refuse.analytics = true;
    await click('[data-action="analytics-on"]');
    await see('#said', /Analytics is on/);
    await see('#main', /Analytics is on[\s\S]*couldn’t be read/i);
    assert.equal(await run('document.activeElement.dataset.period'), 'refresh');
    delete world.refuse.analytics;
    await click('[data-period="refresh"]');
    await see('.period-dates', /2026/);
  });

  it('finishes loading if Analytics is reopened while an old report is in flight', async () => {
    world.analytics = true; world.hold.add('analytics');
    await open(); await click('[data-nav="analytics"]');
    await until(() => world.held.some((entry) => entry.route === 'analytics'), 'held report');
    await click('[data-nav="jobs"]');
    await see('#view-title', /Jobs/);
    await click('[data-nav="analytics"]');
    releaseAll('analytics');
    await see('.period-dates', /2026/);
  });

  it('changes the period, opens the jobs behind a bar beside the chart, and comes back from a job', async () => {
    world.analytics = true;
    await size(1440, 500);
    try {
      await open();
      await click('[data-nav="analytics"]');
      await see('.period-dates', /23 Feb . 1 Mar 2026/);
      await click('[data-range="month"]');
      await see('.period-dates', /31 Jan . 1 Mar 2026/);
      await click('[data-period="earlier"]');
      await see('.period-dates', /1 . 30 Jan 2026/);
      await see('[data-section="longest"]', /job[\s\S]*2 h/);
      const bar = '[data-sel="stage|build|"]';
      assert.match(await run(`document.querySelector('${bar}').getAttribute('aria-label')`), /The time of 1 visit: 60 min.*Click to see the jobs/);
      await run(`document.querySelector('${bar}').focus()`);
      await click(bar);
      await see('#panel', /Building[\s\S]*job[\s\S]*about typical/);
      assert.ok(await run(`!document.querySelector('#app').inert && document.querySelector('#scrim').hidden`), 'the chart stays in use beside the panel');
      assert.equal(await run(`document.querySelector('${bar}').getAttribute('aria-expanded')`), 'true');
      await click('[data-sel="review|code|"]');
      await see('#panel', /Code review/);
      await run(`document.querySelector('${bar}').focus()`);
      await click(bar);
      await see('#panel', /Building/);
      const asked = world.asked.length;
      await click('#panel button.card');
      await see('#panel', /Where the time went[\s\S]*Longest step[\s\S]*Review rounds[\s\S]*updated|Where the time went[\s\S]*60 min not recorded/);
      assert.match(await text('#panel'), /60 min agent time · 60 min not recorded/);
      await click('#panel [data-action="back"]');
      await until(() => run(`document.activeElement.dataset.focus === 'drill-job'`), 'focus on the job in the list');
      await click('#panel [data-action="close"]');
      await until(() => run(`document.activeElement.dataset.focus === 'sel-stage|build|'`), 'focus on the bar');
      assert.ok(await run(`document.querySelector('#panel').hidden`));
      assert.equal(world.asked.length, asked, 'the report is not read again');
      await click('[data-nav="jobs"]');
      await click('[data-nav="analytics"]');
      await see('.period-dates', /1 . 30 Jan 2026/);
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
    }
  });

  const tap = async (key, code, vk, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: vk, modifiers });
  };
  // Everything that could shift: the page's size, how far it is scrolled, and where each thing on it is.
  const geometry = () => run(`JSON.stringify([document.documentElement.scrollWidth, document.documentElement.scrollHeight, scrollX, scrollY,
    ...[...document.querySelectorAll('#app h1, #app h2, #app h3, #app button')].map((el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); })])`);

  it('floats the panel over Analytics without moving the page, and stays out of the way', async () => {
    world.analytics = true;
    const BAR = '[data-sel="stage|build|"]';
    const OTHER = '[data-sel="review|code|"]';
    const hidden = () => run(`document.querySelector('#panel').hidden`);
    const focused = () => run('document.activeElement.dataset.focus ?? document.activeElement.id');
    try {
      for (const width of [1024, 1440, 1920]) {
        await size(width, 700);
        await analytics();
        await run(`document.querySelector('${BAR}').scrollIntoView({ block: 'center' }); document.querySelector('${BAR}').focus({ preventScroll: true })`);
        const before = await geometry();
        await click(BAR);
        await see('#panel', /Building/);
        await wait(300);
        assert.equal(await geometry(), before, `nothing moves at ${width}`);
        assert.equal(await focused(), 'panel-title');
        assert.ok(await run(`!document.querySelector('#app').inert && document.querySelector('#scrim').hidden && !document.body.classList.contains('panel-open')
          && document.querySelector('#panel').getAttribute('aria-modal') === 'false' && getComputedStyle(document.querySelector('#panel')).boxShadow !== 'none'`));

        // Another item swaps the content in place: no second slide, focus on the new title.
        await click(OTHER);
        await see('#panel-title', /Code review/);
        assert.equal(await run(`document.querySelector('#panel').getAnimations().length`), 0);
        assert.equal(await focused(), 'panel-title');
        assert.equal(await run(`document.querySelector('${OTHER}').getAttribute('aria-expanded')`), 'true');

        await click('#view-title');
        assert.ok(!(await hidden()), 'a click on the page leaves it open');
        await tap('Escape', 'Escape', 27);
        await until(hidden, 'the panel closed');
        assert.equal(await focused(), 'sel-review|code|');
      }

      // Tab leaves the panel freely. Onto something under it: the panel closes and focus stays there.
      await size(1024, 700);
      await click(BAR);
      await see('#panel', /Building/);
      await wait(300);
      const covered = await run(`(() => {
        const over = document.querySelector('#panel').getBoundingClientRect();
        const list = [...document.querySelectorAll('#main button, #main a[href], #main input, #main summary, #main [tabindex="0"]')].filter((el) => el.tabIndex >= 0 && el.offsetParent !== null);
        // The panel runs from the navbar to the foot, so across is what decides.
        const under = (el) => { const r = el.getBoundingClientRect(); return r.left + r.width / 2 > over.left; };
        const at = list.findIndex((el, i) => i > 0 && under(el) && !under(list[i - 1]));
        list[at - 1].focus();
        return list[at].dataset.focus;
      })()`);
      assert.ok(!(await hidden()), 'focus on a visible item leaves it open');
      await tap('Tab', 'Tab', 9);
      await until(hidden, 'the panel closed');
      assert.equal(await focused(), covered);

      // No room: the modal version, with its blur.
      await size(832, 700);
      await analytics();
      await click(BAR);
      await see('#panel', /Building/);
      assert.ok(await run(`document.querySelector('#app').inert && !document.querySelector('#scrim').hidden && document.querySelector('#panel').getAttribute('aria-modal') === 'true'`));
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
    }
  });

  it('sends the notice on screen once, by digest, and keeps the text when that fails', async () => {
    const notice = { digest: 'sha256:n', status: 'not_sent', deliverable: true };
    world.job.pending = [];
    world.job.blocked = [{ decisionID: 'b1', kind: 'plan_confirmation', repair: 'Restore plan.md.', notice }];
    const SEND_IT = '#panel [data-repair]';
    await open();
    await run(`location.hash = '#/jobs/item/job'`);
    await until(() => has(SEND_IT), 'the button');
    world.reply = 'error';
    await click(SEND_IT);
    await see('#panel .notice', /may have been sent\. Sending again is safe\./);
    assert.match(await text('#panel .notice'), /Restore plan\.md\./);
    world.reply = 'recorded';
    world.hold.add('answer');
    await run(`const b = document.querySelector('${SEND_IT}'); b.focus(); b.click(); b.click()`);
    await click(SEND_IT);
    await see('#panel .notice', /Sending…/);
    releaseAll('answer');
    await see('#panel .notice', /Saved, delivering to your agent/);
    assert.equal(world.posts.length, 2, 'one for each deliberate press');
    const [first, second] = world.posts;
    assert.deepEqual(second, first, 'the retry is the same body');
    assert.deepEqual({ ...second, replyID: 'r' }, { job: 'job', incarnation: 'i', decisionID: 'b1', viewedDigest: 'sha256:n', replyID: 'r', repair: true });
    assert.ok(!(await has(SEND_IT)));
    assert.match(await run('document.activeElement.textContent'), /Saved, delivering/);
    assert.equal(await text('#said'), 'Response sent');
    world.job.blocked[0].notice = { ...notice, status: 'picked_up' };
    await see('#panel .notice', /Your agent has it/);
  });

  it('says why a send was refused, keeps what the engine still reports, and keeps the draft', async () => {
    const notice = { digest: 'sha256:n', status: 'not_sent', deliverable: true };
    const blocked = { decisionID: 'd1', kind: 'question', repair: 'Restore plan.md.', notice };
    const waiting = world.job.pending;
    const SEND_IT = '[data-repair]';
    await open();
    await run(`location.hash = '#/jobs/item/job'`);
    await until(() => has(SEND), 'the form');
    await write('half an answer');
    Object.assign(world.job, { pending: [], blocked: [blocked] });
    await until(() => has(SEND_IT), 'the button');

    for (const [how, reason] of [['superseded', /This changed, so nothing was sent/], ['rejected', /Nothing was sent/], ['invalid', /isn’t valid/], ['dropped', /may have been sent/]]) {
      world.reply = how;
      await click(SEND_IT);
      await see('#panel', reason);
      assert.match(await text('#panel'), /Restore plan\.md\./, `${how}: the engine still reports it`);
      assert.ok(await has(SEND_IT));
    }

    // The engine says it is gone: it goes, and the reason stays, on the job and on Needs you.
    world.reply = 'superseded';
    world.hold.add('answer');
    await click(SEND_IT);
    await see('#panel', /Sending…/);
    world.job.blocked = [];
    releaseAll('answer');
    await until(async () => !(await has(SEND_IT)), 'the notice gone');
    await see('#panel', /This changed, so nothing was sent/);

    // The decision comes back: what was typed for it is still there.
    world.job.pending = waiting;
    await until(() => has(BOX), 'the form again');
    assert.equal(await run(`document.querySelector('${BOX}').value`), 'half an answer');

    // The same from Needs you.
    await click('#panel [data-action="close"]');
    await run(`location.hash = '#/needs'`);
    Object.assign(world.job, { pending: [], blocked: [blocked] });
    await until(() => has(SEND_IT), 'the button on Needs you');
    world.hold.add('answer');
    await click(SEND_IT);
    await see('#main', /Sending…/);
    world.job.blocked = [];
    releaseAll('answer');
    await see('#main', /A job: This changed, so nothing was sent/);
    assert.ok(!(await has(SEND_IT)));
  });

  it('keeps the header in place however far something inside is scrolled or tabbed to', async () => {
    const tasks = `${'Line of the plan.\n\n'.repeat(60)}${'- [ ] A task\n'.repeat(40)}`;
    world.job.pending = [{ ...question('d1', 'First question?'), prompt: tasks }];
    world.job.pending[0].subject = tasks;
    for (const [width, height] of [[480, 800], [1440, 900]]) {
      await size(width, height);
      try {
        await open();
        await click('main button.card');
        await until(() => has(SEND), 'the form');
        // Hidden text far down the scrolling part, as task lists and tables have.
        const found = await run(`(async () => {
          const panel = document.querySelector('#panel');
          // (In its own line: a grid would place it at the top.)
          const line = document.createElement('p');
          line.innerHTML = 'End <span class="sr">To do</span>';
          panel.querySelector('.panel-body .page').append(line);
          const head = () => Math.abs(panel.querySelector('.panel-head').getBoundingClientRect().top - panel.getBoundingClientRect().top) < 1;
          const bad = [];
          for (const el of panel.querySelectorAll('*')) { el.scrollIntoView({ block: 'center' }); if (panel.scrollTop || !head()) { bad.push(el.tagName + el.className); break; } }
          for (const el of panel.querySelectorAll('button, input, textarea, [tabindex="0"]')) { el.focus(); if (panel.scrollTop || !head()) { bad.push('focus ' + el.tagName); break; } }
          return { bad, pinned: !panel.hasAttribute('data-flow') };
        })()`);
        assert.deepEqual(found, { bad: [], pinned: true }, `at ${width}`);
      } finally {
        await send('Emulation.clearDeviceMetricsOverride');
      }
    }
  });

  it('names a job in the report by its ID', async () => {
    world.analytics = true;
    await open();
    await click('[data-nav="analytics"]');
    await see('[data-section="longest"] .row-label', /^job$/);
  });

  // ---------- What needs you, from an opened job ----------

  const analytics = async () => {
    await open();
    await click('[data-nav="analytics"]');
    await until(() => has('[data-section="longest"]'), 'the report');
  };
  const fromLongest = async () => {
    await click('[data-section="longest"] button.row');
    await see('#panel', /Where the time went/);
  };

  it('shows the same question and actions from Needs you, Jobs and Analytics', async () => {
    world.analytics = true;
    const seen = () => run(`JSON.stringify([...document.querySelectorAll('#panel .question-line, #panel form input, #panel .page button.card, #panel [data-action="send"], #panel [data-action="feedback"]')]
      .map((el) => el.value || el.textContent.trim()))`);
    await open();
    await click('main button.card');
    await until(() => has(SEND), 'the form');
    const fromNeeds = await seen();
    await click('#panel [data-action="close"]');
    await click('[data-nav="jobs"]');
    await click('main button.card');
    await until(() => has(SEND), 'the form');
    assert.equal(await seen(), fromNeeds);
    await click('#panel [data-action="close"]');
    await click('[data-nav="analytics"]');
    await until(() => has('[data-section="longest"]'), 'the report');
    await fromLongest();
    await until(() => has(SEND), 'the form');
    assert.equal(await seen(), fromNeeds);
    assert.match(fromNeeds, /Waiting since/);
  });

  it('keeps the question first, adds only times, and returns to the list once it is answered', async () => {
    world.analytics = true;
    await analytics();
    await see('[data-section="waiting"]', /Waited for you/);
    await click('[data-focus="sel-now|pending"]');
    await see('#panel', /job[\s\S]*Waiting for you[\s\S]*Question for you/);
    await click('#panel button.card');
    await see('#panel', /See where the time went[\s\S]*First question\?[\s\S]*Where the time went[\s\S]*Decisions/);
    assert.doesNotMatch(await text('#panel'), /Job details/);
    assert.doesNotMatch(await text('#panel .went'), /Waiting for you/);
    assert.ok(!(await has('#panel .went button, #panel .went input')), 'the time section has no actions');
    await click('#panel [data-action="to-time"]');
    assert.ok(await run(`document.activeElement.matches('#panel [data-time]')`));
    await click(choice('one'));
    world.hold.add('answer');
    await click(SEND);
    await until(() => world.posts.length === 1, 'the answer to leave');
    world.job.pending = [];
    world.job.history.push({ ...answered('d1', ['one']), delivery: 'picked_up' });
    releaseAll('answer');
    await see('#panel', /You answered here/);
    await until(async () => /^0/.test((await text('[data-focus="sel-now|pending"]')).trim()), 'counts to refresh');
    await click('#panel [data-action="back"]');
    await see('#panel', /Decisions to answer now[\s\S]*No jobs here/);
  });

  it('says what a stopped job needs', async () => {
    reset([{ ...question('s1', 'Try again?'), kind: 'stuck' }]);
    world.analytics = true;
    world.job.stage = 'needs-human';
    await analytics();
    await click('[data-sel="now|stopped"]');
    await see('#panel', /Waiting for you[\s\S]*Try again or leave it/);
    await click('#panel button.card');
    await see('#panel', /Waiting since[\s\S]*Where the time went/);
    assert.ok(await has(SEND));
  });

  it('shows a saved answer that was not picked up with its next step, not as a new question', async () => {
    reset([]);
    world.analytics = true;
    world.job.delivery = { receiver: 'none' };
    world.job.history = [{ ...answered('d1', ['one']), delivery: 'saved' }];
    await analytics();
    await click('[data-sel="now|open"]');
    await see('#panel', /job[\s\S]*Not picked up yet/);
    await click('#panel button.card');
    await see('#panel', /\/nitm:factory start job[\s\S]*Where the time went/);
    assert.ok(!(await has(SEND)));
    assert.doesNotMatch(await text('#panel'), /Waiting for you|Nothing needed/);
  });

  it('says a finished job needs nothing', async () => {
    reset([]);
    world.analytics = true;
    Object.assign(world.job, { stage: 'merged', merged: true, history: [] });
    await analytics();
    await fromLongest();
    await see('#panel', /Nothing needed from you[\s\S]*Where the time went/);
    assert.ok(!(await has(SEND)));
      });

  // The old document answers until the new one is there: wait for one without this mark.
  const reload = async () => {
    await run('window.leaving = true; location.reload()');
    await until(() => run('!window.leaving'), 'the new document');
  };

  it('keeps the Evals tab through a reload, and shows times measured here', async () => {
    world.evals = true;
    const level = checks.picker.levels[0];
    const before = level.time;
    level.time = [{ ...before[0], measured: { minutes: 12, runs: 3, waitExcluded: false } }];
    try {
      await open();
      await click('[data-nav="evals"]');
      await click('[data-tab="exercises"]');
      await see('#main', /Usually about 12 min here \(3 runs\), including waits for you/);
      await reload();
      await see('#main', /Usually about 12 min here/);
      assert.equal(await run(`document.querySelector('.tabs [aria-current="page"]').dataset.tab`), 'exercises');
      await click('.tabs [data-tab="status"]');
      await click('[data-sheet="gap:g"]');
      await see('#panel', /Details\.\s+Show fix/);
      await reload();
      await see('#panel', /Details\.\s+Show fix/);
    } finally { level.time = before; }
  });

  it('does not move the Evals tabs or the checks when the tab changes or the panel opens', async () => {
    world.evals = true;
    await open();
    await click('[data-nav="evals"]');
    const at = () => run(`JSON.stringify([...document.querySelectorAll('nav.tabs, .checks')].map((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y + scrollY, r.width]; }))`);
    await see('.checks h3', /^Checks$/);
    const before = await at();
    for (const tab of ['results', 'status']) await click(`.tabs [data-tab="${tab}"]`);
    assert.equal(await at(), before);
    await click('[data-sheet="gap:g"]');
    await see('#panel', /Details\.\s+Show fix/);
    assert.equal(await at(), before);
  });

  it('links to the guide, the issue page and the website, and sends nothing with them', async () => {
    await open();
    const repo = 'https://github.com/ninjasitm/ai-assisted-dev-toolkit';
    const links = [[`${repo}#using-the-factory-app`, 'Help: read the guide on GitHub'], [`${repo}/issues`, 'Report an issue on GitHub'], ['https://ninjasitm.com/', 'Ninjas in the Machine website']];
    assert.deepEqual(await run(`[...document.querySelectorAll('.side a.ext')].map((a) => [a.getAttribute('href'), a.target, a.rel, a.getAttribute('aria-label'), a.dataset.tip, a.querySelectorAll('svg, img').length, a.innerText.trim()])`),
      links.map(([url, tip]) => [url, '_blank', 'noopener noreferrer', `${tip}, opens in a new tab`, tip, 1, '']));
    assert.ok(await run(`document.querySelector('.site-link img').naturalWidth === 105`), 'the mark loads from the app itself');
    assert.ok(await run(`[...document.querySelectorAll('.ext')].every((a) => a.offsetWidth >= 40 && a.offsetHeight >= 40)`));
    await run(`window.opened = []; window.open = (...args) => { window.opened.push(args); }; true`);
    const before = await run('location.href');
    for (const kind of ['help', 'report', 'site']) await click(`.${kind}-link`);
    await until(() => run('window.opened.length === 3'), 'the links to open');
    assert.deepEqual(await run('window.opened'), links.map(([url]) => [url, '_blank', 'noopener,noreferrer']));
    assert.equal(await run('location.href'), before);
  });

  it('changes the theme from one button and its menu, by keyboard too', async () => {
    await open();
    const button = `document.querySelector('.theme-button')`;
    assert.deepEqual(await run(`[${button}.getAttribute('aria-label'), ${button}.dataset.tip, ${button}.innerText.trim(), ${button}.querySelector('svg').dataset.icon]`), ['Theme: System', 'Theme: System', '', 'system']);
    await click('.theme-button');
    assert.deepEqual(await run(`[...document.querySelectorAll('.menu [role="menuitemradio"]')].map((el) => [el.textContent.trim(), el.getAttribute('aria-checked')])`), [['Light', 'false'], ['Dark', 'false'], ['System', 'true']]);
    const key = (name) => run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '${name}', bubbles: true }))`);
    await key('ArrowDown');
    assert.equal(await run('document.activeElement.textContent.trim()'), 'Dark');
    await key('Escape');
    assert.ok(await run(`!document.querySelector('.menu') && document.activeElement === ${button}`), 'Escape returns to the button');
    await click('.theme-button');
    await click('#view-title');
    assert.ok(!(await has('.menu')), 'a click outside closes it');
    await click('.theme-button');
    await click('[data-theme-choice="dark"]');
    await until(() => run(`document.documentElement.dataset.theme === 'dark' && ${button}.getAttribute('aria-label') === 'Theme: Dark'`), 'the dark theme');
    assert.ok(await run(`!document.querySelector('.menu') && document.activeElement === ${button}`));
  });

  it('keeps the chosen tab, its focus and the scroll place while the job refreshes', async () => {
    world.job.artifacts = [{ id: 'att_a', kind: 'document', name: 'docs/a.md', available: true, sha256: 'sha256:a' }];
    await send('Emulation.setDeviceMetricsOverride', { width: 480, height: 420, deviceScaleFactor: 1, mobile: false });
    try {
      await open();
      await click('main button.card');
      await see('#panel', /Decisions/);
      await run(`document.querySelector('[data-jobtab="artifacts"]').focus()`);
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await see('#panel', /a\.md/);
      const place = `[...document.querySelectorAll('#panel, #panel [data-scroll]')].map((el) => el.scrollTop)`;
      await run(`[...document.querySelectorAll('#panel, #panel [data-scroll]')].forEach((el) => { el.scrollTop = el.scrollHeight; })`);
      const before = await run(place);
      world.job.branch = 'factory/later';
      await see('#panel', /factory\/later/);
      assert.equal(await run(`document.querySelector('[data-jobtab][aria-current="page"]').dataset.jobtab`), 'artifacts');
      assert.equal(await run('document.activeElement.dataset.focus'), 'jobtab-artifacts');
      assert.deepEqual(await run(place), before);
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
    }
  });

  // ---------- Evals ----------

  it('offers no Evals tab, and reads nothing, where the server has no checks', async () => {
    await open();
    assert.ok(!(await has('[data-nav="evals"]')));
    await run(`location.hash = '#/evals'`);
    await see('#view-title', /Needs you/);
    assert.deepEqual(world.asked, []);
  });

  it('shows the gaps first, starts nothing, and opens details beside the page', async () => {
    world.evals = true;
    await open();
    await click('[data-nav="evals"]');
    await see('#main', /Fix 1 thing first[\s\S]*doesn.t test whether agents follow the rules/);
    assert.doesNotMatch(await text('#main'), /Ready to use/);
    await click('[data-tab="exercises"]');
    await see('#main', /Estimate 5–10 min, 10–30k tokens[\s\S]*3\. Start[\s\S]*Exercises aren.t available in this setup/);
    assert.match(await text('#main'), /Fix the open count\.[\s\S]*No exercises yet/);
    // Nothing to start, choose or repeat until the server says so.
    assert.ok(!(await has('[data-exercise]')) && !(await has('[data-choice]')));
    // With the server's word, the warning comes first, and Cancel puts focus back.
    checks.exercise = { status: 'ready', current: null };
    await run('location.reload()');
    await see('#main', /Start exercise/);
    await click('[data-choice="a"]');
    assert.equal(await run(`document.querySelector('[data-choice="a"]').getAttribute('aria-pressed')`), 'true');
    await run(`document.querySelector('[data-focus="start"]').focus()`);
    await click('[data-focus="start"]');
    await see('#cleanup', /not a sandbox[\s\S]*Paid models cost money[\s\S]*I understand, continue/);
    await click('#cleanup [data-focus="cancel"]');
    await until(() => run(`!document.querySelector('#cleanup').open && document.activeElement.dataset.focus === 'start'`), 'focus on Start');
    delete checks.exercise;
    await click('[data-tab="results"]');
    await see('#main', /No exercise has been run[\s\S]*No setup check is recorded/);
    await run('history.back()');
    await see('#main', /2\. Read the request/);
    await click('[data-tab="status"]');
    await run(`document.querySelector('[data-sheet="gap:g"]').focus()`);
    await click('[data-sheet="gap:g"]');
    await see('#panel', /Details\.\s+Show fix/);
    assert.ok(await run(`!document.querySelector('#app').inert && document.querySelector('#scrim').hidden`));
    await click('#panel [data-action="full"]');
    assert.ok(await run(`document.querySelector('#app').inert`), 'full screen covers the page');
    await click('#panel [data-action="close"]');
    await until(() => run(`document.activeElement.dataset.focus === 'sheet-gap:g'`), 'focus on the card');
  });

  for (const [where, address] of [['a browser', '/#abcdefghijklmnopqrstuvwxyz'], ['the panel', '/panel.html']]) {
    it(`starts an exercise with a key, opens its decision from the chat and answers it there, in ${where}`, async () => {
    try {
      world.evals = true;
      const decision = { job: 'practice', decisionID: 'd1', label: 'Plan ready for you' };
      world.running = { state: 'running', id: EXERCISE, tier: 1, prompt: { id: 'a', name: 'Open', text: 'Fix it.' }, startedAt: new Date().toISOString(), steps: [], decision, finish: false,
        chat: { cursor: 1, agent: 'waiting', messages: [{ id: 'decision-d1', kind: 'approval', job: 'practice', decisionID: 'd1', label: decision.label }] } };
      checks.exercise = { status: 'ready', key: false, current: null };
      await visit(address);
      await click('[data-nav="evals"]');
      await see('#main', /Fix 1 thing/);
      await click('[data-tab="exercises"]');
      await until(() => has('[data-focus="start"]'), 'Start');
      await click('[data-focus="start"]');
      await see('#cleanup', /API key from Anthropic/);
      await click('#cleanup [data-focus="run"]');
      await see('#cleanup', /Paste an API key first/);
      const paste = (key) => run(`document.querySelector('#exercise-key').value = ${JSON.stringify(key)}`);
      await paste('not a key');
      await click('#cleanup [data-focus="run"]');
      await see('#cleanup', /doesn.t look like an API key/);
      await paste('sk-wrong-key');
      await click('#cleanup [data-focus="run"]');
      await see('#cleanup', /That key isn.t valid/);
      assert.ok(await run(`document.querySelector('#exercise-key').value === '' && !document.body.innerHTML.includes('sk-wrong')`), 'gone from the box and the page');
      await paste('sk-good-key');
      await click('#cleanup [data-focus="run"]');
      await see('#main', /Plan ready for you/);
      assert.equal(world.posts.at(-1).action, 'start');
      assert.ok(await run(`!JSON.stringify([location.href, { ...sessionStorage }, { ...localStorage }]).includes('sk-good-key')`));
      await click('.msg-approval button.card');
      await see('#panel', /First question\?/);
      if (address === '/panel.html') assert.equal(await run('location.hash'), '');
      else assert.ok(await run(`location.hash.includes('/evals/item/practice/for/d1') && location.hash.includes('x=${EXERCISE}')`));
      await click('#panel input[value="one"]');
      await click('#panel [data-action="send"]');
      await until(() => world.posts.at(-1).action === 'answer', 'the answer');
      const sent = world.posts.at(-1);
      assert.deepEqual([sent.id, sent.job, sent.decisionID, sent.answer.selected], [EXERCISE, 'practice', 'd1', ['one']]);
      if (address === '/panel.html') await click('#panel [data-action="close"]');
      else await run('history.back()');
      await until(() => has('[data-focus="finish"]'), 'Finish exercise');
      await click('[data-nav="needs"]');
      await see('#main', /Needs you/);
      assert.doesNotMatch(await text('#main'), /Cutoff/);
    } finally { delete checks.exercise; }
    });
  }

  it('keeps the chat at its newest message, sends a prepared answer and says when it isn’t updating', async () => {
    try {
      world.evals = true;
      const lines = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, from: 'agent', text: `Line ${i}` }));
      const current = { state: 'running', id: EXERCISE, tier: 2, prompt: { id: 'a', name: 'Today', text: 'Add it.' }, startedAt: new Date().toISOString(), steps: [], decision: null, finish: false,
        cards: [{ id: 'status', label: 'Cancelled orders', text: 'Leave cancelled orders out.' }], chat: { cursor: 40, agent: 'waiting', messages: lines } };
      checks.exercise = { status: 'ready', key: true, model: 'm', current };
      await visit('/#abcdefghijklmnopqrstuvwxyz');
      await click('[data-nav="evals"]');
      await see('#main', /Fix 1 thing/);
      await click('[data-tab="exercises"]');
      const end = () => run('scrollY + innerHeight >= document.documentElement.scrollHeight - 2');
      await until(end, 'opens at the newest message');
      const add = (text) => { const now = checks.exercise.current; checks.exercise.current = { ...now, chat: { ...now.chat, cursor: now.chat.cursor + 1, messages: [...now.chat.messages, { id: text, from: 'agent', text }] } }; };
      add('followed');
      await see('#main', /followed/);
      await until(end, 'follows someone at the end');
      await run('scrollTo(0, 120)');
      add('later');
      await see('#main', /later/);
      assert.equal(await run('scrollY'), 120, 'someone reading older messages is left there');
      world.refuse.news = { code: 'unavailable', message: 'Down.' };
      await see('.chat', /Not connected\./);
      delete world.refuse.news;
      await until(async () => !/Not connected/.test(await text('.chat')), 'connected again');
      await click('[data-card="status"]');
      await until(async () => !(await has('[data-card]')), 'the card is used');
      assert.deepEqual(world.posts.at(-1), { action: 'card', id: EXERCISE, card: 'status' });
      assert.equal((await text('.chat')).match(/Leave cancelled orders out\./g).length, 1);
      await until(end, 'your own message is shown');
    } finally { delete checks.exercise; }
  });

  it('never shows one project’s checks under another, however late they arrive', async () => {
    world.evals = true;
    await visit('/panel.html');
    world.hold.add('evals');
    await click('[data-nav="evals"]');
    await until(() => world.held.length === 1, 'the first read');
    await run(`window.switchTo('/b')`);
    await until(() => world.held.length === 2, 'the read for the second project');
    release('evals', 1);
    await see('#main', /Only in b/);
    releaseAll('evals');
    await wait(200);
    assert.match(await text('#main'), /Only in b/);
    assert.doesNotMatch(await text('#main'), /A blank is unfilled/);
  });

  for (const place of ['Evals sheet', 'Analytics sheet', 'job inside Analytics']) {
    it(`clears the ${place} when the Factory panel switches projects`, async () => {
      world.evals = world.analytics = world.noOtherViews = true;
      await visit('/panel.html');
      if (place === 'Evals sheet') {
        await click('[data-nav="evals"]');
        await until(() => has('[data-sheet="gap:g"]'), 'the check');
        await click('[data-sheet="gap:g"]');
        await see('#panel', /A blank is unfilled/);
      } else {
        await click('[data-nav="analytics"]');
        await see('.period-dates', /23 Feb/);
        await click('[data-range="month"]');
        await see('.period-dates', /31 Jan/);
        await click('[data-sel="stage|build|"]');
        await see('#panel', /Building/);
        if (place === 'job inside Analytics') {
          await click('#panel button.card');
          await see('#panel-title', /A job/);
        }
      }
      await run(`window.switchTo('/b')`);
      await see('.project strong', /^b$/);
      await see('#view-title', /Needs you/);
      assert.equal(await has('#panel:not([hidden])'), false);
      await run(`window.switchTo('/a')`);
      await see('.project strong', /^a$/);
      if (place === 'Evals sheet') await see('#main', /A blank is unfilled/);
      else await see('.period-dates', /23 Feb/);
      assert.equal(await has('#panel:not([hidden])'), false, 'the old panel did not come back');
    });
  }

  // ---------- Removing what isn't needed ----------

  const part = (id, title, extra = {}) => ({ id, title, reason: `This project has no ${title} setup.`, files: [`.claude/rules/${id}.md`, `.cursor/rules/${id}.mdc`], kept: [], untracked: [], unsure: false, digest: 'd'.repeat(64), ...extra });
  const key = async (name, code) => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, ...(type === 'keyDown' && name === 'Enter' ? { text: '\r' } : {}) });
  };
  const focused = () => run('document.activeElement.dataset.focus ?? document.activeElement.id ?? document.activeElement.tagName');

  const ready = () => until(() => has('#cleanup [data-focus="run"]:not([aria-disabled])'), 'the confirmation');
  const openChecks = async (where) => {
    if (where) await visit(where); else await open();
    await go('evals');
    await until(() => has('[data-remove="prisma"]'), 'the card');
  };

  it('keeps Remove off until the server hands out its confirmation, and shows why it refuses', async () => {
    world.evals = true;
    const before = checks.setup.notRelevant;
    checks.setup.notRelevant = world.unneeded = [part('prisma', 'Prisma')];
    try {
      await openChecks();
      world.hold.add('confirm');
      await click('[data-remove="prisma"]');
      await until(() => world.held.length === 1, 'the question to the server');
      assert.ok(await has('#cleanup [data-focus="run"][aria-disabled="true"]'));
      await click('#cleanup [data-focus="run"]');
      releaseAll('confirm');
      await ready();
      assert.equal(await focused(), 'cancel');
      assert.deepEqual(world.previews, [{ project: 'p'.repeat(64), topics: [{ id: 'prisma', digest: 'd'.repeat(64) }] }]);
      assert.equal(world.posts.length, 0);
      for (const [step, code, message] of [['remove', 'other_project', 'This list is from another project. Nothing was removed.'],
        ['remove', 'expired', 'This confirmation can’t be used. Nothing was removed.'],
        ['preview', 'other_project', 'This list is from another project. Nothing was removed.']]) {
        if (!(await has('#cleanup[open]'))) {
          if (step === 'preview') world.refuse = { preview: { code, message } };
          await click('[data-remove="prisma"]');
        }
        if (step === 'remove') {
          world.refuse = { remove: { code, message } };
          await ready();
          world.asked = [];
          await click('#cleanup [data-focus="run"]');
        }
        await see('[data-removal]', new RegExp(message));
        assert.ok(!(await has('#cleanup[open]')), 'the dialog closes');
        assert.ok(world.asked.includes('check'), 'the list is read again');
        world.asked = [];
        world.refuse = {};
      }
    } finally { checks.setup.notRelevant = before; }
  });

  it('sends nothing for the earlier project when the panel switches while the dialog is open', async () => {
    world.evals = true;
    const before = checks.setup.notRelevant;
    checks.setup.notRelevant = world.unneeded = [part('prisma', 'Prisma')];
    try {
      await openChecks('/panel.html');
      await click('[data-remove="prisma"]');
      await ready();
      await run(`window.switchTo('/b')`);
      await until(async () => !(await has('#cleanup[open]')), 'the dialog to close');
      assert.equal(world.posts.length, 0);
    } finally { checks.setup.notRelevant = before; }
  });

  for (const width of [480, 1440]) {
    it(`removes unneeded parts by mouse and keyboard at ${width}px`, async () => {
      world.evals = true;
      const before = checks.setup.notRelevant;
      world.unneeded = [part('prisma', 'Prisma', { kept: ['.claude/rules/mine.md'], untracked: ['.claude/rules/prisma.md'] }), part('playwright', 'Playwright'), part('ui', 'Interface rules')];
      world.removal = { changed: false, failed: [], held: [], unknown: false };
      checks.setup.notRelevant = world.unneeded;
      await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      try {
        await open();
        await run(`location.hash = '#/evals'`);
        await until(() => has('[data-remove="prisma"]'), 'the cards');
        assert.equal(await run(`document.querySelectorAll('[data-remove]').length`), 4, 'one per card and Remove all');
        assert.ok(!(await has('[data-remove] svg')), 'no icons on labelled buttons');
        assert.ok(await run(`(() => { const h = document.querySelector('.part-head h3').getBoundingClientRect(); const b = document.querySelector('[data-remove="all"]').getBoundingClientRect();
          const g = document.querySelector('[data-section="notneeded"]').getBoundingClientRect(); return Math.abs(g.right - b.right) < 2 && b.left > h.right; })()`), 'Remove all is at the right of the heading');
        assert.ok(await run('document.documentElement.scrollWidth <= window.innerWidth'), 'nothing is wider than the window');
        // The card still opens its details.
        await click('[data-sheet="notneeded:prisma"]');
        await see('#panel', /This project has no Prisma setup/);
        await click('#panel [data-action="close"]');

        // By mouse: ask, cancel, ask again, remove.
        await click('[data-remove="prisma"]');
        await see('#cleanup', /Remove Prisma files\?[\s\S]*\.claude\/rules\/prisma\.md[\s\S]*Edited files stay:\s+\.claude\/rules\/mine\.md[\s\S]*Git can’t restore 1 of these files\.[\s\S]*Nothing is staged or committed\./);
        assert.deepEqual(await run(`[...document.querySelectorAll('#cleanup li')].filter((li) => li.querySelector('.chip')).map((li) => li.innerText.split(/\\s+/).join(' '))`), ['.claude/rules/prisma.md Not in Git']);
        assert.equal(await focused(), 'cancel');
        await click('#cleanup [data-focus="cancel"]');
        assert.equal(await focused(), 'remove-prisma');
        assert.equal(world.posts.length, 0);
        await click('[data-remove="prisma"]');
        await ready();
        await click('#cleanup [data-focus="run"]');
        await until(async () => !(await has('[data-remove="prisma"]')), 'the card to go');
        assert.deepEqual(world.posts, [{ project: 'p'.repeat(64), digest: 'c'.repeat(64), topics: [{ id: 'prisma', digest: 'd'.repeat(64) }] }]);
        assert.ok(!(await has('#cleanup[open]')) && !(await has('[data-removal]')));

        // By keyboard: Escape closes; a change since it was shown removes nothing.
        await run(`document.querySelector('[data-remove="ui"]').focus()`);
        await key('Enter', 13);
        await until(() => has('#cleanup[open]'), 'the question');
        await key('Escape', 27);
        await until(async () => !(await has('#cleanup[open]')), 'it to close');
        assert.equal(await focused(), 'remove-ui');
        world.removal = { changed: true, failed: [], held: [], unknown: false };
        await key('Enter', 13);
        await ready();
        await key('Tab', 9);
        assert.equal(await focused(), 'run');
        await key('Enter', 13);
        await see('#main', /These files changed\. Nothing was removed\./);
        assert.ok(await has('[data-remove="ui"]'));

        // A partial failure names the files; Remove all takes what is left.
        world.removal = { changed: false, failed: ['.cursor/rules/ui.mdc'], held: ['.nitm/removing-x/.cursor/rules/ui.mdc'], unknown: false };
        await click('[data-remove="all"]');
        await see('#cleanup', /Remove all unneeded files\?/);
        await ready();
        await click('#cleanup [data-focus="run"]');
        await see('[data-removal]', /Some files couldn’t be removed\.[\s\S]*\.cursor\/rules\/ui\.mdc[\s\S]*Set aside as \.nitm\/removing-x/);
        assert.equal(world.posts.at(-1).topics.length, 2);
        await until(async () => !(await has('[data-section="notneeded"]')), 'the section to go');
      } finally {
        checks.setup.notRelevant = before;
        await send('Emulation.clearDeviceMetricsOverride');
      }
    });
  }

  // Contrast of each piece of text in the dialog against what is painted behind it.
  const contrasts = () => run(`(() => {
    const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const rgba = (color) => { paint.clearRect(0, 0, 1, 1); paint.fillStyle = color; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data]; };
    const light = ([r, g, b]) => [r, g, b].map((v) => v / 255).map((v) => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
    const behind = (el) => { for (let at = el; at; at = at.parentElement) { const c = rgba(getComputedStyle(at).backgroundColor); if (c[3] === 255) return c; } return rgba(getComputedStyle(document.body).backgroundColor); };
    return [...document.querySelectorAll('#cleanup :is(h2, p, code, strong, .chip, button span)')].map((el) => { const [a, b] = [light(rgba(getComputedStyle(el).color)), light(behind(el))].sort((x, y) => y - x); return [el.textContent.trim().slice(0, 30), (a + .05) / (b + .05)]; });
  })()`);

  for (const width of [480, 1440]) {
    it(`scrolls long lists under buttons that stay, readable in both themes, at ${width}px`, async () => {
      world.evals = true;
      const before = checks.setup.notRelevant;
      const many = (name) => Array.from({ length: 40 }, (_, i) => `.claude/rules-snippets/${name}-with-a-rather-long-file-name-${i}.md`);
      checks.setup.notRelevant = [part('prisma', 'Prisma', { files: many('gone'), untracked: many('gone'), kept: many('edited') })];
      await send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false });
      try {
        await open();
        await run(`location.hash = '#/evals'`);
        await until(() => has('[data-remove="prisma"]'), 'the card');
        await click('[data-remove="prisma"]');
        await see('#cleanup', /edited-with-a-rather-long-file-name-39\.md/);
        assert.ok(await run(`(() => { const body = document.querySelector('#cleanup .dialog-body'); const buttons = [...document.querySelectorAll('#cleanup .dialog-actions .btn')];
          const seen = () => buttons.every((b) => { const r = b.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).closest('.btn') === b; });
          const first = seen(); body.scrollTop = body.scrollHeight; return first && seen() && body.scrollTop > 0 && body.scrollWidth <= body.clientWidth; })()`), 'the list scrolls and the buttons stay');
        for (const theme of ['light', 'dark']) {
          await run(`document.documentElement.dataset.theme = '${theme}'`);
          await wait(300);
          const low = (await contrasts()).filter(([, ratio]) => ratio < 4.5);
          assert.deepEqual(low, [], theme);
        }
      } finally {
        checks.setup.notRelevant = before;
        await run(`delete document.documentElement.dataset.theme`);
        await send('Emulation.clearDeviceMetricsOverride');
      }
    });
  }

  // ---------- Fixing a failed check ----------

  const HOSTILE = `Fill the blank in <img src=x onerror="window.pwned = 1">. Show me the change before making it.\n`
    + Array.from({ length: 60 }, (_, i) => `File ${i}: .claude/rules-snippets/a-rather-long-file-name-that-has-to-wrap-${i}.md`).join('\n');
  const withGap = async (prompt, fn) => {
    const before = checks.setup.gaps[0].prompt;
    checks.setup.gaps[0].prompt = prompt;
    world.evals = true;
    try { await fn(); } finally {
      checks.setup.gaps[0].prompt = before;
      await run(`delete document.documentElement.dataset.theme`);
      await send('Emulation.clearDeviceMetricsOverride');
    }
  };
  const openFixes = async (where) => {
    await visit(where);
    await go('evals');
    await until(() => has('[data-fix="g"]'), 'the card');
  };
  const status = () => run(`document.querySelector('#cleanup .dialog-error')?.textContent || document.querySelector('#cleanup .dialog-destination')?.textContent || ''`);
  const off = () => run(`document.querySelector('#cleanup [data-focus="run"]').getAttribute('aria-disabled')`);
  const waitingForDocs = /Waiting to send to [“"‘']?Tidy the docs[”"’']?/;
  const namedButton = (scope, name, press = false) => run(`(() => {
    const button = [...document.querySelectorAll(${JSON.stringify(scope)})].find((b) => b.getClientRects().length &&
      ${name}.test((b.getAttribute('aria-label') || b.innerText).trim()) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
    if (${press}) button?.click();
    return Boolean(button);
  })()`);
  const queueButton = (press) => namedButton('#cleanup[open] button', /^Send when free$/, press);
  const queueCancel = (press) => namedButton('button:not(dialog button)', /^Cancel$/, press);
  // Every text in the dialog against what is painted behind it, and whether the buttons can be pressed.
  const looks = async (width) => {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false });
    assert.ok(await run(`(() => { const body = document.querySelector('#cleanup .dialog-body'); const buttons = [...document.querySelectorAll('#cleanup .dialog-actions .btn:not([hidden])')];
      const seen = () => buttons.every((b) => { const r = b.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).closest('.btn') === b; });
      const first = seen(); body.scrollTop = body.scrollHeight; return first && seen() && body.scrollTop > 0 && body.scrollWidth <= body.clientWidth && document.documentElement.scrollWidth <= innerWidth; })()`), `wrapped, scrolling, buttons stay at ${width}px`);
    for (const theme of ['light', 'dark']) {
      await run(`document.documentElement.dataset.theme = '${theme}'`);
      await wait(300);
      assert.deepEqual((await contrasts()).filter(([, ratio]) => ratio < 4.5), [], `${theme} ${width}`);
    }
  };

  it('shows a fix in a browser, with Close and Copy and nothing to send', async () => {
    await withGap(HOSTILE, async () => {
      await openFixes('/#abcdefghijklmnopqrstuvwxyz');
      assert.equal(await text('[data-fix="g"]'), 'Show fix');
      assert.ok(!(await run(`document.body.innerText.includes('Copy fix prompt')`)));
      await run(`document.querySelector('[data-focus="fix-g"]').focus()`);
      await key('Enter', 13);
      await until(() => has('#cleanup[open]'), 'the fix');
      assert.equal(await text('#cleanup h2'), 'A blank is unfilled');
      await see('#cleanup .dialog-body p', /^It cannot start\. Your agent is asked to show you any change before making it\.$/);
      assert.equal(await run(`document.querySelector('#cleanup pre').textContent`), HOSTILE);
      assert.ok(await run('!document.querySelector("#cleanup img") && !window.pwned'), 'the prompt is text, never markup');
      assert.deepEqual(await run(`[...document.querySelectorAll('#cleanup .dialog-actions .btn')].map((b) => b.innerText)`), ['Close', 'Copy']);
      assert.equal(await focused(), 'cancel');
      await run(`navigator.clipboard.writeText = async (value) => { window.copied = value; }`);
      await click('#cleanup [data-focus="copy"]');
      await until(async () => (await status()) === 'Copied', 'Copied');
      assert.equal(await run('window.copied'), HOSTILE);
      for (const width of [480, 1440]) await looks(width);
      await key('Escape', 27);
      await until(async () => !(await has('#cleanup[open]')), 'it to close');
      assert.equal(await focused(), 'fix-g');
      // From the details panel: Escape closes the fix only, and focus returns there.
      await click('[data-sheet="gap:g"]');
      await until(() => has('#panel [data-fix="g"]'), 'the panel');
      await run(`document.querySelector('#panel [data-fix="g"]').focus()`);
      await key('Enter', 13);
      await until(() => has('#cleanup[open]'), 'the fix');
      await key('Escape', 27);
      await until(async () => !(await has('#cleanup[open]')), 'it to close');
      assert.ok(await has('#panel:not([hidden])'));
      assert.equal(await focused(), 'sheetfix-g');
    });
  });

  it('sends a fix from the panel to the named chat, once, and only when asked', async () => {
    await withGap(HOSTILE, async () => {
      await openFixes('/panel.html');
      assert.equal(await text('[data-fix="g"]'), 'Apply fix');
      await run(`document.querySelector('[data-focus="fix-g"]').focus()`);
      await key('Enter', 13);
      await until(() => has('#cleanup[open]'), 'the fix');
      assert.deepEqual(await run(`[...document.querySelectorAll('#cleanup .dialog-actions .btn:not([hidden])')].map((b) => b.innerText)`), ['Cancel', 'Send to chat']);
      await until(async () => (await status()) === 'Open chat: “Tidy the docs”.', 'the chat name');
      assert.equal(await focused(), 'cancel');
      assert.ok(!(await has('#cleanup img')));
      for (const width of [480, 1440]) await looks(width);
      assert.equal(await run('window.chat.sends.length'), 0, 'nothing is sent by opening it');
      await click('#cleanup [data-focus="cancel"]');
      assert.equal(await focused(), 'fix-g');

      await click('[data-focus="fix-g"]');
      await until(async () => (await off()) === null, 'the chat');
      await run('window.chat.wait = 200');
      await run(`(() => { const b = document.querySelector('#cleanup [data-focus="run"]'); b.click(); b.click(); })()`);
      await until(async () => !(await has('#cleanup[open]')), 'it to close');
      assert.deepEqual(await run('window.chat.sends'), [{ text: HOSTILE, send: true }]);
      await see('[data-sheet="gap:g"]', /Sent to chat/);
      assert.equal(await focused(), 'fix-g');
      assert.equal(await run(`document.getElementById('said').textContent`), 'Sent to chat');
      // The next check says nothing about what was sent before it.
      await click('[data-recheck]');
      await until(async () => !/Sent to chat/.test(await text('[data-sheet="gap:g"]')), 'the chip to go');
    });
  });

  it('offers Send when free only for a busy named chat and keeps Cancel across panel pages', async () => {
    await withGap('Fill the blank.', async () => {
      world.analytics = true;
      await openFixes('/panel.html');
      await run(`window.chat.talk({ id: 's1', title: 's1', busy: true })`);
      await click('[data-fix="g"]');
      assert.equal(await queueButton(), false, 'a busy chat without a name is not a destination');
      await run(`window.chat.talk({ id: 's1', title: 'Tidy the docs', busy: true })`);
      await until(() => queueButton(), 'an enabled Send when free button');
      assert.equal(await text('#cleanup .dialog-destination'), 'Open chat: “Tidy the docs” (busy).');
      await see('#cleanup', /keep [^.!?\n]*panel open/i);
      await device(320, 440, false, async () => {
        await frames();
        assert.ok(await run(`Array.from(document.querySelectorAll('#cleanup .dialog-actions .btn:not([hidden])')).every(button => {
          const range = document.createRange();
          range.selectNodeContents(button.querySelector('span'));
          const rect = button.getBoundingClientRect();
          return range.getClientRects().length === 1 && rect.left >= 0 && rect.right <= innerWidth && !button.querySelector('svg');
        })`), 'all button labels stay whole in a short 320px panel');
      });
      assert.equal(await run('window.chat.sends.length'), 0);
      assert.ok(await queueButton(true));
      await until(async () => !(await has('#cleanup[open]')), 'the queue dialog to close');
      for (const view of ['evals', 'jobs', 'needs', 'analytics']) {
        await go(view);
        await until(() => has(`[data-nav="${view}"][aria-current="page"]`), view);
        await see('body', waitingForDocs);
        assert.ok(await queueCancel(), `Cancel is available on ${view}`);
      }
      assert.ok(await queueCancel(true));
      await until(async () => !waitingForDocs.test(await text('body')), 'the cancelled line to go');
      await run(`window.chat.talk({ ...window.chat.open, busy: false })`);
      assert.equal(await run('window.chat.sends.length'), 0);
    });
  });

  it('asks before replacing the queued message for a different busy chat', async () => {
    await withGap('Fill the blank.', async () => {
      await openFixes('/panel.html');
      await run(`window.chat.talk({ ...window.chat.open, busy: true })`);
      await click('[data-fix="g"]');
      await until(() => queueButton(), 'Send when free for the first chat');
      assert.ok(await queueButton(true));
      await until(async () => !(await has('#cleanup[open]')), 'the first queue dialog to close');
      await see('body', waitingForDocs);

      await run(`window.chat.talk({ id: 's9', title: 'Second chat', busy: true })`);
      await click('[data-fix="g"]');
      await until(() => queueButton(), 'Send when free for the second chat');
      assert.ok(await queueButton(true));
      await until(() => namedButton('dialog[open] button', /replace/i), 'an explicit replace action');
      assert.match(await text('body'), waitingForDocs, 'no replacement without confirmation');
      assert.equal(await run('window.chat.sends.length'), 0);
      assert.ok(await namedButton('dialog[open] button', /replace/i, true));
      await see('body', /Waiting to send to [“"‘']?Second chat[”"’']?/);
      assert.doesNotMatch(await text('body'), waitingForDocs);
      assert.equal(await run('window.chat.sends.length'), 0);
    });
  });

  for (const [action, leave] of [
    ['Cancel', () => click('#cleanup [data-focus="cancel"]')],
    ['Escape', () => key('Escape', 27)],
    ['changing page', () => go('jobs')],
  ]) {
    it(`abandons a slow Send when free lookup on ${action}`, async () => {
      await withGap('Fill the blank.', async () => {
        await openFixes('/panel.html');
        await run(`window.chat.talk({ ...window.chat.open, busy: true })`);
        await click('[data-fix="g"]');
        await until(() => queueButton(), 'an enabled Send when free button');
        await run(`(() => {
          const held = new Promise((resolve) => { window.chat.releaseLookup = resolve; });
          window.chat.holdLookup = () => { window.chat.lookupStarted = true; return held; };
        })()`);
        assert.ok(await queueButton(true));
        await until(() => run('window.chat.lookupStarted'), 'the queue request to reach the host lookup');
        await leave();
        if (action === 'changing page') await until(() => has('[data-nav="jobs"][aria-current="page"]'), 'the Jobs page');
        else await until(async () => !(await has('#cleanup[open]')), 'the confirmation to close');
        await run('delete window.chat.holdLookup; window.chat.releaseLookup()');
        await frames();
        assert.doesNotMatch(await text('body'), waitingForDocs, 'leaving invalidates the outstanding queue request');
        await run(`window.chat.talk({ ...window.chat.open, busy: false })`);
        await wait(2200);
        assert.deepEqual(await run('window.chat.sends'), [], 'the abandoned draft cannot send when the chat frees up');
      });
    });
  }

  for (const busy of [false, true]) {
    it(`does not ${busy ? 'queue' : 'send'} through an expired Replace confirmation`, async () => {
      await withGap('The first check.', async () => {
        const second = { ...checks.setup.gaps[0], id: 'g2', title: 'Another check', prompt: 'The second check.' };
        checks.setup.gaps.push(second);
        try {
          await openFixes('/panel.html');
          await run(`window.chat.talk({ ...window.chat.open, busy: true })`);
          await click('[data-fix="g"]');
          await until(() => queueButton(), 'Send when free for the first fix');
          assert.ok(await queueButton(true));
          await until(async () => !(await has('#cleanup[open]')), 'the original fix to queue');
          await click('[data-fix="g2"]');
          await until(() => queueButton(), 'Send when free for the second fix');
          assert.ok(await queueButton(true));
          await until(() => namedButton('dialog[open] button', /replace/i), 'a Replace confirmation');

          // The original becomes free and sends to the same chat while the dialog is still open.
          await run(`window.chat.talk({ ...window.chat.open, busy: false })`);
          await until(async () => (await run('window.chat.sends.length')) === 1 &&
            !await queueCancel() && !/(?:Waiting to send|Sending to chat)/.test(await text('main')), 'the original send to finish');
          await run(`window.chat.talk({ ...window.chat.open, busy: ${busy} })`);
          await namedButton('dialog[open] button', /replace/i, true);
          await frames();
          assert.deepEqual(await run('window.chat.sends'), [{ text: 'The first check.', send: true }]);
          assert.doesNotMatch(await text('main'), waitingForDocs, 'the second fix was not queued by an expired confirmation');
        } finally {
          checks.setup.gaps.pop();
        }
      });
    });
  }

  for (const [mode, label] of [['ordinary Send', /^Send to chat$/], ['Replace after becoming free', /replace/i]]) {
    for (const [action, close] of [
      ['Cancel', () => click('#cleanup [data-focus="cancel"]')],
      ['Escape', () => key('Escape', 27)],
    ]) {
      it(`abandons a slow ${mode} lookup on ${action}`, async () => {
        await withGap('Fill the blank.', async () => {
          await openFixes('/panel.html');
          if (mode.startsWith('Replace')) {
            await run(`window.chat.talk({ ...window.chat.open, busy: true })`);
            await click('[data-fix="g"]');
            await until(() => queueButton(), 'Send when free for the original');
            assert.ok(await queueButton(true));
            await until(async () => !(await has('#cleanup[open]')), 'the original fix to queue');
            await see('body', waitingForDocs);

            await run(`window.chat.talk({ id: 's9', title: 'Second chat', busy: true })`);
            await click('[data-fix="g"]');
            await until(() => queueButton(), 'Send when free for the replacement');
            assert.ok(await queueButton(true));
            await until(() => namedButton('dialog[open] button', label), 'the Replace confirmation');
            await run(`window.chat.talk({ ...window.chat.open, busy: false })`);
            await see('#cleanup .dialog-destination', /^Open chat: “Second chat”\.$/);
          } else {
            await click('[data-fix="g"]');
            await see('#cleanup .dialog-destination', /^Open chat: “Tidy the docs”\.$/);
          }
          await until(() => namedButton('dialog[open] button', label), mode);
          await run(`(() => {
            const held = new Promise((resolve) => { window.chat.releaseLookup = resolve; });
            window.chat.holdLookup = () => { window.chat.lookupStarted = true; return held; };
            document.querySelector('#cleanup [data-focus="run"]').click();
          })()`);
          await until(() => run('window.chat.lookupStarted'), 'the send request to reach the host lookup');
          await close();
          await until(async () => !(await has('#cleanup[open]')), 'the confirmation to close');
          assert.deepEqual(await run('window.chat.sends'), [], 'the host lookup is still held');
          await run('delete window.chat.holdLookup; window.chat.releaseLookup()');
          await frames();
          assert.deepEqual(await run('window.chat.sends'), [], 'a closed confirmation cannot authorize a send');
        });
      });
    }
  }

  for (const [event, message] of [['switch', /project changed.*cancelled/i], ['timeout', /may have been sent/i]]) {
    it(`shows a visible queue notice after ${event}`, async () => {
      await withGap('Fill the blank.', async () => {
        await openFixes('/panel.html');
        await run(`window.chat.talk({ ...window.chat.open, busy: true })`);
        await click('[data-fix="g"]');
        await until(() => queueButton(), 'Send when free');
        assert.ok(await queueButton(true));
        await until(async () => !(await has('#cleanup[open]')), 'the queue dialog to close');
        if (event === 'switch') await run(`window.switchTo('/b')`);
        else await run(`window.chat.error = 'HOST_TIMEOUT'; window.chat.talk({ ...window.chat.open, busy: false })`);
        await see('main [data-chat-queue]', message);
        assert.equal(await has('main [data-chat-queue] [data-action="queue-cancel"]'), false);
        await run(`document.querySelector('#said').textContent = 'A later announcement'; window.chat.talk(window.chat.open)`);
        assert.equal(await text('#said'), 'A later announcement');
        await click('main [data-chat-queue] [data-action="queue-dismiss"]');
        assert.equal(await has('main [data-chat-queue]'), false);
        assert.equal(await run('window.chat.sends.length'), event === 'timeout' ? 1 : 0);
      });
    });
  }

  it('says why a fix can’t be sent, keeps Copy, and never reports it sent', async () => {
    await withGap('Fill the blank. Show me the change before making it.', async () => {
      await openFixes('/panel.html');
      await click('[data-focus="fix-g"]');
      const sends = () => run('window.chat.sends.length');
      const press = () => click('#cleanup [data-focus="run"]');
      const says = (pattern) => until(async () => pattern.test(await status()), String(pattern));
      await says(/Open chat/);

      // Known before the click: the button is off and pressing it does nothing.
      await run('window.chat.talk(null)');
      await says(/No chat for this project is open yet\./);
      assert.equal(await off(), 'true');
      await press();
      assert.equal(await sends(), 0);
      // A chat with no title of its own cannot be chosen by its ID.
      await run(`window.chat.talk({ id: 's9', title: 's9', busy: false })`);
      await says(/no name/i);
      assert.equal(await off(), 'true');
      assert.ok(await has('#cleanup [data-focus="copy"]:not([hidden])'));
      await run(`window.chat.talk({ id: 's9', title: 'Other chat', busy: false })`);
      await says(/^Open chat: “Other chat”\.$/);
      assert.equal(await off(), null);

      // The list stops being ready between opening and the click: said once, Copy stays.
      await run(`window.chat.list = 'error'`);
      await press();
      await says(/^The chat can’t be confirmed right now, so copy the prompt instead\.$/);
      assert.equal(await off(), 'true');
      assert.ok(await has('#cleanup[open] [data-focus="copy"]'));
      // While it loads, nothing is said; the button comes back once it is ready.
      await click('#cleanup [data-focus="cancel"]');
      await run(`window.chat.list = 'loading'`);
      await click('[data-focus="fix-g"]');
      await until(async () => (await status()) === 'Checking which chat is open.' && (await off()) === 'true', 'the quiet wait');
      assert.ok(await has('#cleanup [data-focus="copy"]:not([hidden])'));
      await run(`window.chat.list = 'ready'`);
      await says(/Open chat: “Other chat”/);
      assert.equal(await off(), null);
      assert.equal(await has('#cleanup [data-focus="copy"]:not([hidden])'), false);
      assert.equal(await sends(), 0);

      // Said by the host after the click. The dialog stays, with Copy.
      let count = 0;
      for (const [set, pattern] of [['result = "no-model"', /no model/], ['result = "skipped"', /didn’t send it/], ['result = "failed"', /couldn’t send it/],
        ['error = "SESSION_BUSY"', /busy/], ['error = "NOT_GRANTED"', /isn’t allowed to send to the chat \(Settings → Extensions\)/], ['error = "UNSUPPORTED"', /This OpenChamber can’t send it/], ['error = "HOST_TIMEOUT"', /may have been sent/]]) {
        await run(`Object.assign(window.chat, { result: 'sent', error: null }); window.chat.${set}`);
        await press();
        count += 1;
        await says(pattern);
        assert.equal(await sends(), count, set);
        assert.ok(await has('#cleanup[open] [data-focus="copy"]'), set);
      }
      assert.ok(!(await run(`document.body.innerText.includes('Sent to chat')`)));

      // The chat moves to another project: the fix stays, can be copied, and can't be sent.
      await run(`window.chat.error = null; window.switchTo('/b')`);
      await says(/The project changed\./);
      assert.equal(await off(), 'true');
      await press();
      assert.equal(await sends(), count);
      // Back again, the fix opened before stays dead.
      await run(`window.switchTo('/a'); window.chat.talk(window.chat.open)`);
      await says(/The project changed\./);
      assert.equal(await off(), 'true');
      await click('#cleanup [data-focus="cancel"]');
    });
  });

  it('offers Copy instead of cutting a prompt that is too long', async () => {
    await withGap('x'.repeat(16001), async () => {
      await openFixes('/panel.html');
      await click('[data-focus="fix-g"]');
      assert.match(await status(), /too long to send/);
      assert.equal(await off(), 'true');
      await click('#cleanup [data-focus="run"]');
      assert.equal(await run('window.chat.sends.length'), 0);
      await click('#cleanup [data-focus="cancel"]');
    });
  });

  // ---------- Dragging the board sideways ----------

  const mouse = (type, x, y, held = 1) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : held, clickCount: 1, pointerType: 'mouse' });
  const across = () => run(`document.querySelector('.board').scrollLeft`);
  // Points in the board: on the job's card, and on empty space below the cards.
  const spots = () => run(`(() => { const b = document.querySelector('.board').getBoundingClientRect(); const c = document.querySelector('.board button.card').getBoundingClientRect();
    const mid = (from, to) => (Math.max(0, from) + Math.min(innerWidth, to)) / 2;
    return { card: [mid(c.left, c.right), c.top + 20], empty: [mid(b.left, b.right), b.bottom - (document.querySelector('.board').offsetHeight - document.querySelector('.board').clientHeight) - 4] }; })()`);
  async function board() {
    world.job.stage = 'review';
    await open();
    await click('[data-nav="jobs"]');
    await until(() => has('[data-focus="layout-board"]'), 'Jobs');
    await click('[data-focus="layout-board"]');
    await until(() => has('.board button.card'), 'the board');
    await run(`document.querySelector('.board').scrollLeft = 0`);
  }
  async function drag([x, y], dx, release = true) {
    await mouse('mouseMoved', x, y, 0);
    await mouse('mousePressed', x, y);
    for (const step of [0.5, 1]) await mouse('mouseMoved', x + dx * step, y);
    if (release) await mouse('mouseReleased', x + dx, y);
  }
  const press = async (at, dx = 0) => { await drag(at, dx); await wait(50); };
  const opened = () => run(`!document.querySelector('#panel').hidden`);
  const cursor = (selector) => run(`getComputedStyle(document.querySelector('${selector}')).cursor`);
  const sized = async (width, body) => {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    try { await body(); } finally { await send('Emulation.clearDeviceMetricsOverride'); }
  };

  it('drags the board from empty space and from a card, without opening it', async () => {
    await board();
    const at = await spots();
    await mouse('mouseMoved', ...at.empty, 0);
    assert.equal(await cursor('.board'), 'grab');
    assert.equal(await cursor('.board button.card'), 'pointer');
    await drag(at.empty, -120, false);
    assert.equal(await across(), 120);
    assert.equal(await cursor('.board'), 'grabbing');
    await mouse('mouseReleased', at.empty[0] - 120, at.empty[1]);
    await wait(50);
    assert.equal(await across(), 120, 'stays where it was let go');
    assert.equal(await cursor('.board'), 'grab');
    await press((await spots()).card, 60);
    assert.equal(await across(), 60);
    assert.equal(await opened(), false, 'the click after a drag is not a click');
    assert.equal(await run(`String(getSelection())`), '');
    await press((await spots()).card);
    await until(opened, 'the next normal click');
  });

  it('takes a small movement as a click', async () => {
    await board();
    await press((await spots()).card, -3);
    assert.equal(await across(), 0);
    await until(opened, 'the job');
  });

  it('ends a drag released outside the board or window, or on losing focus', async () => {
    await board();
    for (const [x, y] of [[700, 5], [-200, -100]]) {
      const from = (await spots()).empty;
      await drag(from, -80, false);
      await mouse('mouseMoved', x, y);
      await mouse('mouseReleased', x, y);
      const left = await across();
      assert.ok(left > 0);
      await mouse('mouseMoved', from[0] - 300, from[1], 0);
      assert.equal(await across(), left);
      assert.ok(await run(`!document.documentElement.hasAttribute('data-board-drag')`));
      await run(`document.querySelector('.board').scrollLeft = 0`);
    }
    const from = (await spots()).card;
    await drag(from, -80, false);
    await run(`window.dispatchEvent(new Event('blur'))`);
    await mouse('mouseMoved', from[0] - 200, from[1]);
    assert.equal(await across(), 80);
    await mouse('mouseReleased', from[0] - 80, from[1]);
    await wait(50);
    assert.equal(await opened(), false);
  });

  it('carries on through a refresh, and keeps the place afterwards', async () => {
    await board();
    const [x, y] = (await spots()).card;
    await drag([x, y], -100, false);
    world.job.feature = 'A job, renamed';
    await see('.board', /renamed/);
    assert.equal(await across(), 100);
    await mouse('mouseMoved', x - 140, y);
    assert.equal(await across(), 140);
    await mouse('mouseReleased', x - 140, y);
    world.job.feature = 'Renamed again';
    await see('.board', /Renamed again/);
    assert.equal(await across(), 140);
    assert.equal(await opened(), false);
  });

  it('does nothing on a board that fits', () => sized(3000, async () => {
    await board();
    const at = await spots();
    await mouse('mouseMoved', ...at.empty, 0);
    assert.notEqual(await cursor('.board'), 'grab');
    await press(at.card, -40);
    await until(opened, 'an ordinary click');
  }));

  it('scrolls to a card the keyboard reaches, and keeps the board focused through a refresh', () => sized(480, async () => {
    await board();
    await run(`document.querySelector('.board').focus()`);
    world.job.feature = 'A job, renamed';
    await see('.board', /renamed/);
    assert.ok(await run(`document.activeElement.classList.contains('board')`), 'the board keeps focus');
    for (let i = 0; i < 12 && !await run(`document.activeElement.matches('button.card')`); i += 1) await tap('Tab', 'Tab', 9);
    assert.ok(await run(`(() => { const c = document.activeElement.getBoundingClientRect(); const mid = c.left + c.width / 2; return mid > 0 && mid < innerWidth; })()`), 'the card is in view');
    assert.ok(await across() > 0);
  }));

  // ---------- Needs you as a board ----------

  const columns = () => run(`[...document.querySelectorAll('.board .column')].map((el) => el.getAttribute('aria-label') + ':' + el.querySelectorAll('button.card').length)`);
  async function needsBoard(extra = {}) {
    Object.assign(world.job, { blocked: [{ decisionID: 'd-blocked', kind: 'question', repair: 'Restore notes.md and publish it again.' }], ...extra });
    await open();
    await click('[data-layout="board"]');
    await until(() => has('.board button.card'), 'the board');
  }

  it('shows Needs you as a board, keeps the choice apart from Jobs, and folds its columns', async () => {
    await needsBoard();
    assert.deepEqual(await columns(), ['For you:1', 'Can’t answer yet:1', 'Recently answered:1']);
    await click('[data-column="For you"]');
    await until(() => run(`document.querySelector('.board .column').classList.contains('collapsed')`), 'folded');
    await click('[data-nav="jobs"]');
    await until(() => has('[data-focus="layout-list"][aria-pressed="true"]'), 'Jobs still a list');
    await click('[data-nav="needs"]');
    await until(() => has('.board .column.collapsed'), 'the board again, still folded');
  });

  it('copies from a card’s footer without opening the job, and opens it from the card', async () => {
    await needsBoard();
    await click('.board .with-action [data-copy]');
    await wait(100);
    assert.equal(await opened(), false);
    await click('.board .with-action button.card');
    await until(opened, 'the job');
  });

  it('moves an answered card to Recently answered and keeps the count right', async () => {
    await needsBoard({ blocked: [] });
    world.job.pending = [];
    world.job.history = [spec, { ...answered('d1', ['one']), delivery: 'picked_up', requiresPickup: false }];
    await until(async () => (await columns()).join() === 'For you:0,Recently answered:1', 'the move');
    await see('.board', /Nothing is waiting for you/);
    assert.doesNotMatch(await text('[data-nav="needs"]'), /\d/);
    await until(() => run(`!document.querySelector('.motion-ghost')`), 'the card to land');
    assert.equal(await run(`getComputedStyle(document.querySelector('.board button.card').parentElement).opacity`), '1');
  });

  it('shows a card reached by Tab or the arrows whole', () => sized(480, async () => {
    await needsBoard({ history: [spec, { ...answered('d0', ['one']), delivery: 'picked_up', requiresPickup: false }] });
    const whole = () => run(`(() => { const c = document.activeElement.getBoundingClientRect(); const b = document.querySelector('.board').getBoundingClientRect(); return c.left >= b.left - 1 && c.right <= b.right + 1; })()`);
    await run(`document.querySelector('.board').focus()`);
    let seen = 0;
    for (let i = 0; i < 20 && seen < 3; i += 1) {
      await tap('Tab', 'Tab', 9);
      if (!await run(`Boolean(document.activeElement.closest('.board'))`)) break;
      if (await run(`document.activeElement.matches('button.card')`)) { seen += 1; assert.ok(await whole(), 'by Tab'); }
    }
    assert.equal(seen, 3);
    await tap('ArrowLeft', 'ArrowLeft', 37);
    assert.ok(await whole(), 'by arrow');
  }));

  it('shows Copy and no answer for a job whose agent never asked, on the job too', async () => {
    Object.assign(world.job, { stage: 'awaiting-spec', pending: [], history: [], blocked: [{ decisionID: '', kind: 'spec_confirmation', subjectID: '', publishedAt: AT, reason: 'not_published', repair: 'Publish spec_confirmation for job.', notice: { digest: '', status: 'not_sent', deliverable: false } }] });
    await open();
    await click('main button.card');
    await see('#panel', /Your agent hasn’t sent you anything to answer yet/);
    assert.doesNotMatch(await text('#panel'), /Spec ready for you|Send response/);
    assert.ok(await has('#panel [data-copy="copy-tell-job-unpublished"]'));
    assert.ok(!await has('#panel form') && !await has('#panel [data-action="send"]'));
  });

  it('says a send was refused once, beside a notice that stays', async () => {
    const notice = { digest: 'sha256:one', status: 'not_sent', deliverable: true };
    const changed = { decisionID: 'd1', kind: 'question', subjectID: 's', publishedAt: AT, reason: 'changed_subject', repair: 'Restore plan.md.', notice };
    Object.assign(world.job, { pending: [], blocked: [changed] });
    world.reply = 'superseded';
    await open();
    const once = async (where) => assert.equal((await text(where)).match(/nothing was sent/gi)?.length, 1, where);
    await click('main [data-repair]');
    await see('#main', /nothing was sent/i);
    await once('#main');
    await click('[data-layout="board"]');
    await until(() => has('.board'), 'the board');
    await once('#main');
  });

  // ---------- Short messages under "Can't answer yet" ----------

  const LONG = `Restore or update docs/features/${'a-very-long-folder-name/'.repeat(8)}report.md and republish acceptance for job.`;
  const stoppedBy = (repair, deliverable) => ({ decisionID: 'd-long', kind: 'question', subjectID: 's', publishedAt: AT, reason: 'changed_subject', repair, notice: { digest: 'sha256:l', status: 'not_sent', deliverable } });
  const MESSAGE = '#app li.with-action .terminal';
  const lines = () => run(`(() => { const el = document.querySelector('${MESSAGE}'); const s = getComputedStyle(el); return Math.round((el.clientHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom)) / parseFloat(s.lineHeight)); })()`);
  const at = (selector) => run(`(() => { const el = document.querySelector('${selector}'); el.scrollIntoView({ block: 'center', inline: 'nearest' }); const r = el.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  async function needsStopped(block, layout) {
    Object.assign(world.job, { pending: [], history: [], blocked: [block] });
    await open();
    await click(`[data-layout="${layout}"]`);
    await until(() => has(MESSAGE), 'the message');
  }

  for (const [layout, width] of [['board', 1440], ['board', 480], ['list', 480]]) {
    it(`cuts a long message to two lines on the ${layout} at ${width}px, and opens all of it from anywhere on the card`, () => sized(width, async () => {
      await needsStopped(stoppedBy(LONG, false), layout);
      assert.equal(await lines(), 2);
      assert.match(await text('#app li.with-action'), /Your agent isn’t connected, so copy this to it\./);
      assert.match(await run(`document.querySelector('#app li.with-action button.card').textContent`), /Opens the full message/);
      assert.equal(await run(`document.querySelectorAll('button button').length`), 0);
      // The button copies all of it and opens nothing.
      await run(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.copied = t; } } })`);
      const copy = await at('#app li.with-action [data-copy]');
      await press(copy);
      await until(() => run(`window.copied`), 'the copy');
      assert.equal(await run(`window.copied`), LONG);
      assert.equal(await opened(), false);
      await press(await at(MESSAGE));
      await until(opened, 'the job, from a press on the message');
      assert.ok((await text('#panel .terminal')).replaceAll('\n', '').includes(LONG));
      assert.ok(await run(`(() => { const el = document.querySelector('#panel .terminal'); return el.scrollHeight <= el.clientHeight + 1; })()`), 'all of it shows');
      assert.ok(await has('#panel [data-copy]'));
    }));
  }

  it('opens from the keyboard, and Send response on the card sends without opening', () => sized(1440, async () => {
    await needsStopped(stoppedBy(LONG, true), 'board');
    await press(await at('#app li.with-action [data-repair]'));
    await until(() => world.posts.length === 1, 'the send');
    assert.equal(await opened(), false);
    await run(`document.querySelector('#app li.with-action button.card').focus()`);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await until(opened, 'the job');
    await until(() => has('#panel .notice .terminal'), 'the notice in the opened job');
  }));

  it('leaves a short message and the wide list as they are', () => sized(1440, async () => {
    await needsStopped(stoppedBy('Restore it.', true), 'board');
    assert.equal(await lines(), 1);
    await needsStopped(stoppedBy(LONG.repeat(3), true), 'list');
    assert.ok(await lines() > 2);
  }));

  // ---------- Small and short screens, and touch ----------

  async function device(width, height, touch, body) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: touch });
    await send('Emulation.setTouchEmulationEnabled', { enabled: touch });
    try { await body(); } finally {
      await send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await send('Emulation.clearDeviceMetricsOverride');
    }
  }
  const frames = () => run('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');

  for (const [width, mode] of [[1440, 'light'], [390, 'dark']]) {
    it(`keeps job details in place when the pointer enters the ${width}px OpenChamber guest`, {
      skip: !PANEL_TOOLS && 'set FACTORY_PANEL_TOOLS to the pinned OpenChamber SDK',
    }, async () => {
      Object.assign(world.job, { pending: [], history: [], artifacts: Array.from({ length: 48 }, (_, i) =>
        ({ id: `note-${i}`, name: `Note ${i}.md`, kind: 'document', available: true })) });
      world.preferences = { theme: mode, view: 'list', showClosed: false, collapsed: [] };
      const sdk = path.join(PANEL_TOOLS, 'node_modules', '@openchamber', 'sdk');
      assert.equal(JSON.parse(fs.readFileSync(path.join(sdk, 'package.json'), 'utf8')).version,
        require('../extensions/factory/panel/build.json').tools['@openchamber/sdk']);
      const load = (file) => import(pathToFileURL(path.join(sdk, 'dist', file)).href);
      const { GUEST_SCROLLBAR_CSS, GUEST_SCROLLBAR_SCRIPT } = await load('scrollbar-style.js');
      const { GUEST_UI_LOOK_CSS } = await load('ui/style.js');
      // Same order as OpenChamber's injectGuestDocumentStyles (server/lib/guests/html-styles.js).
      guestStyles = `<style data-openchamber-guest-styles>${GUEST_SCROLLBAR_CSS}${GUEST_UI_LOOK_CSS}</style>
<script data-openchamber-guest-scrollbar>${GUEST_SCROLLBAR_SCRIPT}</script>`;

      await device(1480, 800, false, async () => {
        const away = () => mouse('mouseMoved', width + 22, 100, 0);
        const ask = (property, selector, tap) => run(`askPanel(${JSON.stringify({ property, selector, click: tap })})`);
        const select = async (selector) => assert.ok(await ask(null, selector, true), selector);
        const when = (check, label) => until(async () => { const layout = await ask('scroll-layout'); return check(layout) && layout; }, label);
        await send('Page.navigate', { url: `${origin}/panel-wrapper.html?width=${width}&hostStyles` });
        await until(() => run('window.probe?.requests > 1'), 'panel boot');
        const [frameX, frameY] = await run(`(() => { const f = document.querySelector('iframe'), r = f.getBoundingClientRect(); return [r.left + f.clientLeft, r.top + f.clientTop]; })()`);
        if (width < 1024) await select('[data-action="views"]');
        await select('[data-nav="jobs"]');
        await until(() => ask(null, 'main [data-open="job"]'), 'the job list');
        await away();
        await select('main [data-open="job"]');
        await until(() => ask(null, '#panel [data-jobtab="activity"]'), 'short job details');
        const short = await when((layout) => !layout.moving && !layout.rootHover, 'settled job with mouse outside');
        assert.equal(short.mode, mode);
        assert.equal(short.scroll, short.height, 'Activity should fit');
        await select('#panel [data-jobtab="artifacts"]');
        const long = await when((layout) => layout.scroll > layout.height, 'overflowing Artifacts tab');
        assert.ok(long.gutter > 0, `requires a classic scrollbar: ${JSON.stringify(long)}`);
        const x = frameX + Math.round(long.x + long.client / 2);
        const headerY = frameY + 10;
        const bodyY = frameY + Math.round(long.y + 40);
        await mouse('mouseMoved', x, headerY, 0);
        const entered = await when((layout) => layout.rootHover && !layout.hover, 'hover on the header, not the scroll body');
        await mouse('mouseMoved', x, bodyY, 0);
        const hover = await when((layout) => layout.hover, 'hover on the scroll body');
        await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y: bodyY, deltaX: 0, deltaY: 240 });
        const scrolled = await when((layout) => layout.top > 0 && layout.scrolling, 'wheel scroll and host scroll activity');
        const bounds = ({ x, right, outer, client, gutter, content }) => ({ x, right, outer, client, gutter, content });
        assert.deepEqual(bounds(short), bounds(long), 'short and overflowing tabs must keep the same width');
        for (const [state, layout] of Object.entries({ entered, hover, scrolled })) {
          assert.deepEqual(bounds(layout), bounds(long), `${state}: the modal must not move or resize`);
        }
      });
    });
  }
  const BOX = '#panel form textarea';
  // Every line of the text box is on screen, with nothing drawn over it.
  const uncovered = (selector) => run(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); const r = el.getBoundingClientRect();
    return [r.top + 3, r.top + r.height / 2, r.bottom - 3].every((y) => document.elementFromPoint(r.left + 20, y) === el); })()`);
  const flows = () => has('#panel[data-flow]');
  // A question keeps its feedback box behind a button.
  const addFeedback = async () => {
    await run(`document.querySelector('#panel [data-action="feedback"]')?.click()`);
    await frames();
  };
  const typeLines = async (count) => {
    await run(`document.querySelector('${BOX}').focus()`);
    await send('Input.insertText', { text: Array.from({ length: count }, (_, i) => `Line ${i}`).join('\n') });
    await frames();
  };
  const asks = () => {
    reset([{ ...question('d1', 'Which format should the monthly export use?'), choices: ['Spreadsheet file', 'Printable list', 'Email it to the committee (sends member names off site)']
      .map((label, i) => ({ id: ['one', 'two', 'three'][i], label, effect: 'answer' })) }]);
  };

  for (const [width, height, touch] of [[360, 440, true], [360, 440, false], [740, 360, true], [1280, 420, false]]) {
    it(`never puts the feedback box under Send at ${width}x${height}${touch ? ', by touch' : ''}`, () => device(width, height, touch, async () => {
      asks();
      await open();
      await click('main button.card');
      await until(() => has(BOX), 'the form');
      await addFeedback();
      assert.ok(await flows(), 'one scroll where the pinned bar cannot fit');
      await typeLines(5);
      assert.ok(await uncovered(BOX), 'what is typed stays in sight');
      assert.ok(await run('document.documentElement.scrollWidth <= innerWidth'));
    }));
  }

  it('unpins the bar when the box grows while typing or the window gets shorter', () => device(1280, 900, false, async () => {
    asks();
    world.job.pending[0].prompt = 'A long question. '.repeat(400);
    world.job.pending[0].subjectID = 's-grow'; // a saved draft from another test would fill the box
    world.job.pending[0].decisionID = 'd-grow';
    await open();
    await click('main button.card');
    await until(() => has(BOX), 'the form');
    await addFeedback();
    assert.equal(await flows(), false, 'pinned at a normal height');
    // The tallest window in which the pinned bar still has to scroll nothing.
    const bar = await run(`document.querySelector('#panel .bar').offsetHeight`);
    const height = Math.ceil(bar / 0.6) + 12;
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height, deviceScaleFactor: 1, mobile: false });
    await frames();
    assert.equal(await flows(), false);
    await typeLines(6);
    assert.ok(await flows(), 'the grown box no longer fits');
    assert.ok(await uncovered(BOX));
    await run(`(() => { const el = document.querySelector('${BOX}'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await frames();
    assert.equal(await flows(), false, 'pinned again');
    await run(`document.querySelector('${BOX}').focus()`);
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 360, deviceScaleFactor: 1, mobile: false });
    await until(flows, 'a shorter window unpins it');
    await frames();
    assert.ok(await uncovered(BOX), 'the focused box is brought back into sight');
  }));

  // What can be pressed, with its size. A radio or checkbox is pressed through its label.
  const targets = () => run(`[...document.querySelectorAll('button, input, textarea, select, [role^="menuitem"], a.btn, a.ext')]
    .map((el) => (el.matches('[type="radio"], [type="checkbox"]') ? el.closest('label') : el))
    .filter((el) => el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden' && !el.closest('[inert]'))
    .map((el) => { const r = el.getBoundingClientRect(); return { name: (el.className || el.tagName) + ' ' + (el.innerText || el.getAttribute('aria-label') || el.type || ''), w: r.width, h: r.height, font: el.matches('input:not([type="radio"], [type="checkbox"]), textarea') ? parseFloat(getComputedStyle(el).fontSize) : null }; })`);
  async function screens(look) {
    world.analytics = true;
    world.evals = true;
    await open();
    await click('[data-nav="jobs"]');
    await until(() => has('input[type="search"]'), 'Jobs');
    await look('jobs');
    await click('[data-focus="actions"]');
    await until(() => has('.menu'), 'the menu');
    await look('the menu');
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await click('main button.card');
    await until(() => has(SEND), 'the form');
    await look('a decision');
    await click('#panel [data-action="close"]');
    await click('[data-nav="analytics"]');
    await see('#main', /This week|Week/);
    await look('analytics');
    await click('[data-nav="evals"]');
    await see('#main', /blank is unfilled/);
    await look('evals');
  }

  for (const [width, height] of [[360, 740], [360, 440], [740, 360], [1024, 768]]) {
    it(`gives touch 44px targets and 16px text boxes at ${width}x${height}`, () => device(width, height, true, async () => {
      assert.ok(await run(`matchMedia('(pointer: coarse)').matches`));
      await screens(async (where) => {
        await frames();
        const all = await targets();
        assert.deepEqual(all.filter((t) => t.h < 43.9 || t.w < 43.9), [], `small targets on ${where}`);
        assert.deepEqual(all.filter((t) => t.font !== null && t.font < 16), [], `small text boxes on ${where}`);
        assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`), `${where} scrolls sideways`);
      });
    }));
  }

  it('leaves a mouse its own sizes', () => device(1440, 900, false, async () => {
    const seen = {};
    await screens(async (where) => { for (const t of await targets()) seen[`${where}: ${t.name.split('\n')[0]}`] = t; });
    const height = (pattern) => Math.round(Object.entries(seen).find(([name]) => pattern.test(name))[1].h);
    assert.equal(height(/^jobs: .*search/i), 36);
    assert.equal(height(/^jobs: ext/), 40);
    assert.equal(height(/^the menu: menu-item/), 40);
    assert.equal(height(/^a decision: .*Close/), 36);
    assert.equal(seen[Object.keys(seen).find((name) => /^jobs: .*search/i.test(name))].font, 15);
  }));

  it('lets the chat scroll with the page on a short screen', () => device(360, 440, true, async () => {
    try {
      world.evals = true;
      const lines = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, from: 'agent', text: `Line ${i}` }));
      checks.exercise = { status: 'ready', key: true, model: 'm', current: { state: 'running', id: EXERCISE, tier: 2, prompt: { id: 'a', name: 'Today', text: 'Add it.' }, startedAt: new Date().toISOString(), steps: [], decision: null, finish: false,
        cards: [{ id: 'status', label: 'Cancelled orders', text: 'Leave cancelled orders out.' }], chat: { cursor: 40, agent: 'waiting', messages: lines } } };
      await open();
      await click('[data-nav="evals"]');
      await see('#main', /Fix 1 thing/);
      await click('[data-tab="exercises"]');
      await until(() => has('#chat-box'), 'the message box');
      await frames();
      assert.equal(await run(`getComputedStyle(document.querySelector('.ex-dock')).position`), 'static');
      await run('scrollTo(0, document.documentElement.scrollHeight / 2)');
      // Everything under the navbar is messages.
      const chat = await run(`(() => { const list = document.querySelector('.chat'); let seen = 0; for (let y = 0; y < innerHeight; y += 4) if (list.contains(document.elementFromPoint(innerWidth / 2, y))) seen += 4; return seen; })()`);
      assert.ok(chat > 250, `${chat}px of chat`);
      await run(`document.querySelector('#chat-box').focus()`);
      assert.ok(await uncovered('#chat-box'));
    } finally { delete checks.exercise; }
  }));

  it('lifts the panel’s bottom bars above the phone’s keyboard, and back', () => device(390, 800, true, async () => {
    await visit('/panel.html');
    await click('main button.card');
    await until(() => has(SEND), 'the form');
    await addFeedback();
    const keyboard = (px) => run(`window.hostReady.forEach((tell) => tell(${px === null ? 'undefined' : `{ formFactor: 'phone', pointer: 'coarse', insets: { top: 0, right: 0, bottom: 0, left: 0 }, keyboard: ${px} }`}))`);
    const bottom = () => run(`innerHeight - document.querySelector('#panel').getBoundingClientRect().bottom`);
    await keyboard(360);
    await until(flows, 'no room left to pin');
    assert.equal(await bottom(), 360);
    await run(`document.querySelector('${BOX}').focus()`);
    await frames();
    assert.ok(await uncovered(BOX));
    await keyboard(0);
    await until(async () => (await bottom()) === 0, 'the panel to come down');
    await keyboard(null);
    assert.equal(await bottom(), 0);
  }));

  // The keyboard: what is typed in must be on screen above it, not under the bar at the top either.
  const inset = (px) => run(`window.hostReady.forEach((tell) => tell({ formFactor: 'phone', pointer: 'coarse', insets: { top: 0, right: 0, bottom: 0, left: 0 }, keyboard: ${px} }))`);
  // Focused without scrolling, as a tap near the foot leaves it; then the keyboard opens. With `end`, after
  // scrolling as far as the page goes, too.
  async function aboveKeyboard(selector, px, end = false) {
    await run(`document.querySelector('${selector}').focus({ preventScroll: true })`);
    await inset(px);
    await frames();
    if (end) await run('scrollTo(0, document.documentElement.scrollHeight)');
    const [top, bottom, limit] = await run(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return [r.top, r.bottom, innerHeight - ${px}]; })()`);
    assert.ok(top >= 0 && bottom <= limit + 1, `${selector} at ${Math.round(top)}-${Math.round(bottom)}, ${limit}px visible`);
    assert.ok(await uncovered(selector), `${selector} is covered`);
    await inset(0);
  }

  it('keeps the job’s feedback box above the keyboard on a short screen', () => device(360, 440, true, async () => {
    await visit('/panel.html');
    assert.equal(await run('innerWidth'), 360);
    await click('main button.card');
    await until(() => has(SEND), 'the form');
    await addFeedback();
    await run(`document.querySelector('#panel').scrollTop = 0`);
    await aboveKeyboard(BOX, 200);
  }));

  for (const [width, height] of [[360, 440], [390, 800]]) {
    it(`keeps the search, chat and dialog boxes above the keyboard at ${width}x${height}`, () => device(width, height, true, async () => {
      const px = height > 500 ? 360 : 200;
      try {
        world.evals = true;
        const running = { state: 'running', id: EXERCISE, tier: 2, prompt: { id: 'a', name: 'Today', text: 'Add it.' }, startedAt: new Date().toISOString(), steps: [], decision: null, finish: false,
          cards: [], chat: { cursor: 40, agent: 'waiting', messages: Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, from: 'agent', text: `Line ${i}` })) } };
        checks.exercise = { status: 'ready', key: true, model: 'm', current: running };
        await visit('/panel.html');
        await click('[data-nav="jobs"]');
        await until(() => has('input[type="search"]'), 'Jobs');
        await aboveKeyboard('input[type="search"]', px);
        await click('[data-nav="evals"]');
        await see('#main', /blank is unfilled/);
        await click('[data-tab="exercises"]');
        await until(() => has('#chat-box'), 'the message box');
        await frames();
        await run('scrollTo(0, 0)');
        await aboveKeyboard('#chat-box', px);
        await aboveKeyboard('#chat-box', px, true);
        checks.exercise = { status: 'ready', key: false, model: 'm', current: null };
        await visit('/panel.html');
        await click('[data-nav="evals"]');
        await see('#main', /blank is unfilled/);
        await click('[data-tab="exercises"]');
        await until(() => has('[data-focus="start"]'), 'the start button');
        await click('[data-focus="start"]');
        await until(() => has('#exercise-key'), 'the key box');
        await aboveKeyboard('#exercise-key', px);
      } finally { delete checks.exercise; }
    }));
  }

  // The line the caret is on, when typing at the end: where it is, and whether anything is over it.
  const typedLine = (selector, px) => run(`(() => { const el = document.querySelector('${selector}'); const s = getComputedStyle(el); const r = el.getBoundingClientRect();
    const bottom = Math.min(r.bottom - parseFloat(s.borderBottomWidth) - parseFloat(s.paddingBottom), r.top + el.scrollHeight - el.scrollTop); const top = bottom - parseFloat(s.lineHeight);
    return { seen: document.elementFromPoint(r.left + 20, top + 2) === el && document.elementFromPoint(r.left + 20, bottom - 2) === el && bottom <= innerHeight - ${px} + 1, at: Math.round(top) + '-' + Math.round(bottom), height: el.offsetHeight }; })()`);
  const where = () => run(`JSON.stringify([scrollY, document.querySelector('#panel').scrollTop])`);
  // Types line after line above the keyboard, then edits the first line where it can already be seen.
  async function typing(selector, px) {
    await inset(px);
    await run(`(() => { const el = document.querySelector('${selector}'); el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'nearest' }); })()`);
    await frames();
    for (let line = 1; line <= 8; line += 1) {
      await send('Input.insertText', { text: `${line > 1 ? '\n' : ''}Line ${line}` });
      await frames();
      const now = await typedLine(selector, px);
      assert.ok(now.seen, `line ${line} of ${selector} at ${now.at}, ${await run(`innerHeight - ${px}`)}px visible, box ${now.height}px`);
    }
    // The box's first line stays in sight while its foot is moved out: editing there moves nothing.
    await run(`(() => { const el = document.querySelector('${selector}'); el.setSelectionRange(0, 0); el.scrollTop = 0;
      const panel = el.closest('#panel'); const head = (panel ? panel.querySelector('.panel-head') : document.querySelector('.side')).getBoundingClientRect().bottom;
      const sticky = panel ? null : document.querySelector('html[data-narrow] main .stick');
      const above = Math.max(head, sticky && getComputedStyle(sticky).position === 'sticky' ? sticky.getBoundingClientRect().bottom : 0);
      const r = el.getBoundingClientRect(); (panel ?? window).scrollBy(0, r.top - Math.max(Math.max(above, 0) + 24, innerHeight - ${px} + 40 - r.height)); })()`);
    await frames();
    const before = await where();
    await send('Input.insertText', { text: 'x' });
    await frames();
    assert.equal(await where(), before, `${selector} scrolled while editing a line in sight`);
    await inset(0);
  }

  for (const [width, height, px] of [[360, 440, 200], [740, 360, 220], [390, 800, 360]]) {
    it(`keeps the line being typed above the keyboard at ${width}x${height}`, () => device(width, height, true, async () => {
      try {
        world.evals = true;
        checks.exercise = { status: 'ready', key: true, model: 'm', current: { state: 'running', id: EXERCISE, tier: 2, prompt: { id: 'a', name: 'Today', text: 'Add it.' }, startedAt: new Date().toISOString(), steps: [], decision: null, finish: false,
          cards: [], chat: { cursor: 40, agent: 'waiting', messages: Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, from: 'agent', text: `Line ${i}` })) } } };
        world.job.pending[0].decisionID = `d-type-${width}`; // no draft from another test
        world.job.pending[0].subjectID = `s-type-${width}`;
        await visit('/panel.html');
        await click('main button.card');
        await until(() => has(SEND), 'the form');
        await addFeedback();
        await typing(BOX, px);
        await click('#panel [data-action="close"]');
        await click('[data-nav="evals"]');
        await see('#main', /blank is unfilled/);
        await click('[data-tab="exercises"]');
        await until(() => has('#chat-box'), 'the message box');
        await run(`document.querySelector('#chat-box').value = ''`);
        await typing('#chat-box', px);
      } finally { delete checks.exercise; }
    }));
  }

  // With a mouse nothing is hidden, so the app scrolls nothing itself. Where the box is in the panel nothing
  // moves at all; in the chat the browser keeps the caret clear of the foot of the page, as it always has.
  const places = () => run(`JSON.stringify([scrollY, document.querySelector('#panel').scrollTop, document.querySelector('#panel .panel-body')?.scrollTop ?? 0])`);
  const countMoves = () => run(`(() => { window.moves = 0; if (window.counting) return; window.counting = true;
    for (const [on, name] of [[window, 'scrollBy'], [Element.prototype, 'scrollBy'], [Element.prototype, 'scrollIntoView']]) {
      const real = on[name]; on[name] = function (...args) { window.moves += 1; return real.apply(this, args); }; } })()`);
  async function stays(selector, label, still = true) {
    await run(`document.querySelector('${selector}').focus({ preventScroll: true })`);
    await frames();
    await countMoves();
    const before = await places();
    const check = async (when) => {
      await frames();
      const now = await typedLine(selector, 0);
      if (process.env.SHOW_PLACES) console.log('PLACES', label, when, await places(), now.seen);
      assert.ok(now.seen, `${label}, ${when}: the typed line is at ${now.at}`);
      assert.equal(await run('window.moves'), 0, `${label}, ${when}: the app scrolled`);
      if (still) assert.equal(await places(), before, `${label}, ${when}: moved`);
    };
    for (let line = 1; line <= 12; line += 1) {
      await send('Input.insertText', { text: `${line > 1 ? '\n' : ''}Line ${line}` });
      await check(`line ${line}`);
    }
    await send('Input.insertText', { text: Array.from({ length: 80 }, (_, i) => `\nPasted ${i}`).join('') });
    await check('after a paste');
  }

  for (const [width, height] of [[1440, 900], [1024, 768]]) {
    it(`moves nothing while typing with a mouse at ${width}x${height}`, () => device(width, height, false, async () => {
      try {
        world.evals = true;
        const running = { state: 'running', id: EXERCISE, tier: 2, prompt: { id: 'a', name: 'Today', text: 'Add it.' }, startedAt: new Date().toISOString(), steps: [], finish: false,
          decision: { label: 'Answer the question', job: 'practice', decisionID: `d-desk-${width}` }, cards: [],
          chat: { cursor: 200, agent: 'waiting', messages: Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, from: 'agent', text: `Line ${i}` })) } };
        checks.exercise = { status: 'ready', key: true, model: 'm', current: running };
        // A draft of another test would fill the box.
        Object.assign(world.job.pending[0], { decisionID: `d-desk-${width}`, subjectID: `s-desk-${width}` });
        await open();
        await click('[data-nav="evals"]');
        await see('#main', /blank is unfilled/);
        await click('[data-tab="exercises"]');
        await until(() => has('#chat-box'), 'the message box');
        await frames();
        await run('scrollTo(0, Math.round(document.documentElement.scrollHeight / 2))');
        await stays('#chat-box', 'the chat, read from the middle', false);
        await run(`(() => { const el = document.querySelector('#chat-box'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); scrollTo(0, document.documentElement.scrollHeight); })()`);
        await frames();
        await stays('#chat-box', 'the chat at its newest', false);
        await run(`(() => { const el = document.querySelector('#chat-box'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); scrollTo(0, document.documentElement.scrollHeight); })()`);
        await frames();
        await click('[data-focus="exercise-decision"]');
        await until(() => has(SEND), 'the exercise’s question');
        await addFeedback();
        await stays(BOX, 'the exercise’s question');
        await click('#panel [data-action="close"]');
        await click('[data-nav="needs"]');
        Object.assign(world.job.pending[0], { decisionID: `d-long-${width}`, subjectID: `s-long-${width}`, prompt: 'A long question. '.repeat(300) });
        await open();
        await click('main button.card');
        await until(() => has(SEND), 'the form');
        await addFeedback();
        await run(`document.querySelector('#panel .panel-body').scrollTop = 200`);
        await stays(BOX, 'the feedback box under a long question');
      } finally { delete checks.exercise; }
    }));
  }

  // ---------- The navbar's menu ----------

  const waiting = (count) => Array.from({ length: count }, (_, i) => question(`w${i}`, 'Which?'));
  const press1 = async (key, code, shift = 0) => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code, modifiers: shift, ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}) });
  };
  const menuOpen = () => run(`document.querySelector('#views').open`);
  const focusKey = () => run(`document.activeElement.dataset.focus ?? document.activeElement.id`);
  const openMenu = async () => { await click('[data-action="views"]'); await until(menuOpen, 'the menu'); };

  it('keeps one row on the navbar, with the menu left of the name, from 360px up', async () => {
    world.analytics = true;
    world.evals = true;
    world.job.pending = waiting(100);
    for (const width of [360, 430, 768, 1024]) {
      await device(width, 800, width < 800, async () => {
        await open();
        const [menu, name, last] = await run(`['.views-open', '.project', '.site-link'].map((q) => { const r = document.querySelector(q).getBoundingClientRect(); return [r.left, r.right, Math.round(r.top + r.height / 2)]; })`);
        assert.ok(menu[1] <= name[0] && name[1] <= last[0], `order at ${width}`);
        assert.ok(Math.abs(menu[2] - name[2]) < 8 && Math.abs(last[2] - name[2]) < 8, `one row at ${width}`);
        assert.equal(await run(`document.querySelector('.views-open').getAttribute('aria-label')`), 'Menu, 100 waiting');
        assert.equal(await text('.views-open .badge'), '100');
        assert.ok(!(await has('.side nav')), `no views on the bar at ${width}`);
        assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`), `${width} scrolls sideways`);
      });
    }
  });

  it('uses the sidebar, inline views and full-screen menu at their width boundaries', async () => {
    world.analytics = true;
    world.evals = true;
    for (const address of ['/#abcdefghijklmnopqrstuvwxyz', '/panel.html']) {
      for (const width of [1367, 1366, 1025, 1024, 833, 832]) await device(width, 900, false, async () => {
        await visit(address);
        const inline = width > 1024 && width <= 1366;
        const menu = width <= 1024;
        assert.equal(await has('.views-open'), menu, `${address} ${width}: menu`);
        assert.equal(await has('.side nav [data-nav]'), !menu, `${address} ${width}: views`);
        assert.equal(await has('.side .brand'), false, `${address} ${width}: no app name`);
        assert.equal(await run(`document.documentElement.hasAttribute('data-narrow')`), width <= 832);
        if (inline) {
          const tops = await run(`[...document.querySelectorAll('.side nav [data-nav]')].map(el => Math.round(el.getBoundingClientRect().top))`);
          assert.equal(new Set(tops).size, 1, `${address} ${width}: inline row`);
          assert.equal(await run(`getComputedStyle(document.querySelector('.side')).position`), 'sticky');
          const gaps = await run(`(() => { const r = [...document.querySelectorAll('.side .ext-links > *')].map(el => el.getBoundingClientRect()); return r.slice(1).map((x,i) => x.left-r[i].right); })()`);
          assert.ok(gaps.every(gap => gap <= 3), `${address} ${width}: icons stay grouped`);
        }
      });
    }
    await device(1025, 900, false, async () => {
      await open();
      await run(`document.documentElement.style.fontSize = '24px'`);
      await frames();
      assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`), 'large text does not scroll sideways');
    });
  });

  it('spreads sidebar icons evenly between the view edges', () => device(1440, 900, false, async () => {
      await open();
      const icons = await run(`(() => {
        const nav = document.querySelector('.side .nav-item').getBoundingClientRect();
        const items = [...document.querySelectorAll('.side .ext-links > *')].map(el => { const r = el.getBoundingClientRect(); return [r.left, r.right]; });
        return { nav: [nav.left, nav.right], items };
      })()`);
      assert.equal(icons.items.length, 4);
      assert.ok(Math.abs(icons.items[0][0] - icons.nav[0]) < 1 && Math.abs(icons.items[3][1] - icons.nav[1]) < 1, 'icons align with menu edges');
      const gaps = icons.items.slice(1).map((item, i) => item[0] - icons.items[i][1]);
      assert.ok(gaps.every(gap => Math.abs(gap - gaps[0]) < 1), `equal icon gaps: ${gaps}`);
      const tooltipBounds = await run(`(() => {
        const row = document.querySelector('.side .ext-links').getBoundingClientRect();
        return [...document.querySelectorAll('.side .ext[data-tip]')].map(el => { const s = getComputedStyle(el, '::after'); const width = parseFloat(s.width) + parseFloat(s.paddingLeft) + parseFloat(s.paddingRight); return [row.right-width, row.right]; });
      })()`);
      assert.ok(tooltipBounds.every(([left, right]) => left >= 0 && right <= 1440), 'sidebar tooltips stay on screen');
      await click('[data-focus="theme"]');
      const menu = await run(`(() => { const r = document.querySelector('.menu[aria-label="Theme"]').getBoundingClientRect(); return [r.left, r.right]; })()`);
      assert.ok(menu[0] >= 0 && menu[1] <= 1440, 'theme menu remains on screen');
  }));

  it('moves focus to inline navigation when an open phone menu widens, then opens again on narrowing', () => device(1024, 844, false, async () => {
    await open();
    await go('jobs');
    await openMenu();
    assert.equal(await focusKey(), 'nav-jobs');
    await send('Emulation.setDeviceMetricsOverride', { width: 1025, height: 844, deviceScaleFactor: 1, mobile: false });
    await until(async () => !(await menuOpen()) && (await focusKey()) === 'nav-jobs' && has('.side nav'), 'inline current view');
    await send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 844, deviceScaleFactor: 1, mobile: false });
    await until(() => has('.views-open'), 'menu opener');
    await openMenu();
    assert.equal(await focusKey(), 'nav-jobs');
  }));

  it('keeps the sidebar, without a menu, in a wide window', () => device(1440, 900, false, async () => {
    await open();
    assert.ok(await has('.side nav [data-nav="needs"]'));
    assert.ok(!(await has('.views-open')));
    assert.ok(!(await menuOpen()));
  }));

  for (const [width, height] of [[360, 740], [360, 440], [740, 360]]) {
    it(`opens the views over the whole screen at ${width}x${height}, by keyboard, and Back closes them`, () => device(width, height, true, async () => {
      world.analytics = true;
      world.evals = true;
      world.job.pending = waiting(2);
      await open();
      await run(`document.querySelector('.views-open').focus()`);
      await press1('Enter', 13);
      await until(menuOpen, 'the menu');
      assert.equal(await focusKey(), 'nav-needs', 'focus goes to the current page');
      assert.deepEqual(await run(`[...document.querySelectorAll('#views [data-nav]')].map((el) => el.innerText.split(/\\s+/).join(' ').trim())`), ['Needs you 2 waiting', 'Jobs', 'Analytics', 'Evals']);
      assert.equal(await run(`document.querySelector('#views [aria-current="page"]').dataset.nav`), 'needs');
      const box = await run(`(() => { const r = document.querySelector('#views').getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })()`);
      assert.deepEqual(box, [0, 0, width, height]);
      assert.equal(await run('getComputedStyle(document.documentElement).overflow'), 'hidden');
      assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`));
      // Focus goes round inside.
      for (let i = 0; i < 6; i += 1) { await press1('Tab', 9); assert.ok(await run(`document.querySelector('#views').contains(document.activeElement)`)); }
      await run(`document.querySelector('#views [data-focus="views-close"]').focus()`);
      await press1('Tab', 9, 8);
      assert.equal(await focusKey(), 'nav-evals');
      // Every name can be reached, scrolling where the screen is short.
      assert.ok(await run(`[...document.querySelectorAll('#views [data-nav]')].every((el) => { el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.height >= 44; })`));
      for (const close of [() => press1('Escape', 27), () => click('[data-action="views-close"]'), () => run('history.back()')]) {
        if (!(await menuOpen())) await openMenu();
        await close();
        await until(async () => !(await menuOpen()) && (await focusKey()) === 'views-open', 'closed, focus back');
        await until(() => run('!history.state?.views'), 'its step gone');
      }
    }));
  }

  it('keeps the four phone menu choices centred together and scrolls when too tall', async () => {
    world.analytics = true;
    world.evals = true;
    for (const [width, height] of [[443, 955], [390, 844], [360, 640], [740, 360]]) {
      await device(width, height, true, async () => {
        await open();
        await openMenu();
        await frames();
        const geometry = await run(`(() => {
          const menu = document.querySelector('#views'), nav = menu.querySelector('nav').getBoundingClientRect();
          const close = menu.querySelector('[data-focus="views-close"]').getBoundingClientRect();
          const items = [...menu.querySelectorAll('[data-nav]')].map(el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
          return { top: nav.top, bottom: nav.bottom, close: close.bottom, items, scroll: menu.scrollHeight, height: menu.clientHeight };
        })()`);
        const { items } = geometry;
        assert.equal(items.length, 4);
        assert.ok(Math.abs((items[0].top + items[3].bottom - geometry.top - geometry.bottom) / 2) <= 1, `${width}: centred`);
        const gaps = items.slice(1).map((item, i) => item.top - items[i].bottom);
        const expected = Math.min(48, Math.max(8, height * .05));
        assert.ok(gaps.every((gap) => Math.abs(gap - expected) < 1), `${width}: ${gaps}`);
        assert.ok(items[0].top >= geometry.close && items[3].bottom <= height && geometry.scroll <= geometry.height, `${width}: nothing cut off`);
      });
    }
    await device(390, 300, true, async () => {
      await open();
      await openMenu();
      await run(`document.querySelectorAll('#views [data-nav]').forEach(el => el.style.fontSize = '80px')`);
      assert.ok(await run(`document.querySelector('#views').scrollHeight > document.querySelector('#views').clientHeight`));
      assert.ok(await run(`[...document.querySelectorAll('#views [data-nav]')].every(el => { el.scrollIntoView({block:'nearest'}); const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })`), 'every item can scroll into view');
    });
  });

  it('goes to the chosen view, and Back then returns to the one before', () => device(390, 844, true, async () => {
    await open();
    // The tests before this one fill the tab's history; at Chrome's limit, Back here leaves the app's page.
    await send('Page.resetNavigationHistory');
    await openMenu();
    await click('#views [data-nav="jobs"]');
    await see('#view-title', /Jobs/);
    assert.ok(!(await menuOpen()));
    assert.equal(await focusKey(), 'view-title');
    await openMenu();
    await click('#views [data-nav="jobs"]');
    await until(async () => !(await menuOpen()) && run('!history.state?.views'), 'the current page only closes it');
    await run('history.back()');
    await see('#view-title', /Needs you/);
    assert.ok(!(await menuOpen()));
  }));

  it('focuses the current view on opening and when resizing to desktop', () => device(390, 844, true, async () => {
    await open();
    await go('jobs');
    await until(() => has('input[type="search"]'), 'Jobs');
    await openMenu();
    assert.equal(await focusKey(), 'nav-jobs');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(async () => !(await menuOpen()) && (await focusKey()) === 'nav-jobs', 'desktop current view focused');
  }));

  it('spares a moving menu where less motion is asked for', () => device(390, 844, true, async () => {
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    try {
      await open();
      await openMenu();
      assert.equal(await run(`getComputedStyle(document.querySelector('#views')).animationName`), 'none');
    } finally { await send('Emulation.setEmulatedMedia', { features: [] }); }
  }));

  // ---------- A phone ----------

  const rect = (selector) => run(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, width: r.width }; })()`);
  const fontOf = (selector) => run(`parseFloat(getComputedStyle(document.querySelector('${selector}')).fontSize)`);
  const go = async (view) => {
    if (await run('location.pathname === "/panel.html"')) {
      if (await has('[data-action="views"]')) await click('[data-action="views"]');
      await click(`[data-nav="${view}"]`);
    } else await run(`location.hash = '#/${view}'`);
    await frames();
  };

  it('keeps a phone’s text at the usual size, and nothing under 12px', async () => {
    const sizes = {};
    for (const width of [320, 900]) {
      await device(width, 844, false, async () => {
        await open();
        sizes[width] = [await fontOf('body'), await fontOf('.card-title'), await fontOf('h1')];
        const small = await run(`[...document.querySelectorAll('#app *')].filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()))
          .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 12).map((el) => el.className || el.tagName)`);
        assert.deepEqual(small, []);
      });
    }
    assert.deepEqual(sizes[900], [15, 15, 24]);
    assert.deepEqual(sizes[320], [15, 15, 22]);
  });

  // Words of a button or link that run over two lines.
  const brokenWords = () => run(`(() => {
    const broken = [];
    for (const el of document.querySelectorAll('.btn, .nav-item')) {
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        if (node.parentElement.getBoundingClientRect().width <= 1) continue; // for screen readers only
        for (const word of node.textContent.matchAll(/[^\\s-]+/g)) {
          const range = document.createRange();
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          if (new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1) broken.push(word[0]);
        }
      }
    }
    return broken;
  })()`);

  // The panel as OpenChamber paints it: its theme goes through src/theme.js.
  const hostText = (fontSize) => run(`import('/extensions/factory/src/theme.js').then(({ followHost }) => {
    followHost(document.documentElement)({ mode: 'light', tokens: { fontSize: '${fontSize}' } });
  })`);

  it('sizes the panel’s buttons, headings, chips and card details from the host’s text size', () => device(420, 800, false, async () => {
    await visit('/panel.html');
    await go('jobs');
    await until(() => has('.filters') && has('main .card-meta') && has('main .chip'), 'the job list');
    const sizes = async () => Promise.all(['body', 'main .btn', 'h1', 'main .chip', 'main .card-meta'].map(async (s) => Math.round(await fontOf(s) * 100) / 100));
    assert.deepEqual(await sizes(), [15, 14, 22, 12, 13], 'no host size: the browser’s');
    await hostText('14px');
    assert.deepEqual(await sizes(), [14, 14, 22, 12, 13]);
    const height = () => run(`document.querySelector('main .btn').offsetHeight`);
    const pressed = await height();
    await hostText('18px');
    assert.deepEqual(await sizes(), [18, 18, 28.29, 15.43, 16.71]);
    assert.equal(await run(`getComputedStyle(document.documentElement).fontSize`), '16px');
    assert.equal(await height(), pressed, 'controls keep their height');
  }));

  for (const [formFactor, width, fontSize, expected] of [
    // OpenChamber's phone typography, in px at 100%: markdown, page title, header, section, label, meta, micro.
    ['phone', 390, 16, [16, 18, 15, 16, 14, 14, 13, 14, 14]],
    ['phone', 320, 16, [16, 18, 15, 16, 14, 14, 13, 14, 14]],
    ['phone', 320, 20, [20, 22.5, 18.75, 20, 17.5, 17.5, 16.25, 17.5, 17.5]],
    ['desktop', 1100, 14, [14, 24, 16, 14, 14, 13, 12, 13, 14]],
    ['desktop', 390, 14, [14, 22, 16, 14, 14, 13, 12, 13, 14]],
    ['desktop', 390, 16, [16, 25.14, 18.29, 16, 16, 14.86, 13.71, 14.86, 16]],
  ]) {
    const phone = formFactor === 'phone';
    it(`uses ${formFactor} typography in a ${width}px panel with ${fontSize}px host prose`, () => device(width, 800, phone, async () => {
      world.preferences = { view: 'list', needsView: 'list' };
      const ask = (selector, property, click) => run(`askPanel(${JSON.stringify({ selector, property, click })})`);
      await send('Page.navigate', { url: `${origin}/panel-wrapper.html?width=${width}&formFactor=${formFactor}&fontSize=${fontSize}px` });
      await until(() => run('window.probe?.requests > 1'), 'panel boot');
      await until(() => ask('main h2.section'), 'recent answers');
      const names = ['main .lead', 'main h1', 'main h2.section', 'main .card-title', 'main .card-next', 'main .card-meta', 'main .chip', '#panel .field', SEND];
      const sizes = async (selectors) => {
        const values = [];
        for (const selector of selectors) values.push(Math.round((await ask(selector, 'box')).font * 100) / 100);
        return values;
      };
      const actual = await sizes(names.slice(0, 7));
      const checkFits = async (selectors) => {
        for (const selector of selectors) assert.ok((await ask(selector, 'box')).overflow <= 0, `${selector} scrolls sideways`);
      };
      await checkFits(['html', 'main']);
      assert.ok(await ask('main button.card[data-decision]', null, true));
      await until(() => ask(SEND), 'decision form');
      assert.ok(await ask('#panel [data-action="feedback"]', null, true));
      await until(() => ask('#panel [data-role="more"]:not([hidden])'), 'visible feedback');
      actual.push(...await sizes(names.slice(7)));
      if (phone) {
        await checkFits(['html', '#panel', '#panel .panel-body', '#panel textarea']);
        for (const selector of ['#panel textarea', SEND]) {
          const box = await ask(selector, 'box');
          assert.ok(box.width >= 44 && box.height >= 44, `${selector} target is ${box.width}×${box.height}px`);
          if (selector.endsWith('textarea')) assert.ok(box.font >= 16, `${selector} text is below 16px`);
        }
      }
      const bySelector = (values) => Object.fromEntries(names.map((name, i) => [name, values[i]]));
      assert.deepEqual(bySelector(actual), bySelector(expected));
    }));
  }

  it('applies OS text zoom once to a phone panel', {
    skip: !PANEL_TEXT_ZOOM && 'set FACTORY_PANEL_TEXT_ZOOM=1 to simulate the WebView font multiplier in Chromium',
  }, () => device(390, 800, true, async () => {
    // Explicit CSS adjustment models the text multiplier; CDP OS text scale does not set WebView text zoom.
    await send('Page.navigate', { url: `${origin}/panel-wrapper.html?width=390&formFactor=phone&fontSize=16px&textZoom` });
    await until(() => run('window.probe?.requests > 1'), 'panel boot');
    const box = (selector) => run(`askPanel(${JSON.stringify({ selector, property: 'box' })})`);
    await until(() => box('main .lead'), 'the prose');
    assert.equal(await run('probe.fontSize'), '20.8px', 'the host already sends scaled text');
    const { font, width } = await box('#zoom-probe');
    assert.deepEqual([font, width], [130, 100], 'the browser scales guest text but not its box');
    assert.equal((await box('main .lead')).font, 20.8, 'guest prose matches the host, not 1.3× the host');
  }));

  const askGuest = (selector, property, click, textZoom) => run(`askPanel(${JSON.stringify({ selector, property, click, textZoom })})`);
  const zoomOnly = { skip: !PANEL_TEXT_ZOOM && 'set FACTORY_PANEL_TEXT_ZOOM=1 to simulate the WebView font multiplier in Chromium' };

  for (const [fontSize, guestZoom, base, rendered] of [[16, 130, 16, 20.8], [8, 130, 8, 10.4], [20.8, 100, 20.8, 20.8], [41.6, 130, 32, 41.6]]) {
    it(`renders ${fontSize}px host prose at ${guestZoom}% phone text zoom`, zoomOnly, () => device(390, 800, true, async () => {
      await send('Page.navigate', { url: `${origin}/panel-wrapper.html?width=390&formFactor=phone&fontSize=${fontSize}px&guestZoom=${guestZoom}` });
      await until(() => run('window.probe?.requests > 1'), 'panel boot');
      await until(() => askGuest('main .lead'), 'the prose');
      assert.equal(await run('probe.fontSize'), `${fontSize}px`, 'the host sends the stated px token unchanged');
      const probe = await askGuest('#zoom-probe', 'box');
      assert.deepEqual([probe.font, probe.width], [guestZoom, 100], 'the guest zoom scales text but not its box');
      const actual = await askGuest('main .lead', 'panel-size');
      assert.deepEqual([actual.base, actual.font], [base, rendered], 'the CSS base and rendered prose size');
    }));
  }

  it('keeps the first phone text zoom correction until the host font size changes', zoomOnly, () => device(390, 800, true, async () => {
    world.preferences = { theme: 'system', view: 'list', showClosed: false, collapsed: [] };
    const size = () => askGuest('main .lead', 'panel-size');
    const typography = ({ base, font }) => [Math.round(base * 100) / 100, font];
    const changeZoom = async (percent) => {
      const probe = await askGuest('#zoom-probe', 'box', false, percent);
      assert.deepEqual([probe.font, probe.width], [percent, 100], 'the guest zoom changed without reloading');
    };
    const hostUpdate = async (fontSize, family) => {
      // A family change confirms the ready message was applied, independently of its font size.
      await run(`setPanelFont(${JSON.stringify(fontSize)}, ${JSON.stringify(family)})`);
      return until(async () => { const current = await size(); return current.family === family && current; }, `host update to ${family}`);
    };

    await send('Page.navigate', { url: `${origin}/panel-wrapper.html?width=390&formFactor=phone&fontSize=16px&textZoom` });
    await until(() => run('window.probe?.requests > 1'), 'panel boot');
    await until(() => askGuest('main .lead'), 'the prose');
    const initial = typography(await size());

    await changeZoom(150);
    const repeated = typography(await hostUpdate('20.8px', 'serif'));

    await changeZoom(160);
    assert.ok(await askGuest('[data-focus="theme"]', null, true));
    assert.ok(await askGuest('[data-theme-choice="dark"]', null, true));
    await until(() => askGuest('html[data-theme="dark"]'), 'local theme change');
    const themeChanged = typography(await size());

    const newSize = typography(await hostUpdate('28.8px', 'monospace'));
    assert.deepEqual({ initial, repeated, themeChanged, newSize }, {
      initial: [16, 20.8], repeated: [16, 24], themeChanged: [16, 25.6], newSize: [18, 28.8],
    }, 'CSS base is stable for the same size and remeasured for a new size; Chromium applies the current zoom');
  }));

  const projectTitle = '.project > strong';
  const hyphenatedProject = 'ai-assisted-dev-toolkit-worktrees-release-preview';
  async function projectBar(name, width, fontSize, formFactor) {
    world.projectName = name;
    await send('Page.navigate', { url: 'about:blank' });
    await send('Page.navigate', { url: `${origin}/panel-wrapper.html?width=${width}&formFactor=${formFactor}&fontSize=${fontSize}px` });
    await until(() => run('window.probe?.requests > 1'), 'panel boot');
    await until(() => askGuest('main button.card'), 'the guest job');
    assert.ok(await askGuest('html[data-bar][data-narrow]'), 'the narrow top bar is active');
    assert.equal(await askGuest('html[data-host-phone]'), formFactor === 'phone', 'the guest uses the host device flag');
    return askGuest(projectTitle, 'project-bar');
  }

  for (const width of [390, 320]) {
    for (const fontSize of [16, 20]) {
      it(`ellipsizes long project names on one line in a ${width}px phone guest at ${fontSize}px`, () => device(width, 800, true, async () => {
        const short = await projectBar('a', width, fontSize, 'phone');
        assert.deepEqual([short.text, short.lines, short.ellipsis, short.fits], ['a', 1, false, true]);

        const names = [hyphenatedProject, 'FactoryProjectReleasePreview'.repeat(3)];
        const long = [];
        for (const name of names) long.push(await projectBar(name, width, fontSize, 'phone'));
        assert.deepEqual(long.map((title) => title.text), names, 'the DOM keeps the full names');
        assert.deepEqual(long.map((title) => title.lines), [1, 1], 'hyphenated and unbroken names both stay on one line');
        for (const [i, title] of long.entries()) {
          assert.ok(title.ellipsis && title.fits, `the available space ellipsizes ${names[i]} without overflowing the bar`);
          assert.equal(title.barHeight, short.barHeight, 'the same bar height as a short name');
          assert.deepEqual(title.controls, short.controls, 'the controls keep their bounds');
        }
        assert.ok(await askGuest('[data-action="views"]', null, true));
        await until(() => askGuest('#views[open] [data-nav]'), 'the views menu');
      }));
    }
  }

  it('preserves the two-line project name in a narrow desktop guest', () => device(390, 800, false, async () => {
    const title = await projectBar(hyphenatedProject, 390, 16, 'desktop');
    assert.equal(title.text, hyphenatedProject);
    assert.equal(title.lines, 2);
  }));

  for (const width of [320, 420]) {
    it(`fits the panel at ${width}px with an 18px host`, () => device(width, 800, false, async () => {
      world.analytics = true;
      world.evals = true;
      Object.assign(world.job, { stageSince: AT, stageSeconds: { build: 3600, 'awaiting-plan': 600, review: 120 } });
      await visit('/panel.html');
      await hostText('18px');
      const fits = async (where) => {
        await frames();
        assert.deepEqual(await brokenWords(), [], where);
        assert.ok(await run(`[document.documentElement, ...document.querySelectorAll('#panel:not([hidden]), #panel:not([hidden]) .panel-body')].every((el) => el.scrollWidth <= el.clientWidth)`), `${where} scrolls sideways`);
      };
      for (const [view, ready] of [['needs', 'main button.card'], ['jobs', 'main .card-meta'], ['analytics', '.period-dates'], ['evals', 'main .tabs']]) {
        await go(view);
        await until(() => has(ready), view);
        await fits(view);
      }
      await go('jobs');
      await until(() => has('main button.card'), 'jobs');
      await click('main button.card');
      await until(() => has('#panel .panel-body'), 'the job');
      await fits('the job');
    }));
  }

  it('wraps a banner’s message and keeps its button’s label whole in a narrow panel', () => device(320, 740, true, async () => {
    world.preferences = { theme: 'system', view: 'list', showClosed: false, collapsed: [], needsView: 'list' };
    world.refuse.preferences = `The settings file is locked: ${'x'.repeat(90)}`;
    await open();
    await go('jobs');
    await until(() => has('[data-focus="layout-board"]'), 'view choices');
    await click('[data-focus="layout-board"]');
    await see('[data-pref-error]', /wasn’t saved/);
    await hostText('18px');
    assert.equal(await fontOf('[data-action="prefs-dismiss"]'), 18);
    // The banner shown while the server is away, as app.js draws it.
    await run(`document.querySelector('main').insertAdjacentHTML('afterbegin', '<div class="banner" role="status"><svg class="icon"></svg><span>Not updating. Could not reach Factory. Answering is off until it reconnects; drafts are kept.</span><div class="acts"><button class="btn primary">Retry</button></div></div>')`);
    assert.deepEqual(await brokenWords(), []);
    assert.ok(await run(`[...document.querySelectorAll('.banner')].every((el) => el.scrollWidth <= el.clientWidth)`), 'a banner overflows');
    assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`), 'scrolls sideways');
  }));

  // Content of each view long enough to scroll.
  const long = () => {
    world.analytics = true;
    world.evals = true;
    world.job.pending = waiting(12);
  };

  for (const [width, height] of [[360, 740], [430, 932], [768, 1024]]) {
    it(`sticks each page's filters below the bar at ${width}x${height}`, () => device(width, height, true, async () => {
      long();
      await open();
      for (const [view, row, ready] of [['needs', '.title-row.stick', 'main button.card'], ['jobs', '.filters', 'input[type="search"]'], ['analytics', '.period > .stick', '.period-dates'], ['evals', 'main .stick', '.tabs']]) {
        await go(view);
        await until(() => has(ready), view);
        await run(`document.querySelector('main').style.minHeight = '3000px'; scrollTo(0, 900)`);
        await frames();
        const [bar, stuck] = [await rect('.side'), await rect(`${row}`)];
        assert.ok(Math.abs(stuck.top - bar.bottom) < 1, `${view}: ${stuck.top} under ${bar.bottom}`);
        assert.ok(stuck.height <= 62, `${view}: one row, ${stuck.height}px`);
        assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`), view);
        await run(`document.querySelector('main').style.minHeight = ''; scrollTo(0, 0)`);
      }
    }));
  }

  for (const [width, height] of [[360, 440], [740, 360]]) {
    it(`sticks the filters at the top on a short window ${width}x${height}`, () => device(width, height, true, async () => {
      long(); await open(); await go('jobs'); await until(() => has('input[type="search"]'), 'Jobs');
      await run(`document.querySelector('main').style.minHeight = '3000px'; scrollTo(0, 900)`);
      await frames();
      assert.ok(Math.abs((await rect('.filters')).top) < 1);
      assert.ok((await rect('.side')).bottom <= 0);
    }));
  }
  for (const [width, height, touch] of [[900, 900, false], [1440, 900, false]]) {
    it(`sticks no filters at ${width}x${height}`, () => device(width, height, touch, async () => {
      long();
      await open();
      await go('jobs');
      await until(() => has('input[type="search"]'), 'Jobs');
      assert.equal(await run(`getComputedStyle(document.querySelector('.filters')).position`), 'static');
    }));
  }

  it('gives a phone’s search the width, with icons that keep their names', () => device(360, 740, true, async () => {
    await open();
    await go('jobs');
    await until(() => has('input[type="search"]'), 'Jobs');
    const search = await run(`(() => { const el = document.querySelector('input[type="search"]'); return [el.getAttribute('aria-label'), el.placeholder, el.closest('label'), el.scrollWidth <= el.clientWidth]; })()`);
    assert.deepEqual(search, ['Search title or job name', 'Search jobs', null, true]);
    const buttons = await run(`[...document.querySelectorAll('.filters .btn')].map((el) => [el.textContent.trim(), el.title, el.querySelector('svg').getClientRects().length, el.querySelector('span').getBoundingClientRect().width, el.getAttribute('aria-pressed')])`);
    assert.deepEqual(buttons, [['Show closed', 'Show closed', 1, 1, 'false'], ['List', 'List', 1, 1, 'true'], ['Board', 'Board', 1, 1, 'false']]);
    const [field, row] = [await rect('.filters input'), await rect('.filters')];
    assert.ok(field.width > 150 && row.height <= 62, `${field.width}px of search, ${row.height}px`);
    await click('[data-focus="toggle-closed"]');
    await until(() => has('[data-focus="toggle-closed"][aria-pressed="true"][title="Hide closed"]'), 'pressed');
  }));

  it('leaves a wide window its words, and its search no label', () => device(1440, 900, false, async () => {
    await open();
    await click('[data-nav="jobs"]');
    await until(() => has('input[type="search"]'), 'Jobs');
    assert.equal(await run(`document.querySelector('input[type="search"]').placeholder`), 'Search title or job name');
    assert.ok(!(await has('.filters label')));
    assert.deepEqual(await run(`[...document.querySelectorAll('.filters .btn')].map((el) => [el.innerText.trim(), el.title, el.querySelector('svg').getClientRects().length])`), [['Show closed', '', 0], ['List', '', 0], ['Board', '', 0]]);
  }));

  it('opens a phone on the lists, keeps its own choice, and leaves the saved desktop one', async () => {
    world.preferences = { theme: 'system', view: 'board', showClosed: false, collapsed: [], needsView: 'board' };
    const chosen = () => run(`document.querySelector('[data-layout][aria-pressed="true"]').dataset.layout`);
    await device(390, 844, true, async () => {
      await open();
      assert.equal(await chosen(), 'list');
      assert.ok(!(await has('.board')));
      await go('jobs');
      await until(() => has('input[type="search"]'), 'Jobs');
      assert.equal(await chosen(), 'list');
      // Saving something else leaves the desktop's choice alone.
      await click('[data-focus="toggle-closed"]');
      await until(() => world.saved.length === 1, 'a save');
      assert.deepEqual(world.saved[0], { showClosed: true });
      await click('[data-focus="layout-board"]');
      await until(() => has('.board'), 'the board');
      await until(() => world.saved.length === 2, 'the choice saved');
      assert.deepEqual(world.saved[1], { phoneView: 'board' });
      await open();
      await go('jobs');
      await until(() => has('.board'), 'the phone’s board, remembered');
      await click('[data-focus="layout-list"]');
      await until(() => world.saved.length === 3, 'saved');
    });
    assert.deepEqual([world.preferences.view, world.preferences.phoneView], ['board', 'list']);
    await device(1440, 900, false, async () => {
      await open();
      assert.equal(await chosen(), 'board');
    });
  });

  for (const [width, address] of [[390, '/#abcdefghijklmnopqrstuvwxyz'], [1440, '/#abcdefghijklmnopqrstuvwxyz'], [390, '/panel.html'], [1440, '/panel.html']]) {
    it(`reports an unsaved choice and clears it on success at ${width} in ${address}`, async () => {
      world.preferences = { theme: 'system', view: 'list', showClosed: false, collapsed: [], needsView: 'list' };
      world.refuse.preferences = 'Lock busy <img src=x onerror=alert(1)>.';
      await device(width, 800, width === 390, async () => {
        await visit(address);
        await go('jobs');
        await until(() => has('[data-focus="layout-board"]'), 'view choices');
        await run(`window.prefAnnouncements = 0; new MutationObserver(() => { if (document.querySelector('#said').textContent.includes('wasn’t saved')) window.prefAnnouncements++; }).observe(document.querySelector('#said'), { childList: true, characterData: true, subtree: true });`);
        const before = await run(`JSON.stringify(document.querySelector('main .stick').getBoundingClientRect().toJSON())`);
        await click('[data-focus="layout-board"]');
        await see('[data-pref-error]', /wasn’t saved.*Lock busy <img/);
        assert.equal(await run(`document.querySelector('[data-focus="layout-board"]').getAttribute('aria-pressed')`), 'true');
        assert.equal(await run(`document.querySelector('#said').textContent`), 'Your setting wasn’t saved. Lock busy <img src=x onerror=alert(1)>.');
        assert.equal(await run(`window.prefAnnouncements`), 1);
        assert.equal(await has('[data-pref-error] img'), false);
        assert.equal(await run(`JSON.stringify(document.querySelector('main .stick').getBoundingClientRect().toJSON())`), before);
        world.refuse.preferences = null;
        await click('[data-focus="layout-list"]');
        await until(async () => !(await has('[data-pref-error]')), 'saved message to clear');
      });
    });
  }

  it('does not announce each choice when settings are already unwritable', async () => {
    await device(390, 800, true, async () => {
      await open();
      await go('jobs');
      await click('[data-focus="layout-board"]');
      assert.equal(await has('[data-pref-error]'), false);
      assert.equal(world.saved.length, 0);
    });
  });

  for (const [width, height] of [[390, 844], [740, 360], [1440, 900]]) {
    it(`keeps failed-setting notices away from controls at ${width}x${height}`, async () => {
      world.preferences = { theme: 'system', view: 'list', showClosed: false, collapsed: [], needsView: 'list' };
      world.refuse.preferences = 'The lock is busy.';
      world.evals = true;
      checks.exercise = { status: 'ready', key: true, model: 'm', current: { state: 'running', id: EXERCISE, tier: 2,
        prompt: { id: 'a', name: 'Today', text: 'Add it.' }, startedAt: AT, steps: [], decision: null, finish: false,
        cards: [], chat: { cursor: 0, agent: 'waiting', messages: [] } } };
      const overlaps = () => run(`(() => {
        const notice = document.querySelector('[data-pref-error]');
        if (!notice) return [];
        const a = notice.getBoundingClientRect();
        return [...document.querySelectorAll('button, a, input, textarea, select')].filter(el => !notice.contains(el)).filter(el => {
          const b = el.getBoundingClientRect(), s = getComputedStyle(el);
          return s.visibility !== 'hidden' && s.display !== 'none' && b.width && b.height &&
            a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        }).map(el => el.getAttribute('data-focus') || el.id || el.textContent.trim());
      })()`);
      try {
        await device(width, height, width !== 1440, async () => {
          await open();
          for (const view of ['needs', 'jobs']) {
            await go(view);
            await until(() => has('[data-focus="layout-board"]'), 'view choices');
            await run(`document.querySelector('[data-focus="layout-board"]').focus()`);
            const row = await run(`JSON.stringify(document.querySelector('main .stick').getBoundingClientRect().toJSON())`);
            await click('[data-focus="layout-board"]');
            await see('[data-pref-error]', /wasn’t saved/);
            assert.deepEqual(await overlaps(), [], `${view}: notice overlaps controls`);
            assert.equal(await run(`JSON.stringify(document.querySelector('main .stick').getBoundingClientRect().toJSON())`), row);
            await until(() => has('[data-action="prefs-dismiss"]'), 'Dismiss');
            if (width !== 1440) assert.ok(await run(`document.querySelector('[data-action="prefs-dismiss"]').getBoundingClientRect().height >= 44`));
            await run(`document.querySelector('[data-action="prefs-dismiss"]').focus()`);
            await press1('Enter', 13);
            assert.equal(await has('[data-pref-error]'), false);
            assert.equal(await focusKey(), 'layout-board');
            await click('[data-focus="layout-list"]');
            await see('[data-pref-error]', /wasn’t saved/);
          }
          await go('evals');
          await until(() => has('[data-tab="exercises"]'), 'Exercises');
          await click('[data-tab="exercises"]');
          await until(() => has('#chat-box'), 'exercise chat');
          assert.equal(await has('[data-pref-error]'), false);
          assert.deepEqual(await overlaps(), []);
        });
      } finally { delete checks.exercise; }
    });
  }

  it('does not show a late settings failure after leaving and returning', async () => {
    world.preferences = { theme: 'system', view: 'list', showClosed: false, collapsed: [], needsView: 'list' };
    world.refuse.preferences = 'The lock is busy.';
    world.hold.add('preferences');
    await open();
    await go('jobs');
    await click('[data-focus="layout-board"]');
    await until(() => world.held.length === 1, 'the held settings save');
    await go('needs');
    await go('jobs');
    release('preferences');
    await wait(100);
    assert.equal(await has('[data-pref-error]'), false);
    assert.doesNotMatch(await text('#said'), /wasn’t saved/);
  });

  it('wraps a long older job name without widening the notice on a phone', async () => {
    const id = 'x'.repeat(64);
    world.unadopted = [{ id, toolkit7: false }];
    await device(320, 740, false, async () => {
      await visit('/panel.html');
      await go('jobs');
      await see('main .notice', /From an older version/);
      assert.equal(await text('main .notice code'), id);
      assert.ok(await run('document.documentElement.scrollWidth <= innerWidth'));
    });
  });

  for (const kind of ['unpublished', 'blocked', 'saved', 'followup', 'file', 'older']) {
    it(`confirms the ${kind} text before sending it from the panel`, async () => {
      Object.assign(world.job, { pending: [], history: [], blocked: [] });
      let id;
      if (kind === 'unpublished') {
        world.job.blocked = [{ decisionID: '', kind: 'spec_confirmation', reason: 'not_published', repair: 'Publish spec_confirmation for job.' }];
        id = 'copy-tell-job-unpublished';
      } else if (kind === 'blocked') {
        world.job.blocked = [{ decisionID: 'd1', kind: 'question', reason: 'changed_subject', repair: 'Restore <img src=x onerror=alert(1)> plan.md.',
          notice: { digest: 'sha256:b', status: 'not_sent', deliverable: false } }];
        id = 'copy-tell-d1';
      } else if (kind === 'saved') {
        world.job.delivery = { receiver: 'none' };
        world.job.history = [{ ...answered('d1', ['one']), delivery: 'saved' }];
        id = 'copy-resume';
      } else if (kind === 'followup') {
        world.job.merged = true;
        world.job.stage = 'merged';
        world.job.history = [{ ...answered('d1', ['changes']), kind: 'acceptance', feedback: 'Fix the edge case.', delivery: 'saved' }];
        id = 'copy-followup';
      } else if (kind === 'older') {
        world.unadopted = [{ id: 'old-job', toolkit7: false }];
        id = 'copy-ask-older';
      } else {
        world.unadopted = [{ id: 'file-job', toolkit7: true }];
        id = 'copy-adopt-file-job';
      }
      await device(390, 844, true, async () => {
        await visit('/panel.html');
        if (kind === 'file' || kind === 'older') await go('jobs');
        else {
          await go('jobs');
          if (kind === 'followup') await click('[data-focus="toggle-closed"]');
          await click('main button.card');
          await until(() => has('#panel:not([hidden])'), 'job details');
        }
        const source = `#${id}`;
        await until(() => has(source), 'the text');
        const expected = await run(`document.querySelector(${JSON.stringify(source)}).textContent`);
        const action = `[data-send-text="${id}"]`;
        await until(() => has(action), 'Send to chat');
        assert.ok(await run('document.documentElement.scrollWidth <= innerWidth'), 'no sideways scroll on a phone');
        assert.ok(await run(`document.querySelector(${JSON.stringify(action)}).classList.contains('primary')`));
        assert.equal(await has(`[data-copy="${id}"]`), false);
        await run(`document.querySelector(${JSON.stringify(action)}).focus()`);
        await press1('Enter', 13);
        await until(() => has('#cleanup[open]'), 'confirmation');
        await until(async () => (await text('#cleanup .dialog-status')).includes('Tidy the docs'), 'target chat');
        assert.equal(await run(`document.querySelector('#cleanup pre').textContent`), expected);
        assert.equal(await has('#cleanup img'), false);
        assert.equal(await has('#cleanup [data-focus="copy"]:not([hidden])'), false);
        assert.equal(await run('window.chat.sends.length'), 0);
        await click('#cleanup [data-focus="cancel"]');
        assert.equal(await run('window.chat.sends.length'), 0);
        await click(action);
        await until(async () => (await run(`document.querySelector('#cleanup [data-focus="run"]')?.getAttribute('aria-disabled')`)) === null, 'ready');
        await run(`window.chat.result = 'failed'`);
        await click('#cleanup [data-focus="run"]');
        await see('#cleanup .dialog-error', /couldn’t send/i);
        assert.equal(await run(`document.querySelector('#cleanup pre').textContent`), expected);
        assert.ok(await has('#cleanup [data-focus="copy"]:not([hidden])'));
        await run(`window.chat.result = 'sent'; window.chat.wait = 100; const b = document.querySelector('#cleanup [data-focus="run"]'); b.click(); b.click();`);
        await until(async () => !(await has('#cleanup[open]')), 'sent');
        assert.deepEqual(await run('window.chat.sends'), [{ text: expected, send: true }, { text: expected, send: true }]);
        await visit('/#abcdefghijklmnopqrstuvwxyz');
        await go('jobs');
        if (kind === 'followup') await click('[data-focus="toggle-closed"]');
        if (kind !== 'file' && kind !== 'older') {
          await click('main button.card');
          await until(() => has('#panel:not([hidden])'), 'browser job details');
        }
        await until(() => has(`[data-copy="${id}"]`), 'the browser keeps Copy');
        assert.equal(await has(action), false);
      });
    });
  }

  it('keeps Copy when the panel has no open chat and Send response for a connected agent', async () => {
    Object.assign(world.job, { pending: [], blocked: [
      { decisionID: 'd1', kind: 'question', reason: 'changed_subject', repair: 'Restore plan.',
        notice: { digest: 'sha256:a', status: 'not_sent', deliverable: false } },
      { decisionID: 'd2', kind: 'question', reason: 'changed_subject', repair: 'Restore spec.',
        notice: { digest: 'sha256:b', status: 'not_sent', deliverable: true } },
    ] });
    await visit('/panel.html');
    await until(() => has('[data-send-text="copy-tell-d1"]'), 'Send to chat');
    assert.ok(await has('[data-repair="d2"]'));
    await run('window.chat.talk(null)');
    await until(() => has('[data-copy="copy-tell-d1"]'), 'Copy without a chat');
    assert.ok(await has('[data-repair="d2"]'));
    await run(`window.chat.folder = '/b'; window.chat.talk({ id: 's9', title: 'Other project', busy: false })`);
    await wait(100);
    assert.ok(await has('[data-copy="copy-tell-d1"]'), 'a chat in another project is not offered');
    assert.equal(await run('window.chat.sends.length'), 0);
  });

  for (const type of ['recovery', 'evals']) {
    it(`shows the new destination separately before retrying ${type}`, async () => {
      const before = checks.setup.gaps[0].prompt;
      checks.setup.gaps[0].prompt = ' \nFix the setup.\n  ';
      world.evals = true;
      Object.assign(world.job, { pending: [], blocked: [{ decisionID: '', kind: 'spec_confirmation', reason: 'not_published', repair: ' \nPublish it.\n ' }] });
      try {
        await visit('/panel.html');
        if (type === 'evals') {
          await go('evals');
          await until(() => has('[data-fix="g"]'), 'fix');
          await click('[data-fix="g"]');
        } else {
          await until(() => has('[data-send-text="copy-tell-job-unpublished"]'), 'recovery');
          await click('[data-send-text="copy-tell-job-unpublished"]');
        }
        await until(() => has('#cleanup[open]'), 'confirmation');
        await see('#cleanup .dialog-destination', /Tidy the docs/);
        const expected = type === 'evals' ? 'Fix the setup.' : 'Publish it.';
        assert.equal(await run(`document.querySelector('#cleanup pre').textContent`), expected);
        await run(`window.destinationChanges = 0; new MutationObserver(() => { if (document.querySelector('#cleanup .dialog-destination')?.textContent.includes('Second chat')) window.destinationChanges++; }).observe(document.querySelector('#cleanup .dialog-destination'), {subtree:true, childList:true, characterData:true}); window.chat.lookupWait = 150`);
        await click('#cleanup [data-focus="run"]');
        await run(`window.chat.talk({id:'s9', title:'Second chat', busy:false})`);
        await see('#cleanup .dialog-error', /destination|chat changed/i);
        await see('#cleanup .dialog-destination', /Second chat/);
        assert.equal(await run('window.chat.sends.length'), 0);
        assert.equal(await run('window.destinationChanges'), 1);
        assert.equal(await run(`document.querySelector('#cleanup [data-focus="run"]').getAttribute('aria-disabled')`), null);
        await click('#cleanup [data-focus="run"]');
        await run(`window.chat.talk({id:'s1', title:'Tidy the docs', busy:false})`);
        await see('#cleanup .dialog-destination', /Tidy the docs/);
        await until(async () => (await run(`document.querySelector('#cleanup [data-focus="run"]').getAttribute('aria-disabled')`)) === null, 'the named chat');
        assert.equal(await run('window.chat.sends.length'), 0);
        await run('window.chat.lookupWait = 0');
        await click('#cleanup [data-focus="run"]');
        await until(async () => !(await has('#cleanup[open]')), 'sent to shown chat');
        assert.deepEqual(await run('window.chat.sends'), [{ text: expected, send: true }]);
      } finally { checks.setup.gaps[0].prompt = before; }
    });
  }

  it('offers Copy rather than sending to a chat without a name', async () => {
    await withGap('Fix it.', async () => {
      await openFixes('/panel.html');
      await click('[data-fix="g"]');
      await see('#cleanup .dialog-destination', /Tidy the docs/);
      await run(`window.chat.talk({id:'s9', title:'s9', busy:false})`);
      await see('#cleanup .dialog-destination', /name|named/i);
      assert.equal(await off(), 'true');
      assert.ok(await has('#cleanup [data-focus="copy"]:not([hidden])'));
      await click('#cleanup [data-focus="run"]');
      assert.equal(await run('window.chat.sends.length'), 0);
    });
  });

  it('shows an empty trimmed prompt and never sends it', async () => {
    await withGap(' \n  ', async () => {
      await openFixes('/panel.html');
      await click('[data-fix="g"]');
      await see('#cleanup .dialog-error', /no text to send/i);
      assert.equal(await run(`document.querySelector('#cleanup pre').textContent`), '');
      assert.equal(await off(), 'true');
      await click('#cleanup [data-focus="run"]');
      assert.equal(await run('window.chat.sends.length'), 0);
    });
  });

  it('keeps the Actions arrow centred at its original width', () => device(1440, 900, false, async () => {
    await open();
    await go('jobs');
    const size = await run(`(() => { const el = document.querySelector('.split-more'); return [el.getBoundingClientRect().width, el.querySelectorAll('span').length]; })()`);
    assert.ok(Math.abs(size[0] - 30) < 1, `${size[0]}px`);
    assert.equal(size[1], 0);
  }));

  it('shows job stats as readable rows and stage chips at every width and in both themes', async () => {
    Object.assign(world.job, {
      stage: 'build', stageSince: AT, stageSeconds: { build: 3600, 'awaiting-plan': 600, 'needs-human': 900, review: 120 },
      parent: { kind: 'epic', title: 'LongParentTitle'.repeat(18), ref: 'P-1', url: 'https://tracker.example/1' },
      followsUp: 'other', abandonReason: 'LongReason'.repeat(30),
    });
    world.extraJobs = [{ ...world.job, id: 'other', feature: 'Other', blocked: [], pending: [], history: [] }];
    for (const width of [320, 360, 443, 1440]) await device(width, 844, width < 800, async () => {
      await open();
      await click('main button.card');
      await until(() => has('#panel .job-stats'), 'job stats');
      const details = await run(`(() => {
        const list = document.querySelector('#panel .job-stats');
        const chips = [...list.querySelectorAll('.stage-times .chip')].map(el => [el.dataset.tone, el.textContent.trim()]);
        const buttons = ['source-parent', 'follow-up'].map(key => { const r = list.querySelector('[data-focus="' + key + '"]').getBoundingClientRect(); return [r.width, r.height]; });
        const rows = [...list.children].every(row => Math.abs(row.getBoundingClientRect().width - list.getBoundingClientRect().width) < 1 && getComputedStyle(row.querySelector('dd')).textAlign === 'right');
        const last = list.lastElementChild;
        const stacked = last.querySelector('dd').getBoundingClientRect().top >= last.querySelector('dt').getBoundingClientRect().bottom;
        return { chips, buttons, rows, stacked, wide: list.scrollWidth > list.clientWidth || document.documentElement.scrollWidth > innerWidth };
      })()`);
      assert.deepEqual(details.chips.map(([tone]) => tone), ['info', 'need', 'bad', 'info']);
      assert.match(details.chips[0][1], /^Building 60 min before, again since /);
      assert.match(details.chips[1][1], /^Plan ready 10 min/);
      assert.match(details.chips[2][1], /^Stopped 15 min/);
      assert.match(details.chips[3][1], /^Reviewing 2 min/);
      assert.ok(details.rows && details.stacked, `${width}: rows and stacked stage times`);
      assert.equal(details.wide, false, `${width}: horizontal overflow`);
      if (width < 800) assert.ok(details.buttons.every(([w, h]) => w >= 44 && h >= 44), `${width}: touch targets`);
      for (const theme of ['light', 'dark']) {
        await run(`document.documentElement.dataset.theme = '${theme}'`);
        const ratios = await run(`(() => {
          const canvas = document.createElement('canvas').getContext('2d');
          const rgba = c => { canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = c; canvas.fillRect(0, 0, 1, 1); return [...canvas.getImageData(0, 0, 1, 1).data]; };
          const light = rgb => rgb.slice(0,3).map(v => v/255).map(v => v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4).reduce((s,v,i) => s+v*[.2126,.7152,.0722][i],0);
          return [...document.querySelectorAll('#panel .stage-times .chip')].map(el => { const s=getComputedStyle(el); const [a,b]=[light(rgba(s.color)),light(rgba(s.backgroundColor))].sort((x,y)=>y-x); return (a+.05)/(b+.05); });
        })()`);
        assert.ok(ratios.every((ratio) => ratio >= 4.5), `${width} ${theme}: ${ratios}`);
      }
    });
  });

  for (const width of [443, 1440]) {
    it(`keeps outcome actions in one row at ${width}px`, async () => {
      world.job.pending = [];
      world.job.delivery = { receiver: 'none' };
      world.job.history = [{ ...answered('d1', ['one']), delivery: 'saved' }];
      world.extraJobs = [{ ...world.job, id: 'other', feature: 'Other', history: [], pending: [question('d2', 'Other question?')] }];
      await device(width, 900, width < 800, async () => {
        await visit('/panel.html');
        await go('jobs');
        await click('main [data-open="job"]');
        await until(() => has('#panel [data-focus="next"]'), 'next decision');
        const geometry = await run(`(() => { const next = document.querySelector('#panel [data-focus="next"]'); const send = document.querySelector('#panel [data-send-text="copy-resume"]'); const a = send.getBoundingClientRect(), b = next.getBoundingClientRect(); return {same: send.parentElement === next.parentElement, a: a.top, b: b.top}; })()`);
        assert.ok(geometry.same && Math.abs(geometry.a - geometry.b) < 1, JSON.stringify(geometry));
      });
    });
  }

  it('keeps one readable primary action per group across screens and themes', async () => {
    world.evals = true;
    world.job.pending = [];
    world.job.delivery = { receiver: 'none' };
    world.job.history = [{ ...answered('d1', ['one']), delivery: 'saved' }];
    world.extraJobs = [{ ...world.job, id: 'other', feature: 'Other', history: [], pending: [question('d2', 'Other question?')] }];
    const checkGroups = () => run(`(() => [...document.querySelectorAll('.acts, .dialog-actions, .split')]
      .filter(group => group.getClientRects().length).map(group => {
        const buttons = [...group.querySelectorAll(':scope > .btn.primary:not([hidden])')];
        return [group.className, group.classList.contains('split') && buttons.length === 2 ? 1 : buttons.length];
      }).filter(([, count]) => count > 1))()`);
    const ratios = () => run(`(() => {
      const ctx = document.createElement('canvas').getContext('2d', {willReadFrequently:true});
      const rgba = (color) => { ctx.clearRect(0,0,1,1); ctx.fillStyle=color; ctx.fillRect(0,0,1,1); return [...ctx.getImageData(0,0,1,1).data]; };
      const light = rgb => rgb.slice(0,3).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0);
      const background = el => { const layers=[]; for(let at=el;at;at=at.parentElement) layers.unshift(getComputedStyle(at).backgroundColor); ctx.clearRect(0,0,1,1); for(const c of layers){ctx.fillStyle=c;ctx.fillRect(0,0,1,1);} return [...ctx.getImageData(0,0,1,1).data]; };
      return [...document.querySelectorAll('.btn.primary:not([hidden]):not([aria-disabled="true"]):not(:disabled)')].filter(el=>el.getClientRects().length).map(el => {
        const [a,b]=[light(rgba(getComputedStyle(el).color)),light(background(el))].sort((x,y)=>y-x);
        return [el.textContent.trim() || el.getAttribute('aria-label'), (a+.05)/(b+.05)];
      });
    })()`);
    try {
      for (const address of ['/#abcdefghijklmnopqrstuvwxyz', '/panel.html']) {
        await visit(address);
        await go('jobs');
        assert.equal(await run(`document.querySelectorAll('.side .brand').length`), 0);
        assert.equal(await run(`document.querySelectorAll('.split > .btn.primary').length`), 2);
        await click('main [data-open="job"]');
        await until(() => has('#panel [data-focus="next"]'), 'next decision');
        assert.ok(await run(`document.querySelector('#panel [data-focus="next"]').classList.contains('primary')`));
        assert.equal(await run(`document.querySelector('#panel [data-focus="copy-resume"]').classList.contains('primary')`), false);
        for (const theme of ['light', 'dark', 'forced']) {
          await send('Emulation.setEmulatedMedia', { features: theme === 'forced' ? [{ name: 'forced-colors', value: 'active' }] : [] });
          await run(`document.documentElement.dataset.theme = '${theme === 'forced' ? 'light' : theme}'`);
          assert.deepEqual(await checkGroups(), [], `${address} ${theme}`);
          const seen = await ratios();
          assert.ok(seen.every(([, ratio]) => ratio >= 4.5), `${address} ${theme}: ${JSON.stringify(seen)}`);
        }
        await send('Emulation.setEmulatedMedia', { features: [] });
        await click('#panel [data-action="close"]');
        await go('needs');
        assert.deepEqual(await checkGroups(), []);
        await go('evals');
        await until(() => has('[data-fix="g"]'), 'fix');
        assert.ok(await run(`document.querySelector('[data-fix="g"]').classList.contains('primary')`));
        await click('[data-fix="g"]');
        await until(() => has('#cleanup[open]'), 'fix dialog');
        assert.deepEqual(await checkGroups(), []);
        await click('#cleanup [data-focus="cancel"]');
      }
    } finally {
      await send('Emulation.setEmulatedMedia', { features: [] });
      await run(`delete document.documentElement.dataset.theme`);
    }
  });
});
