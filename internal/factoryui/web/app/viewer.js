// Read-only rendering of recorded files. They come from a repository and may be hostile: everything here is
// built from DOM text nodes, a file's HTML only ever reaches the sandboxed static preview, and a Mermaid
// block is drawn in its own sandboxed frame (diagram.js).
import { diagramBlock } from './diagram.js';

const LIMIT_IMAGE = 4 * 1024 * 1024;
const LIMIT_FORMATTED = 256 * 1024; // bounds DOM and layout work as well as parsing
const LIMIT_LINE = 10000; // longer lines avoid both pattern matching and expensive wrapped layout
const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-src 'none'; base-uri 'none'; form-action 'none'";

// Characters you can't see are named instead of passed through. Tab, newline and the emoji selector stay.
const HIDDEN = /(?![\t\n\uFE0F])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
export const reveal = (text) => String(text ?? '').replace(HIDDEN, (c) => `⟨U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);
const unix = (text) => String(text ?? '').replace(/\r\n/g, '\n');

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs ?? {})) if (value !== undefined) node.setAttribute(name, value);
  const long = tag === 'pre' && children.some((child) => typeof child === 'string' && child.split('\n').some((line) => line.length > LIMIT_LINE));
  if (long) {
    node.style.whiteSpace = 'pre';
    node.style.overflow = 'auto';
    node.tabIndex = 0;
  }
  for (const child of children) if (child !== null && child !== undefined) node.append(typeof child === 'string' ? reveal(child) : child);
  if (long) {
    const wrapper = document.createElement('div');
    wrapper.className = 'long-line';
    wrapper.append(el('p', { class: 'quiet' }, 'This line is very long. Scroll sideways to read all of it.'), node);
    return wrapper;
  }
  return node;
}
const fragment = (...children) => {
  const node = document.createDocumentFragment();
  node.append(...children.filter(Boolean));
  return node;
};

// ---------- Markdown ----------
// Supported: front matter, headings, paragraphs, lists and tasks, pipe tables, fences, comments, reference
// definitions, code spans, bold, links and images. Everything else is shown as written.

const DESTINATION = String.raw`\(((?:[^()\n]|\([^()\n]*\))*)\)`;
const INLINE = new RegExp([
  // Each pattern that can fail does so once, not from every place: an unclosed comment takes the rest of
  // the line, and a code span opens only on a whole run of backticks.
  String.raw`<!--(?:([\s\S]*?)-->|[\s\S]*$)`, // 1 comment
  '(?<!`)(`+)(?!`)([\\s\\S]+?)(?<!`)\\2(?!`)', // 2,3 code
  String.raw`!\[([^\[\]]*)\]${DESTINATION}`, // 4,5 image
  String.raw`\[((?:!\[[^\[\]]*\]\([^()\n]*\)|[^\[\]])+)\]${DESTINATION}`, // 6,7 link
  String.raw`\*\*(?!\s)((?:[^*\n]|\*(?!\*))+?)\*\*`, // 8 bold
].join('|'), 'g');

// One document's formatting stops here; what is left is shown as written.
const TIME_LIMIT = 1000;
let due = Infinity;
let cut = false;

// While markdown() runs: the document's recorded images, as data URLs by the path written for them.
let pictures = {};

function picture(written, alt) {
  const url = Object.hasOwn(pictures, written) ? passiveImage(pictures[written]) : null;
  const node = url ? el('img', { alt: reveal(alt || written) }) : el('span', { class: 'doc-dest' }, `Image “${alt}”, not loaded (points to ${written})`);
  if (url) {
    Object.assign(node.style, { display: 'block', maxWidth: '100%', height: 'auto', borderRadius: 'var(--r)' });
    node.src = url;
  }
  node.asked = written; // so the images in a file can be listed (imageSources)
  return node;
}

