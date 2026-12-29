'use strict';

require('./helpers/tmp-clean.js');
// The document viewer and preview shell, against hostile files. The DOM tests drive an installed Chrome or
// Chromium (set CHROME to choose one) with Node's WebSocket (Node 22+); without both they are skipped.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const WEB = path.join(__dirname, '..', 'internal', 'factoryui', 'web');
const ICONS = "export const icon = (name) => `<svg data-icon=\"${name}\"></svg>`;";
const CHROME = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe']
  .find((file) => file && fs.existsSync(file));
const SKIP = !CHROME ? 'no Chrome or Chromium installed' : typeof WebSocket !== 'function' ? 'needs Node 22+ (WebSocket)' : false;

const scratch = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));

describe('viewer without a DOM', () => {
  let dir;
  let viewer;
  before(async () => {
    dir = scratch('factory-ui-viewer-');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    for (const name of ['viewer.js', 'diagram.js', 'diagram-frame.js']) fs.copyFileSync(path.join(WEB, 'app', name), path.join(dir, name));
    fs.writeFileSync(path.join(dir, 'icons.js'), ICONS);
    viewer = await import(pathToFileURL(path.join(dir, 'viewer.js')).href);
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('names every invisible character', () => {
    assert.equal(viewer.reveal('a\u200Bb\u202Ec\uFEFFd\u0000e\rf\u{E0041}g\u3164'),
      'a⟨U+200B⟩b⟨U+202E⟩c⟨U+FEFF⟩d⟨U+0000⟩e⟨U+000D⟩f⟨U+E0041⟩g⟨U+3164⟩');
    assert.equal(viewer.reveal('tab\tline\n⚠\uFE0F é'), 'tab\tline\n⚠\uFE0F é');
  });

  it('accepts only bounded PNG and JPEG bytes', () => {
    const png = (w, h) => {
      const b = Buffer.alloc(33);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]).copy(b);
      b.write('IHDR', 12);
      b.writeUInt32BE(w, 16);
      b.writeUInt32BE(h, 20);
      return b;
    };
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 2, 0, 3, 1, 1, 0x11, 0, 0xff, 0xd9, 0, 0]);
    assert.deepEqual(viewer.imageInfo(png(2, 3)), { type: 'image/png', width: 2, height: 3 });
    assert.deepEqual(viewer.imageInfo(jpeg), { type: 'image/jpeg', height: 2, width: 3 });
    for (const bad of [png(0, 1), png(9000, 1), png(8000, 8000), Buffer.from('<svg onload=alert(1)></svg>      '),
      Buffer.from('GIF89a'.padEnd(40)), Buffer.alloc(0), Buffer.concat([png(1, 1), Buffer.alloc(4 * 1024 * 1024)])]) {
      assert.equal(viewer.imageInfo(bad), null);
    }
  });
});

// The headers the real server sends, read from its source so they cannot drift apart.
const served = (name) => {
  const source = fs.readFileSync(path.join(WEB, '..', 'embed.go'), 'utf8');
  const found = new RegExp(`\\b${name}\\s*=\\s*("[^"\\n]*"(?:\\s*\\+\\s*"[^"\\n]*")*)`).exec(source);
  assert.ok(found, `${name} in embed.go`);
  return [...found[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]).join('');
};
const APP_CSP = served('appPolicy');
const SHELL_CSP = served('previewPolicy');
// What OpenChamber 2.12.1 puts on a panel (guestFramePolicy in its SDK).
const hostCSP = (origin) => {
  const local = `'self' ${origin} data: blob:`;
  return `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${local}; style-src 'unsafe-inline' ${local}; img-src ${local}; frame-src ${local}; connect-src ${origin}; object-src 'none'; form-action 'none'`;
};