function inline(parent, text, depth = 0) {
  if (text.length > LIMIT_LINE) { parent.append(el('pre', { class: 'code' }, text)); return parent; }
  if (depth > 3 || performance.now() > due) { parent.append(reveal(text)); return parent; }
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    parent.append(reveal(text.slice(at, m.index)));
    at = m.index + m[0].length;
    if (m[1] !== undefined) parent.append(el('span', { class: 'doc-comment' }, `Hidden comment: ${m[1]}`));
    else if (m[0].startsWith('<!--')) parent.append(reveal(m[0]));
    else if (m[2] !== undefined) parent.append(el('code', null, m[3]));
    else if (m[4] !== undefined) parent.append(picture(m[5], m[4]));
    else if (m[6] !== undefined) {
      // Links are never clickable here; the real destination and title are always written out.
      parent.append(inline(el('span', { class: 'doc-link' }), m[6], depth + 1), ' ', el('span', { class: 'doc-dest' }, `(goes to ${m[7]})`));
    } else parent.append(inline(el('strong'), m[8], depth + 1));
  }
  parent.append(reveal(text.slice(at)));
  return parent;
}

const cells = (line) => {
  const parts = line.trim().split(/(?<!\\)\|/);
  if (parts[0] === '') parts.shift();
  if (parts.at(-1) === '') parts.pop(); // only the closing pipe: a last cell without one is kept
  return parts.map((c) => c.trim().replaceAll('\\|', '|'));
};
const isDivider = (line) => line !== undefined && line.includes('-') && line.includes('|') && /^[\s|:-]+$/.test(line);

// The image paths a Markdown file asks for where they would be drawn: none from code or comments.
// `readable` leaves out those in a table, list or heading, where one can shrink to a speck.
export function imageSources(source, readable = false) {
  const plain = (node) => {
    for (let up = node.parentNode; up?.nodeType === 1; up = up.parentNode) if (up.localName !== 'p' && up.localName !== 'span') return false;
    return true;
  };
  const started = performance.now();
  const formatted = markdown(source, {}, false);
  // Formatted again to be shown, a slow one might stop short of an image found here: then none counts.
  if (readable && (cut || performance.now() - started > TIME_LIMIT / 4)) return [];
  return [...new Set([...formatted.querySelectorAll('*')]
    .filter((node) => node.asked !== undefined && (!readable || plain(node))).map((node) => node.asked))];
}