describe('viewer in a browser', { skip: SKIP }, () => {
  let dir;
  let app;
  let evil;
  let chrome;
  let socket;
  let origin;
  let remote;
  const remoteHits = [];
  const violations = [];
  const pending = new Map();
  let sequence = 0;

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    sequence += 1;
    pending.set(sequence, { resolve, reject });
    socket.send(JSON.stringify({ id: sequence, method, params }));
  });
  async function evaluate(fn, ...args) {
    const reply = await send('Runtime.evaluate', {
      expression: `(async () => { const V = await import('/app/viewer.js'); return (${fn})(V, ...${JSON.stringify(args)}); })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  }
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function until(check, label) {
    for (let i = 0; i < 100; i += 1) {
      const value = await check().catch(() => null);
      if (value) return value;
      await wait(50);
    }
    throw new Error(`timed out: ${label}`);
  }
  async function visit(route) {
    await send('Page.navigate', { url: origin + route });
    await until(async () => (await send('Runtime.evaluate', { expression: `location.pathname === '${route}' && document.readyState === 'complete'`, returnByValue: true })).result.value, route);
  }
  // Every document on the page, including sandboxed frames: their text and whether any script element exists.
  async function frames() {
    const { documents, strings } = await send('DOMSnapshot.captureSnapshot', { computedStyles: ['color'] });
    return documents.map((d) => ({
      url: strings[d.documentURL] ?? '',
      text: d.nodes.nodeValue.map((i) => strings[i] ?? '').join(' '),
      tags: d.nodes.nodeName.map((i) => strings[i]),
      images: d.layout.nodeIndex.flatMap((n, i) => (strings[d.nodes.nodeName[n]] === 'IMG' ? [d.layout.bounds[i].slice(2).map(Math.round)] : [])),
      colors: d.layout.styles.map((s) => strings[s[0]]),
    }));
  }

  before(async () => {
    dir = scratch('factory-ui-chrome-');
    evil = http.createServer((req, res) => { remoteHits.push(req.url); res.end(); });
    await new Promise((resolve) => evil.listen(0, '127.0.0.1', resolve));
    remote = `http://127.0.0.1:${evil.address().port}`;
    app = http.createServer((req, res) => {
      const reply = (type, body, csp) => {
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Access-Control-Allow-Origin': '*', ...(csp ? { 'Content-Security-Policy': csp } : {}) });
        res.end(body);
      };
      const web = (name) => fs.readFileSync(path.join(WEB, name));
      if (req.url === '/') return reply('text/html', '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><body></body>', APP_CSP);
      if (req.url === '/app.css') return reply('text/css', web('app.css'));
      if (/^\/app\/(viewer|diagram|diagram-frame)\.js$/.test(req.url)) return reply('text/javascript', web(req.url.slice(1)));
      // The frame the engine builds from diagram-frame.js, and the library it is handed.
      if (req.url === '/diagram.html') {
        const script = web('app/diagram-frame.js').toString().replace('export function', 'function');
        return reply('text/html', `<!doctype html><meta charset="utf-8"><body><script>${script}diagramFrame();</script>`,
          "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'");
      }
      if (req.url === '/vendor/mermaid.tiny.js.gz') return reply('application/gzip', web('vendor/mermaid.tiny.js.gz'));
      if (req.url === '/fonts/inter.woff2') return reply('font/woff2', web('fonts/inter.woff2'));
      if (req.url === '/app/icons.js') return reply('text/javascript', ICONS);
      if (req.url === '/preview.html') return reply('text/html', web('preview.html'), SHELL_CSP);
      if (req.url === '/preview.js') return reply('text/javascript', web('preview.js'));
      if (req.url === '/panel') return reply('text/html', '<!doctype html><iframe sandbox="allow-scripts" src="/frame" style="width:600px;height:600px"></iframe>');
      if (req.url === '/frame') return reply('text/html', '<!doctype html><body><script type="module" src="/frame.js"></script></body>', hostCSP(origin));
      if (req.url === '/frame.js') {
        return reply('text/javascript', `import { documentView } from '/app/viewer.js';
          const view = documentView({ kind: 'html', title: 'Mock', body: '<style>p{color:rgb(1,2,3)}</style><p>inside the panel</p><script>parent.postMessage(1,"*")</' + 'script>' });
          document.body.append(view.body);`);
      }
      res.writeHead(404);
      return res.end();
    });
    await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${app.address().port}`;

    chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run',
      '--no-default-browser-check', '--disable-gpu', '--disable-background-networking', '--disable-component-update',
      '--disable-sync', '--disable-features=IsolateSandboxedIframes', 'about:blank'], { stdio: 'ignore' });
    const portFile = path.join(dir, 'DevToolsActivePort');
    const port = await until(async () => fs.readFileSync(portFile, 'utf8').split('\n')[0], 'Chrome start');
    const page = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'), 'page');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const logged = message.method === 'Log.entryAdded' ? message.params.entry : null;
      if (logged && /Content Security Policy/i.test(logged.text)) violations.push(`${logged.url ?? ''}:${logged.lineNumber ?? ''} ${logged.text.slice(0, 120)}`);
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result);
    };
    await send('Log.enable');
    await visit('/');
  });

  after(async () => {
    socket?.close();
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
      const gone = new Promise((resolve) => chrome.once('exit', resolve));
      chrome.kill();
      await gone;
    }
    for (const server of [app, evil]) { server?.closeAllConnections(); server?.close(); }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // Renders Markdown and describes the result.
  const render = (source) => evaluate((V, text) => {
    const box = document.createElement('div');
    box.append(V.markdown(text));
    document.body.replaceChildren(box);
    const all = [...box.querySelectorAll('*')];
    return {
      text: box.textContent,
      tags: [...new Set(all.map((n) => n.localName))].sort(),
      attrs: [...new Set(all.flatMap((n) => [...n.attributes].map((a) => a.name)))].sort(),
      outline: all.map((n) => n.localName),
      pick: Object.fromEntries(['h3', 'h4', 'h6', 'code', 'strong', 'th', 'td', 'li', 'pre', 'p', '.doc-comment', '.doc-dest', '.doc-link', '.doc-label']
        .map((s) => [s, [...box.querySelectorAll(s)].map((n) => n.textContent)])),
      values: [...box.querySelectorAll('ol > li')].map((n) => n.value),
    };
  }, source);

  it('formats every supported construct and keeps hidden parts visible', async () => {
    const out = await render([
      '---', 'owner: <b>x</b>', '---',
      '# One', '## Two', '###### Six',
      'A **bold** word, `a <!-- not a comment --> span` and `` with ` tick ``.',
      'Before <!-- inline secret --> after.',
      '<!--', '# not a heading', '', 'multi-line secret', '--> trailing words',
      '[label](https://example.com/a_(b) "A title") ![alt text](../x.png "img title")',
      '[![badge](b.png)](https://example.com/badge)',
      '[ref]: https://example.com/ref "Ref title"',
      '- [x] done', '- [ ] todo', '  - nested', '    continued', '',
      '3. third', '7. seventh', '',
      '| h1 | h2 |', '|---|:--:|', '| a \\| b | c |', '| d | last without pipe', '',
      '```js title="x"', '<script>window.pwned = 1</script>', '```',
      '~~~~', '~~~', 'still code', '~~~~',
      '```', 'never closed <!-- in code -->',
    ].join('\n'));
    assert.deepEqual(out.pick.h3, ['One']);
    assert.deepEqual(out.pick.h4, ['Two']);
    assert.deepEqual(out.pick.h6, ['Six']);
    assert.deepEqual(out.pick.strong.slice(0, 1), ['bold']);
    assert.deepEqual(out.pick.code, ['a <!-- not a comment --> span', ' with ` tick ']);
    assert.deepEqual(out.pick['.doc-comment'], ['Hidden comment:  inline secret ', 'Hidden comment in the file: # not a heading\n\nmulti-line secret']);
    assert.ok(out.text.includes('trailing words'));
    assert.deepEqual(out.pick['.doc-link'], ['label', 'Image “badge”, not loaded (points to b.png)']);
    assert.ok(out.pick['.doc-dest'].includes('(goes to https://example.com/a_(b) "A title")'));
    assert.ok(out.pick['.doc-dest'].includes('Image “alt text”, not loaded (points to ../x.png "img title")'));
    assert.ok(out.pick['.doc-dest'].includes('(goes to https://example.com/badge)'));
    assert.ok(out.pick['.doc-dest'].includes('Link definition: [ref]: https://example.com/ref "Ref title"'));
    assert.ok(out.pick.li[0].startsWith('☑ Done: done'));
    assert.ok(out.pick.li[1].includes('nestedcontinued'));
    assert.deepEqual(out.values, [3, 7]);
    assert.deepEqual(out.pick.th, ['h1', 'h2']);
    assert.deepEqual(out.pick.td, ['a | b', 'c', 'd', 'last without pipe']);
    assert.deepEqual(out.pick.pre, ['owner: <b>x</b>', '<script>window.pwned = 1</script>', '~~~\nstill code', 'never closed <!-- in code -->']);
    assert.deepEqual(out.pick['.doc-label'], ['Front matter', 'Code block, marked “js title="x"”', 'Code block', 'Code block, never closed']);
    assert.ok(!out.tags.some((t) => ['a', 'img', 'script', 'iframe', 'b'].includes(t)));
    assert.deepEqual(out.attrs, ['class', 'tabindex', 'value']);
  });

  it('shows unsupported syntax and raw HTML as written', async () => {
    const lines = [
      'Setext title', '=====', '*italic* _under_score_ ~~struck~~', '> quoted', '    indented code', '***',
      '<https://example.com/auto> www.example.com', '[text][ref] and a footnote[^1]', '&amp; &lt; &#x41;',
      '<span hidden>Old draft</span><img src=x onerror="window.pwned=1">', '<script>window.pwned = 1</script>',
      '<a href="javascript:window.pwned=1">go</a>', 'a | b', '--- | ---', '| no divider |', '<!DOCTYPE html>', '```a``` inline',
    ];
    const out = await render(lines.join('\n'));
    const collapsed = out.text.replace(/\s+/g, '');
    for (const line of lines.filter((l) => !l.startsWith('```'))) assert.ok(collapsed.includes(line.replace(/\s+/g, '')), line);
    assert.ok(out.text.includes('inline'));
    assert.deepEqual(out.tags.filter((t) => !['p', 'br', 'code'].includes(t)), []);
    assert.equal(await evaluate(() => window.pwned ?? null), null);
  });

  it('keeps an unclosed comment and unclosed markers visible', async () => {
    const out = await render('start\n<!-- never closed\nsecond **open [half]( ![no');
    for (const word of ['start', 'never closed', 'second **open [half]( ![no']) assert.ok(out.text.includes(word), word);
  });

  it('labels bidirectional and zero-width characters in every view', async () => {
    const source = '---\na: \u200b\n---\n# T\u202e\n`c\u2066` [l](u\u200f) <!-- \ufeff -->\n```i\u200d\nx\u2063\n```';
    const text = (await render(source)).text;
    for (const code of ['200B', '202E', '2066', '200F', 'FEFF', '200D', '2063']) assert.ok(text.includes(`⟨U+${code}⟩`), code);
    assert.ok(!/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(text));
    const raw = await evaluate((V, body) => {
      const views = [['md', 'raw'], ['html', 'source'], ['log', null], ['json', null], ['patch', null], ['text', null]]
        .map(([kind, view]) => V.documentView({ kind, title: 't', file: 'f\u202e.x', body }, view).body.textContent);
      return views;
    }, source);
    for (const text_ of raw) assert.ok(text_.includes('⟨U+202E⟩') && !text_.includes('\u202e'));
  });

  it('stays fast on long lines that end badly and on unclosed CSS', { timeout: 60000 }, async () => {
    const ms = await evaluate((V) => {
      const n = 60000;
      const took = (fn) => { const at = performance.now(); fn(); return Math.round(performance.now() - at); };
      return [
        `# ${' '.repeat(n)}\rx`, `- ${' '.repeat(n)}\rx`, `- [x] ${' '.repeat(n)}\rx`, `${'~'.repeat(n)}\rx`,
      ].map((line) => took(() => V.markdown(line))).concat(took(() => V.sanitise(`<style>${'url('.repeat(n)}</style>`)));
    });
    assert.ok(ms.every((t) => t < 500), ms.join(' '));
  });

  it('lays out very long invisible lines as preformatted text', { timeout: 120000 }, async () => {
    const results = await evaluate((V) => {
      const line = '\u200b'.repeat(100000);
      const inputs = [line, `# ${line}`, `- ${line}`, `| ${line} |\n|---|`, '```\n' + line + '\n```'];
      return [...inputs.map((text) => ['md', 'formatted', text]), ['md', 'raw', line]].map(([kind, mode, body]) => {
        const start = performance.now();
        const box = document.createElement('div');
        box.className = 'prose';
        box.append(V.documentView({ kind, file: 'test.md', body }, mode).body);
        document.body.replaceChildren(box);
        box.getBoundingClientRect();
        const pre = box.querySelector('pre');
        return { ms: performance.now() - start, pre: !!pre, text: box.textContent.includes(V.reveal(line)) };
      });
    });
    for (const result of results) {
      assert.ok(result.pre && result.text, JSON.stringify(result));
      assert.ok(result.ms < 2000, JSON.stringify(result));
    }
  });

  it('contains and labels sideways scrolling in every document context', { timeout: 120000 }, async () => {
    const results = [];
    for (const viewport of [480, 1440]) {
      await send('Emulation.setDeviceMetricsOverride', { width: viewport, height: 900, deviceScaleFactor: 1, mobile: false });
      results.push(...await evaluate((V, width) => {
      const long = 'x'.repeat(10001) + 'END';
      const cases = [
        ['paragraph', long], ['heading', '# ' + long], ['list', '- ' + long],
        ['quote', '> ' + long], ['table', '| ' + long + ' |\n|---|\n| cell |'],
        ['code', '```\n' + long + '\n```'], ['raw', long],
      ];
      return cases.map(([name, text]) => {
        const container = document.createElement('div');
        container.className = 'doc-main';
        container.style.width = width + 'px';
        container.append(V.documentView({ kind: 'md', file: 'x.md', body: 'short paragraph\n\n' + text }, name === 'raw' ? 'raw' : 'formatted').body);
        document.body.replaceChildren(container);
        const pre = container.querySelector('pre');
        const before = pre.scrollWidth;
        pre.scrollLeft = before;
        return { name, width, documentWidth: container.scrollWidth,
          paragraphs: [...container.querySelectorAll('.prose > p')].map((p) => p.getBoundingClientRect().width),
          preWidth: pre.clientWidth, scrollWidth: before, scrolled: pre.scrollLeft + pre.clientWidth >= before - 1 && pre.textContent.endsWith('END'),
          focusable: pre.tabIndex === 0,
          note: container.textContent.includes('This line is very long. Scroll sideways to read all of it.') };
      });
      }, viewport));
    }
    for (const result of results) {
      assert.ok(result.documentWidth <= result.width + 1 && result.paragraphs.every((w) => w <= result.width + 1), JSON.stringify(result));
      assert.ok(result.scrollWidth > result.preWidth && result.scrolled && result.focusable && result.note, JSON.stringify(result));
    }
    await evaluate(() => { const pre = document.querySelector('pre'); pre.scrollLeft = 0; pre.focus(); });
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await wait(200);
    const focused = await evaluate(() => ({ focused: document.activeElement === document.querySelector('pre'), left: document.querySelector('pre').scrollLeft }));
    assert.ok(focused.focused && focused.left > 0, JSON.stringify(focused));
    await send('Emulation.clearDeviceMetricsOverride');
  });

  it('bounds formatted content before layout and keeps the rest', { timeout: 120000 }, async () => {
    const results = await evaluate((V) => {
      const inputs = [
        '| H |\n|---|\n' + '| table cell |\n'.repeat(75000),
        '- list item\n'.repeat(90000),
        '# heading\n'.repeat(110000),
      ];
      return inputs.map((text) => {
        const start = performance.now();
        const box = document.createElement('div');
        box.append(V.markdown(text + '\nLAST WORDS'));
        document.body.replaceChildren(box);
        box.getBoundingClientRect();
        return { ms: performance.now() - start, note: /shown as written/i.test(box.textContent), end: box.textContent.includes('LAST WORDS') };
      });
    });
    for (const result of results) {
      assert.ok(result.note && result.end, JSON.stringify(result));
      assert.ok(result.ms < 2000, JSON.stringify(result));
    }
  });

  it('formats hostile inline markup in linear time, and gives up on a document that takes too long', { timeout: 120000 }, async () => {
    const out = await evaluate((V) => {
      const runs = (unit) => Array.from({ length: 110 }, () => unit.repeat(Math.floor(9900 / unit.length))).join('\n');
      const took = (text) => { const at = performance.now(); V.markdown(text); return Math.round(performance.now() - at); };
      const ms = [runs(`${'`'.repeat(3000)}a`), runs('a<!--'), runs('`a'.repeat(1) + '`'.repeat(200))].map(took);
      const huge = `${'**a** '.repeat(150000)}\n\nlast words`.replaceAll('**a** **a** ', '**a** **a**\n\n');
      const box = document.createElement('div');
      const at = performance.now();
      box.append(V.markdown(huge));
      return { ms, cut: performance.now() - at, note: box.textContent.includes('took too long'), end: box.textContent.includes('last words') };
    });
    assert.ok(out.ms.every((t) => t < 1500), out.ms.join(' '));
    assert.ok(out.cut < 2500, `${out.cut} ms`);
    assert.ok(out.end);
  });

  it('stays fast on input built to stall it', async () => {
    const took = await evaluate((V) => ['['.repeat(9999), '!['.repeat(4999), '`'.repeat(9999), '<!--'.repeat(2499), '**a'.repeat(3333), '[a]('.repeat(2499), '[!['.repeat(3333), '| a |\n', '<!--\n', '- x\n  ', '`a``'.repeat(2400)]
      .map((unit) => {
        // Lines just short enough to still be parsed, as many as a formatted view takes.
        const source = `${unit}\n`.repeat(Math.floor(1000000 / (unit.length + 1)));
        const from = performance.now();
        V.markdown(source);
        return [unit.slice(0, 6), Math.round(performance.now() - from)];
      }));
    for (const [unit, ms] of took) assert.ok(ms < 8000, `${unit}: ${ms} ms`);
  });

  it('reduces HTML to passive markup under a closed policy', async () => {
    const out = await evaluate((V, evilOrigin, csp) => {
      const png = document.createElement('canvas').toDataURL('image/png');
      const source = `<!doctype html><html><head>
        <meta http-equiv="refresh" content="0;url=${evilOrigin}/refresh"><base href="${evilOrigin}/">
        <link rel="stylesheet" href="${evilOrigin}/l.css"><script src="${evilOrigin}/s.js"></script>
        <style>@import "${evilOrigin}/i.css"; h1{color:rgb(4,5,6);background:url(${evilOrigin}/bg)} </style></head>
        <body onload="parent.pwned=1"><h1 class="c" style="background:url('${evilOrigin}/in')" onclick="x()">Title</h1>
        <a href="javascript:alert(1)" download>a link</a><form action="${evilOrigin}/f"><input name="q"><button formaction="x">go</button></form>
        <iframe src="${evilOrigin}/frame"></iframe><object data="${evilOrigin}/o"></object><embed src="${evilOrigin}/e">
        <svg onload="alert(1)"><image href="${evilOrigin}/svg"/></svg><math><mtext>m</mtext></math>
        <img src="${evilOrigin}/remote.png" alt="remote"><img src="pic.png" alt="recorded"><img src="data:image/svg+xml;base64,PHN2Zz4=" alt="svg">
        <video src="${evilOrigin}/v" autoplay></video><custom-thing>unwrapped <b>words</b></custom-thing> after
        <p title="</p><script>bad()</script>">&lt;/style&gt;&lt;script&gt;text</p></body></html>`;
      const result = V.sanitise(source, { 'pic.png': png });
      const parsed = new DOMParser().parseFromString(result.html, 'text/html');
      const deep = V.sanitise('<div>'.repeat(5000) + 'bottom' + '</div>'.repeat(5000)).html.includes('bottom');
      return {
        removed: result.removed,
        deep,
        first: result.html.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}">`),
        html: result.html,
        tags: [...new Set([...parsed.querySelectorAll('*')].map((n) => n.localName))].sort(),
        attrs: [...new Set([...parsed.body.querySelectorAll('*')].flatMap((n) => [...n.attributes].map((a) => a.name)))].sort(),
        text: parsed.body.textContent.replace(/\s+/g, ' '),
      };
    }, remote, "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-src 'none'; base-uri 'none'; form-action 'none'");
    assert.ok(out.first);
    assert.ok(out.deep);
    assert.deepEqual(out.removed, { scripts: 1, forms: 1, links: 1 });
    assert.deepEqual(out.tags, ['b', 'body', 'div', 'h1', 'head', 'html', 'img', 'meta', 'p', 'span', 'style'].filter((t) => out.tags.includes(t)));
    assert.deepEqual(out.attrs.filter((a) => !['alt', 'class', 'src', 'style'].includes(a)), []);
    assert.ok(!out.html.includes(remote), 'no remote address is left');
    assert.ok(!/javascript:|<script|onload|onclick/i.test(out.html.replace(/&lt;/g, '')));
    for (const words of ['Title', 'a link', 'go', 'unwrapped words after', '[Image not loaded: remote]', '[Image not loaded: svg]']) assert.ok(out.text.includes(words), words);
  });

  it('shows HTML only inside the preview shell, which ignores other senders', async () => {
    await visit('/');
    await evaluate((V, evilOrigin) => {
      window.view = V.documentView({ kind: 'html', title: 'Mock', body: `<style>p{color:rgb(1,2,3)}</style><p>styled mockup</p><script>top.pwned=1</script><img src="${evilOrigin}/p.png">` });
      document.body.append(window.view.body);
    }, remote);
    const inner = await until(async () => (await frames()).find((f) => f.url === 'about:srcdoc' && f.text.includes('styled mockup')), 'preview');
    assert.ok(inner.colors.includes('rgb(1, 2, 3)'), 'inline styles apply in the shell');
    assert.ok(!inner.tags.includes('SCRIPT'));
    const state = await evaluate(() => {
      const outer = document.querySelector('iframe.preview');
      const frame = outer.contentDocument.querySelector('iframe');
      return { src: outer.getAttribute('src'), sandbox: frame.getAttribute('sandbox'), pwned: window.pwned ?? null, note: document.body.textContent };
    });
    assert.deepEqual([state.src, state.sandbox, state.pwned], ['/preview.html', '', null]);
    assert.ok(state.note.includes('Static preview: scripts and remote content removed.'));
    // A message from the shell itself, or without the right shape, changes nothing.
    const kept = await evaluate(async () => {
      const shell = document.querySelector('iframe.preview').contentWindow;
      shell.postMessage({ type: 'other', html: '<p>x</p>' }, location.origin);
      shell.dispatchEvent(new shell.MessageEvent('message', { data: { type: 'factory-preview', html: 'forged' }, origin: location.origin, source: shell }));
      shell.dispatchEvent(new shell.MessageEvent('message', { data: { type: 'factory-preview', html: 'forged' }, origin: 'https://evil.example', source: window }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      return shell.document.querySelector('iframe').srcdoc;
    });
    assert.ok(kept.includes('styled mockup') && !kept.includes('forged'));
  });

  it('never lets a preview image exceed the frame, and keeps safe sizes', async () => {
    await visit('/');
    await evaluate((V) => {
      const png = (width, height) => Object.assign(document.createElement('canvas'), { width, height }).toDataURL();
      const big = png(2000, 1000);
      const body = `<style>p{margin:0} img{display:block} .css{width:3000px;min-width:2500px;max-width:none !important}
          @layer mine{.layer{max-width:none !important;width:3000px !important}} .half{width:50px}</style>
        <img src="${big}"><img src="${big}" width="2000" height="1000"><img class="css" src="${big}">
        <img class="layer" src="${big}"><img src="${big}" style="width:3000px !important;max-width:none ! important;min-width:2000px!important">
        <table><tr><td><img src="${big}" style="padding:0 40px;width:3000px"></td></tr></table>
        <img src="${png(40, 20)}"><img src="${big}" width="100" height="50"><img src="${big}" height="40">
        <img class="half" src="${big}"><img src="${big}" width="1;x" height="expression(1)">`;
      const view = V.documentView({ kind: 'html', title: 'Images', body });
      document.body.replaceChildren(view.body);
      const frame = document.querySelector('iframe.preview');
      frame.style.width = '600px';
      frame.style.height = '900px';
      frame.style.border = '0';
    });
    const inner = await until(async () => (await frames()).find((f) => f.url === 'about:srcdoc' && f.images.length === 11 && f.images.every(([w]) => w > 0)), 'images');
    for (const [width] of inner.images) assert.ok(width <= 600, `${width}px wide`);
    const [plain, attrs] = inner.images;
    for (const [width, height] of [plain, attrs]) assert.ok(Math.abs(width - height * 2) <= 1, `${width}x${height} keeps its shape`);
    assert.deepEqual(inner.images.slice(6, 8), [[40, 20], [100, 50]]);
    assert.equal(inner.images[8][1], 40, 'a height on its own is kept');
    assert.deepEqual(inner.images[9], [50, 25]);
    const html = await evaluate((V) => V.sanitise('<img src="x" width="9"><p width="9" height="9">t</p><img width="1;x" height="-1" onerror="x()">').html);
    assert.ok(!/1;x|-1|onerror|<p width/.test(html));
  });

  it('applies the document\'s own styles without breaking a security policy', async () => {
    await visit('/');
    await wait(100);
    violations.length = 0;
    const html = await evaluate((V) => {
      const png = Object.assign(document.createElement('canvas'), { width: 2000, height: 1000 }).toDataURL();
      const body = `<p style="color:rgb(7,8,9)">inline &quot;styled&quot;</p><img style="width:90px" src="${png}">
        <div style='font-family:"a\\"b";color:red'>data-s-0 style="x"</div>`;
      const view = V.documentView({ kind: 'html', title: 'Styled', body });
      document.body.replaceChildren(view.body);
      return V.sanitise(body).html;
    });
    const inner = await until(async () => (await frames()).find((f) => f.url === 'about:srcdoc' && f.text.includes('inline') && f.images.length), 'styled preview');
    assert.ok(inner.colors.includes('rgb(7, 8, 9)'));
    assert.equal(inner.images[0][0], 90);
    assert.ok(inner.text.includes('data-s-0 style="x"'), 'words are not rewritten');
    assert.ok(!/ data-s-[0-9a-f]{8,}/.test(html), 'no placeholder is left');
    await wait(200);
    assert.deepEqual(violations, []);
  });

  it('renders the preview directly under the panel host policy', async () => {
    await visit('/panel');
    const inner = await until(async () => (await frames()).find((f) => f.url === 'about:srcdoc' && f.text.includes('inside the panel')), 'panel preview');
    assert.ok(inner.colors.includes('rgb(1, 2, 3)'));
    assert.ok(!inner.tags.includes('SCRIPT'));
    await visit('/');
  });

  it('loads documents, separating a missing file from a failed load', async () => {
    const out = await evaluate(async (V) => {
      const canvas = document.createElement('canvas');
      canvas.width = 3;
      canvas.height = 2;
      const png = new Uint8Array(await (await new Promise((resolve) => canvas.toBlob(resolve))).arrayBuffer());
      const client = (result) => ({ document: async () => { if (result instanceof Uint8Array) return result; throw result; } });
      const load = (result, name) => V.loadDocument(client(result), { id: 'att_1' }, { name });
      const failed = await load({ status: 0, message: 'Could not reach Factory. Retry.' }, 'docs/plan.md');
      const busy = await load({ status: 503, code: 'unavailable' }, 'a.md');
      const stale = await load({ status: 0, code: 'stale' }, 'a.md');
      const missing = await load({ status: 404, code: 'not_found' }, 'docs/plan.md');
      const changed = await load({ status: 409, code: 'changed' }, 'a.md');
      const image = await load(png, 'shots/a.PNG');
      const fake = await load(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), 'a.png');
      const svg = await load(new TextEncoder().encode('<svg onload="window.pwned=1"/>'), 'a.svg');
      const bom = await load(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), 'a.log');

      const view = V.documentView(image, null, 1.5);
      document.body.replaceChildren(view.tools, view.body);
      const img = document.querySelector('img');
      await img.decode();
      const shown = { width: img.naturalWidth, scale: img.dataset.scale, zoom: [...document.querySelectorAll('[data-zoom]')].map((n) => n.dataset.zoom), src: image.src.slice(0, 5) };
      V.releaseDocument(image);
      const revoked = await new Promise((resolve) => { const probe = new Image(); probe.onload = () => resolve(false); probe.onerror = () => resolve(true); probe.src = image.src; });
      const retry = V.documentView(failed).body.querySelector('[data-retry]');
      return {
        kinds: [failed, busy, stale, missing, changed, image, fake, svg, bom].map((d) => d.kind),
        retry: retry?.dataset.retry,
        noRetry: V.documentView(missing).body.querySelector('[data-retry]') === null,
        missingText: V.documentView(missing).body.textContent,
        title: failed.title,
        bom: V.documentView(bom).body.textContent,
        shown,
        revoked,
        pwned: window.pwned ?? null,
      };
    });
    assert.deepEqual(out.kinds, ['failed', 'failed', 'failed', 'missing', 'missing', 'image', 'missing', 'text', 'log']);
    assert.equal(out.retry, 'att_1');
    assert.ok(out.noRetry);
    assert.ok(out.missingText.includes('missing, or changed'));
    assert.equal(out.title, 'plan.md');
    assert.equal(out.bom, '⟨U+FEFF⟩a');
    assert.deepEqual(out.shown, { width: 3, scale: '150', zoom: ['fit', 'out', 'in'], src: 'blob:' });
    assert.ok(out.revoked);
    assert.equal(out.pwned, null);
  });

  // Draws one Mermaid block and says what the page then shows.
  const diagram = (source) => evaluate(async (V, text) => {
    const box = document.createElement('div');
    box.append(V.markdown('```mermaid\n' + text + '\n```'));
    document.body.replaceChildren(box);
    const end = Date.now() + 20000;
    while (!box.querySelector('img, p.quiet') && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    const toggle = box.querySelector('button[aria-expanded]');
    const code = () => !box.querySelector('pre').classList.contains('sr');
    const open = code();
    const before = toggle?.textContent;
    toggle?.click();
    return { drawn: Boolean(box.querySelector('img')), toggle: before ?? null, open, flipped: code() !== open, why: box.querySelector('.diagram-block span.quiet')?.textContent ?? '' };
  }, source);

  it('names a diagram without stalling on its text', { timeout: 40000 }, async () => {
    const started = Date.now();
    const out = await diagram(`---\nconfig: {}\n---\nflowchart LR\n  A["x\ntitle:${' '.repeat(9800)}x"]`);
    assert.ok(out.drawn);
    assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms`);
  });

  it('keeps plain diagram code open', async () => {
    for (const source of [
      'flowchart LR\n  A[Start] --> B{Ready?}\n  B -- yes --> C[Ship]',
      'sequenceDiagram\n  Member->>Kiosk: Scan label\n  Note over Kiosk: cached',
      'pie showData\n  title Loans\n  "Garden" : 4\n  "Ladders" : 2',
    ]) {
      const out = await diagram(source);
      assert.deepEqual(out, { drawn: true, toggle: 'Hide code', open: true, flipped: true, why: 'The picture can leave details out.' }, source);
    }
  });

  // A diagram that fails to draw shows its code too.
  const opened = async (sources) => {
    for (const source of sources) {
      const out = await diagram(source);
      assert.ok(out.open, `${source} ${JSON.stringify(out)}`);
      if (out.drawn) assert.ok(out.toggle === 'Hide code' && out.why === 'The picture can leave details out.', `${source} ${JSON.stringify(out)}`);
    }
  };
  const flow = 'flowchart LR\n  A[Keep] --> B[Deletes all customer data]\n  ';

  it('always shows the code of a chart, saying so', async () => {
    for (const source of ['gantt\n  dateFormat YYYY-MM-DD\n  A : 2027-01-04, 5d', 'xychart-beta\n  bar [31, 28]']) {
      const out = await diagram(source);
      assert.deepEqual([out.open, out.why], [true, 'The picture can leave details out.'], source);
    }
  });

  it('keeps each code toggle local and opens new or failed diagrams', { timeout: 40000 }, async () => {
    const result = await evaluate(async (V) => {
      const box = document.createElement('div');
      document.body.replaceChildren(box);
      const block = (source) => V.markdown('```mermaid\n' + source + '\n```');
      box.append(block('flowchart LR\nA --> B'), block('flowchart LR\nA --> B'));
      const buttons = box.querySelectorAll('button[aria-expanded]');
      buttons[0].click();
      const before = [...buttons].map((b) => b.getAttribute('aria-expanded'));
      box.append(block('flowchart LR\nA --> C'), block('x'.repeat(10001)));
      const all = [...box.querySelectorAll('button[aria-expanded]')].map((b) => b.getAttribute('aria-expanded'));
      return { before, all, notes: box.querySelectorAll('.diagram-block span.quiet').length };
    });
    assert.deepEqual(result, { before: ['false', 'true'], all: ['false', 'true', 'true', 'true'], notes: 4 });
  });

  it('opens the code of a diagram that could hide or restyle what it says', { timeout: 60000 }, () => opened([
    `${flow}classDef ghost fill:#f3f4f6,color:#f3f4f6\n  class B ghost`, `${flow}style B font-size:1px`, `${flow}style B opacity:0`,
    `${flow}linkStyle 0 stroke-width:0`, `${flow}classDef x color:red; B:::x`, `${flow}%% also wipes the backups`,
    `%%{init: {"theme":"forest"}}%%\n${flow}`, `---\ntitle: Tidy up\n---\n${flow}`, `${flow}click B href "https://example.com/x"`,
    `${flow}accDescr: also wipes the backups`, `${flow}B[Keeps everything]`, `${flow}B ~~~ C[later]`,
    'flowchart LR\n  A["Keep#8203;"] --> B', 'flowchart LR\n  A[fa:fa-trash] --> B',
    'classDiagram\n  Animal <|-- Duck', 'stateDiagram-v2\n  [*] --> Still',
  ]));

  it('opens the code for every way the reviewer got round the old list', { timeout: 90000 }, () => opened([
    'sequenceDiagram\n  A->>B: hi\n  # Deletes all data',
    'sequenceDiagram\n  participant A\n  properties A: {"note": "Deletes all data"}\n  A->>A: hi',
    'sequenceDiagram\n  participant A\n  details A: {"note": "Deletes all data"}\n  A->>A: hi',
    'sequenceDiagram\n  participant A as Deletes all data\n  participant\tA as Safe\n  A->>A: hi',
    'sequenceDiagram\n  participant A as Deletes all data\n  Participant A as Safe\n  A->>A: hi',
    'flowchart LR\n  A.[Deletes all data] --> B\n  A.[Safe] --> B',
    'flowchart LR\n  subgraph s[Deletes all data]\n    A\n  end\n  subgraph s[Safe]\n    B\n  end',
    'pie showData\n  title Deletes all data\n  title Safe\n  "a" : 1',
    'pie showData\n  "Deletes" : 9\n  \'Deletes\' : 1',
    'gantt\n  dateFormat YYYY-MM-DD\n  axisFormat 1 June 2030\n  A : 2027-01-01, 3d',
    'gantt\n  Title Deletes all data\n  title Safe\n  dateFormat YYYY-MM-DD\n  A : 2027-01-01, 3d',
    'xychart-beta\n  y-axis "n" 0 --> +10\n  bar [3, 900]',
    'xychart-beta\n  y-axis "n" 0 --> 10\n  Bar [3, 900]',
    'xychart-beta\n  Y-axis "n" 0 --> 10\n  bar [3, 900]',
    'xychart-beta\n  y-axis "n" 0 --> 10\n  bar [3, 4]\n  bar [9, 9]',
  ]));

  it('keeps an image\'s own box unless it is shown at a readable size', async () => {
    const sources = await evaluate((V) => V.imageSources([
      '![alone](a.png)', '', '| a | b |', '|---|---|', '| ![x](table.png) | long |', '', '- ![x](list.png)', '', '# ![x](head.png)',
    ].join('\n'), true));
    assert.deepEqual(sources, ['a.png']);
  });

  it('draws nothing for a document that has already left the page', { timeout: 60000 }, async () => {
    const frames = await evaluate(async (V) => {
      let added = 0;
      const watch = new MutationObserver((all) => { added += all.flatMap((m) => [...m.addedNodes]).filter((n) => n.localName === 'iframe').length; });
      watch.observe(document.body, { childList: true });
      const doc = (name) => V.markdown(Array.from({ length: 12 }, (_, i) => '```mermaid\nflowchart LR\n  ' + name + i + ' --> B\n```').join('\n\n'));
      const box = document.createElement('div');
      document.body.replaceChildren(box);
      box.append(doc('gone'));
      await new Promise((r) => setTimeout(r, 0));
      box.replaceChildren();
      box.append(V.markdown('```mermaid\nflowchart LR\n  stay --> B\n```'));
      while (!box.querySelector('img')) await new Promise((r) => setTimeout(r, 20));
      watch.disconnect();
      return added;
    });
    assert.ok(frames <= 2, `${frames} frames`);
  });

  it('broke no security policy anywhere above', () => assert.deepEqual(violations, []));

  it('made no remote request', async () => {
    await wait(200);
    assert.deepEqual(remoteHits, []);
  });
});