// `images` maps a path written in the file to a data URL of that recorded image. Nothing else is loaded.
export function markdown(source, images = {}, draw = true) {
  pictures = images;
  const out = document.createDocumentFragment();
  const all = unix(source);
  const boundary = all.length > LIMIT_FORMATTED ? all.lastIndexOf('\n', LIMIT_FORMATTED) : -1;
  const text = all.length > LIMIT_FORMATTED ? all.slice(0, Math.max(0, boundary)) : all;
  const rest = all.length > LIMIT_FORMATTED ? all.slice(Math.max(0, boundary)) : '';
  const lines = text.split('\n');
  let i = 0;
  let paragraph = null;
  let lists = []; // open lists, outermost first: {indent, tag, node}
  const end = () => { paragraph = null; lists = []; };
  const written = (label, body) => [el('p', { class: 'doc-label' }, label), el('pre', { class: 'code' }, body)];
  const block = (label, body) => out.append(...written(label, body));
  let diagrams = 0;
  due = performance.now() + TIME_LIMIT;
  cut = Boolean(rest);

  if (lines[0] === '---') {
    const close = lines.indexOf('---', 1);
    if (close > 0) {
      block('Front matter', lines.slice(1, close).join('\n'));
      i = close + 1;
    }
  }
  for (; i < lines.length; i += 1) {
    if (performance.now() > due) {
      cut = true;
      out.append(el('p', { class: 'doc-label' }, 'Formatting took too long. The rest is shown as written.'), el('pre', { class: 'code' }, lines.slice(i).join('\n')));
      break;
    }
    let line = lines[i];
    let m;
    if ((m = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)$/s.exec(line))) {
      end();
      const [, mark, info] = m;
      const body = [];
      const closes = new RegExp(`^ {0,3}${mark[0]}{${mark.length},}\\s*$`);
      for (i += 1; i < lines.length && !closes.test(lines[i]); i += 1) body.push(lines[i]);
      const unclosed = i >= lines.length ? ', never closed' : '';
      const label = `Code block${info.trim() ? `, marked “${info.trim()}”` : ''}${unclosed}`;
      if (draw && !unclosed && info.trim().toLowerCase() === 'mermaid') {
        // Drawn from the text as shown here, so unseen characters are named in the picture too.
        out.append(diagramBlock(reveal(body.join('\n')), written(label, body.join('\n')), diagrams += 1));
      } else block(label, body.join('\n'));
    } else if (/^\s*<!--/.test(line)) {
      // A comment on its own lines, however long. What follows it on the last line is read normally.
      end();
      const start = line.indexOf('<!--') + 4;
      const body = [];
      let rest = line.slice(start);
      let close = rest.indexOf('-->');
      while (close < 0 && i + 1 < lines.length) {
        body.push(rest);
        rest = lines[i += 1];
        close = rest.indexOf('-->');
      }
      body.push(close < 0 ? rest : rest.slice(0, close));
      out.append(el('p', { class: 'doc-comment' }, el('strong', null, 'Hidden comment in the file:'), ' ', body.join('\n').trim()));
      const after = close < 0 ? '' : rest.slice(close + 3);
      if (after.trim()) { lines[i] = after; i -= 1; }
    } else if (/^ {0,3}\[[^\[\]]+\]:/.test(line)) {
      end();
      out.append(el('p', { class: 'doc-dest' }, `Link definition: ${line.trim()}`));
    } else if ((m = /^(#{1,6})[ \t]+(.*)$/s.exec(line))) {
      end();
      out.append(inline(el(`h${Math.min(m[1].length + 2, 6)}`), m[2]));
    } else if (/^\s*\|/.test(line) && isDivider(lines[i + 1])) {
      end();
      const row = (tag, content) => {
        const tr = el('tr');
        for (const cell of cells(content)) tr.append(inline(el(tag), cell));
        return tr;
      };
      const body = el('tbody');
      const head = el('thead', null, row('th', line));
      for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]) && performance.now() <= due; i += 1) body.append(row('td', lines[i]));
      i -= 1;
      out.append(el('div', { class: 'table-wrap', tabindex: '0' }, el('table', null, head, body)));
    } else if ((m = /^(\s*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/s.exec(line))) {
      paragraph = null;
      const [, space, marker] = m;
      let [, , , content] = m;
      const indent = space.length;
      const tag = /\d/.test(marker) ? 'ol' : 'ul';
      while (lists.length && lists.at(-1).indent > indent) lists.pop();
      let top = lists.at(-1);
      if (top && top.indent === indent && top.tag !== tag) { lists.pop(); top = lists.at(-1); }
      if (!top || (top.indent < indent && lists.length < 8)) {
        const node = el(tag);
        (top ? top.node.lastElementChild : out).append(node);
        lists.push(top = { indent, tag, node });
      }
      const item = el('li');
      // The number written in the file is the number shown.
      if (tag === 'ol') item.setAttribute('value', String(parseInt(marker, 10)));
      const task = /^\[([ xX])\][ \t]+(.*)$/s.exec(content);
      if (task) {
        item.setAttribute('class', 'task');
        const done = task[1] !== ' ';
        item.append(done ? '☑ ' : '☐ ', el('span', { class: 'sr' }, done ? 'Done: ' : 'To do: '));
        [, , content] = task;
      }
      top.node.append(inline(item, content));
    } else if (!line.trim()) {
      end();
    } else if (lists.length && /^\s/.test(line)) {
      const item = lists.at(-1).node.lastElementChild;
      item.append(el('br'));
      inline(item, line.trim());
    } else {
      lists = [];
      if (paragraph) paragraph.append(el('br'));
      else out.append(paragraph = el('p'));
      inline(paragraph, line);
    }
  }
  if (rest) out.append(el('p', { class: 'doc-label' }, 'Too large to format. Shown as written.'), el('pre', { class: 'code' }, rest));
  pictures = {};
  due = Infinity;
  return out;
}

// ---------- Images ----------

const u16 = (b, at) => (b[at] << 8) | b[at + 1];
const u32 = (b, at) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

// PNG or JPEG of a sane size, from the bytes themselves. Anything else is not an image here.
export function imageInfo(bytes) {
  if (!bytes || bytes.length < 24 || bytes.length > LIMIT_IMAGE) return null;
  let found = null;
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v)) {
    if (String.fromCharCode(...bytes.subarray(12, 16)) === 'IHDR') found = { type: 'image/png', width: u32(bytes, 16), height: u32(bytes, 20) };
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let at = 2;
    while (at + 9 < bytes.length && bytes[at] === 0xff) {
      const marker = bytes[at + 1];
      if (marker === 0xff) { at += 1; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        found = { type: 'image/jpeg', height: u16(bytes, at + 5), width: u16(bytes, at + 7) };
        break;
      }
      at += 2 + u16(bytes, at + 2);
    }
  }
  if (!found) return null;
  const { width, height } = found;
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 40e6 ? found : null;
}

function dataURL(bytes, type) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(text)}`;
}

// A data URL that really is a bounded PNG or JPEG.
function passiveImage(url) {
  const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=\s]+)$/.exec(url ?? '');
  if (!m || m[2].length > LIMIT_IMAGE * 1.4) return null;
  let bytes;
  try { bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0)); } catch { return null; }
  return imageInfo(bytes)?.type === `image/${m[1]}` ? url : null;
}

// ---------- Static HTML preview ----------

const KEEP = new Set('DIV P H1 H2 H3 H4 H5 H6 TABLE CAPTION THEAD TBODY TFOOT TR TD TH SPAN UL OL LI DL DT DD STRONG EM B I U S SMALL SUB SUP CODE PRE BLOCKQUOTE BR HR SECTION ARTICLE HEADER FOOTER MAIN NAV ASIDE FIGURE FIGCAPTION'.split(' '));
const DROP = new Set('SCRIPT STYLE TEMPLATE IFRAME FRAME FRAMESET OBJECT EMBED APPLET LINK META BASE SVG MATH INPUT SELECT TEXTAREA VIDEO AUDIO SOURCE TRACK CANVAS'.split(' '));
const passiveCSS = (css) => css.replace(/@import[^;]*;?/gi, '').replace(/url\s*\([^)]*\)?/gi, 'none').replace(/</g, '');

// Preview images never exceed the frame. The layer makes this outrank the document's own !important rules
// (inline ones are stripped from images below); the :where() sizes are defaults the document can override.
const IMAGE_CSS = '@layer factory{img{max-width:min(100%,100vw)!important;min-width:0!important;box-sizing:border-box!important}}'
  + ':where(img){height:auto;object-fit:contain}:where(img[height]:not([width])){height:revert-layer}';
const SIZE = /^\d{1,5}%?$/;

// Keeps passive markup, class names and styles. The preview's own policy blocks anything this misses.
// `images` maps an image source written in the file to a data URL of a recorded image.
export function sanitise(source, images = {}) {
  const parsed = new DOMParser().parseFromString(String(source), 'text/html');
  const target = document.implementation.createHTMLDocument('');
  const removed = { scripts: parsed.querySelectorAll('script').length, forms: 0, links: 0 };
  const text = (value) => target.createTextNode(value);
  // This page's policy refuses a style attribute, even on a detached document. Styles wait under an
  // unguessable name and become `style` only in the string, for the preview, whose policy allows them.
  const held = `data-s-${[...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;

  function copy(from, to, depth) {
    for (const child of from.childNodes) {
      if (child.nodeType === 3) to.append(text(child.textContent));
      if (child.nodeType !== 1) continue;
      const tag = child.tagName.toUpperCase();
      if (DROP.has(tag)) continue;
      if (tag === 'IMG') {
        const src = child.getAttribute('src') ?? '';
        const safe = passiveImage(Object.hasOwn(images, src) ? images[src] : src);
        const node = target.createElement(safe ? 'img' : 'span');
        if (safe) {
          node.setAttribute('src', safe);
          node.setAttribute('alt', child.getAttribute('alt') ?? '');
          for (const attr of ['class', 'id']) if (child.hasAttribute(attr)) node.setAttribute(attr, child.getAttribute(attr));
          for (const attr of ['width', 'height']) if (SIZE.test(child.getAttribute(attr) ?? '')) node.setAttribute(attr, child.getAttribute(attr));
          if (child.hasAttribute('style')) node.setAttribute(held, passiveCSS(child.getAttribute('style')).replace(/!\s*important/gi, ''));
        } else node.textContent = `[Image not loaded: ${child.getAttribute('alt') || 'no description'}]`;
        to.append(node);
        continue;
      }
      if (tag === 'FORM') removed.forms += 1;
      if (tag === 'A' || tag === 'AREA') removed.links += 1;
      // Too deep to walk safely: keep the words only.
      if (depth > 200) { to.append(text(child.textContent)); continue; }
      const name = ['A', 'BUTTON', 'LABEL'].includes(tag) ? 'span' : KEEP.has(tag) ? tag.toLowerCase() : null;
      // Anything else is unwrapped: its words stay.
      if (!name) { copy(child, to, depth + 1); continue; }
      const node = target.createElement(name);
      for (const attr of ['class', 'id', 'colspan', 'rowspan']) if (child.hasAttribute(attr)) node.setAttribute(attr, child.getAttribute(attr));
      if (child.hasAttribute('style')) node.setAttribute(held, passiveCSS(child.getAttribute('style')));
      copy(child, node, depth + 1);
      to.append(node);
    }
  }
  copy(parsed.body, target.body, 0);

  const css = passiveCSS([...parsed.querySelectorAll('style')].map((s) => s.textContent).join('\n'));
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><meta charset="utf-8"><style>${IMAGE_CSS}${css}</style>${target.body.outerHTML.replaceAll(` ${held}="`, ' style="')}`;
  return { html, removed };
}

// ---------- A document ----------

const KINDS = { md: 'md', markdown: 'md', png: 'image', jpg: 'image', jpeg: 'image', html: 'html', htm: 'html', json: 'json', patch: 'patch', diff: 'patch', log: 'log' };
export const docIcon = (doc) => ({ md: 'spec', image: 'image', html: 'formatted', json: 'raw', patch: 'change', log: 'log', missing: 'unavailable', failed: 'unavailable' })[doc.kind] ?? 'spec';

// Fetches a recorded file. `ref` is what client.document() takes; `name` is its recorded path.
// 'missing' means the file is gone or no longer what was recorded; 'failed' is worth a retry.
export async function loadDocument(client, ref, { name = '', title } = {}) {
  const doc = { id: ref.id, title: title ?? name.split('/').at(-1), file: name };
  let bytes;
  try { bytes = await client.document(ref); }
  catch (error) {
    if (error?.status === 404) return { ...doc, kind: 'missing', reason: 'It is missing, or changed after it was recorded.' };
    if (error?.status === 409 && error.code === 'changed') return { ...doc, kind: 'missing', reason: 'It changed after it was recorded.' };
    if (error?.status === 413) return { ...doc, kind: 'missing', reason: 'It is too large to show.' };
    return { ...doc, kind: 'failed', reason: error?.message ?? 'Could not load this file.' };
  }
  const kind = KINDS[name.slice(name.lastIndexOf('.') + 1).toLowerCase()] ?? 'text';
  if (kind === 'image') {
    const info = imageInfo(bytes);
    if (!info) return { ...doc, kind: 'missing', reason: 'It is not a PNG or JPEG image that can be shown.' };
    return { ...doc, kind, src: URL.createObjectURL(new Blob([bytes], { type: info.type })), alt: doc.title, width: info.width, height: info.height };
  }
  return { ...doc, kind, body: new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) };
}

// Call when a document is no longer shown.
export function releaseDocument(doc) {
  if (doc?.src?.startsWith('blob:')) URL.revokeObjectURL(doc.src);
}

function button(label, attrs, variant) {
  const node = el('button', { type: 'button', class: variant ? `btn ${variant}` : 'btn', ...attrs });
  node.append(el('span', null, label));
  return node;
}
const toggle = (label, mode, current) => button(label, { 'data-view': mode, 'data-focus': `view-${mode}`, 'aria-pressed': String(current === mode) });
const raw = (text, label, extra = '') => el('pre', { class: `code${extra}`, tabindex: '0', 'aria-label': reveal(label) }, unix(text));

// The browser's app policy allows no inline styles, so it shows the preview inside /preview.html.
// The panel's frame has no origin of its own and no such page: it holds the sandboxed frame itself.
function preview(html, title) {
  const attrs = { class: 'preview', title: `Preview of ${reveal(title)}` };
  if (window.origin === 'null') {
    const frame = el('iframe', { ...attrs, sandbox: '' });
    frame.srcdoc = html;
    return frame;
  }
  const shell = el('iframe', attrs);
  shell.addEventListener('load', () => shell.contentWindow?.postMessage({ type: 'factory-preview', html }, window.location.origin));
  shell.src = '/preview.html';
  return shell;
}

// `view` is the chosen toggle, `zoom` a factor from 0.5 to 3. An HTML doc may carry `images` (see sanitise).
export function documentView(doc, view, zoom = 1) {
  let tools = [];
  let body;
  if (doc.kind === 'md') {
    const mode = view === 'raw' ? 'raw' : 'formatted';
    tools = [el('span', { class: 'segmented' }, toggle('Formatted', 'formatted', mode), toggle('Raw text', 'raw', mode))];
    body = [mode === 'raw' ? raw(doc.body, `Raw text of ${doc.file}`) : el('div', { class: 'prose' }, markdown(doc.body, doc.images))];
  } else if (doc.kind === 'image') {
    tools = [['Fit', 'fit'], ['Zoom out', 'out'], ['Zoom in', 'in']]
      .map(([label, mode]) => button(label, { 'data-zoom': mode, 'data-focus': `zoom-${mode}` }));
    const image = el('img', { alt: reveal(doc.alt), 'data-scale': String(zoom * 100), 'data-load': doc.src });
    image.src = doc.src;
    body = [el('div', { class: 'image-stage', tabindex: '0', 'aria-label': 'Image, scroll to pan' }, image), el('p', { class: 'quiet' }, doc.alt)];
  } else if (doc.kind === 'html') {
    const mode = view === 'source' ? 'source' : 'preview';
    tools = [el('span', { class: 'segmented' }, toggle('Preview', 'preview', mode), toggle('Source', 'source', mode))];
    if (mode === 'source') body = [raw(doc.body, `Source of ${doc.file}`)];
    else {
      const { html, removed } = sanitise(doc.body, doc.images);
      body = [
        el('p', { class: 'note' }, el('strong', null, 'Static preview: scripts and remote content removed.'),
          ` Taken out: ${removed.scripts} script, ${removed.forms} form, ${removed.links} link.`),
        preview(html, doc.title),
      ];
    }
  } else if (doc.kind === 'missing' || doc.kind === 'failed') {
    const gone = doc.kind === 'missing';
    body = [el('div', { class: 'unavailable' },
      el('span', { class: 'chip', 'data-tone': 'warn' }, gone ? 'Unavailable' : 'Didn’t load'),
      el('h3', null, gone ? 'Artifact unavailable' : 'Couldn’t load this file'),
      el('p', null, el('code', null, doc.file)),
      el('p', null, doc.reason),
      gone ? null : el('div', { class: 'acts' }, button('Retry', { 'data-retry': doc.id, 'data-focus': 'retry' }, 'primary')))];
  } else body = [raw(doc.body, doc.file, ` ${doc.kind}`)];
  return { tools: fragment(...tools), body: fragment(...body) };
}
