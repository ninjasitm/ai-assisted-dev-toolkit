// Turns a ```mermaid block into a picture. The text is written by agents, so it is drawn in a throwaway
// sandboxed frame with no origin and no network, and comes back as an SVG that is only ever shown as an
// image: nothing in it can run, load, link or be clicked. The code starts visible.
import { diagramFrame } from './diagram-frame.js';

export const LIMITS = { source: 10000, perDocument: 12, svg: 1500000, time: 8000 };
const NOTES = {
  invalid: 'This diagram has an error, so its code is shown.',
  unsupported: 'This kind of diagram can’t be drawn here, so its code is shown.',
  large: 'This diagram is too large to draw, so its code is shown.',
  slow: 'This diagram took too long to draw, so its code is shown.',
  many: 'Only the first 12 diagrams are drawn. This one is shown as code.',
  unavailable: 'Diagrams couldn’t be loaded, so the code is shown.',
};

// ---------- What the frame needs ----------

// The app serves the library itself. The panel's frame has no origin, so its service hands it over.
let fetchLibrary = async () => {
  const reply = await fetch('/vendor/mermaid.tiny.js.gz', { credentials: 'omit', redirect: 'error' });
  if (!reply.ok) throw new Error('library');
  return reply.arrayBuffer();
};
export function setDiagramSource(load) { fetchLibrary = load; }

const unzip = (bytes) => new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
let library = null;
const loadLibrary = () => (library ??= fetchLibrary().then(unzip).catch((error) => { library = null; throw error; }));

// The app's own font, for measuring in the frame and drawing in the image. The panel keeps the system's.
let font = null;
const loadFont = () => (font ??= (window.origin === 'null' ? Promise.resolve(null)
  : fetch('/fonts/inter.woff2').then((r) => (r.ok ? r.arrayBuffer() : null)))
  .then((bytes) => bytes && { bytes, css: `@font-face{font-family:factory-diagram;font-weight:100 900;src:url(data:font/woff2;base64,${btoa(String.fromCharCode(...new Uint8Array(bytes)))})}` })
  .catch(() => null));

// The app's colour tokens as hex, which is what the library can read.
function readTheme() {
  const styles = getComputedStyle(document.documentElement);
  const pen = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const hex = (name) => {
    pen.fillStyle = '#808080';
    pen.fillStyle = styles.getPropertyValue(name).trim();
    pen.fillRect(0, 0, 1, 1);
    return `#${[...pen.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  };
  const [bg, sunk, ink, muted, line, control, info, need, good, bad, quiet, infoBg, needBg, badBg, quietBg] =
    ['--bg', '--sunk', '--ink', '--muted', '--line', '--control', '--info', '--need', '--good', '--bad', '--quiet', '--info-bg', '--need-bg', '--bad-bg', '--quiet-bg'].map(hex);
  const series = [info, need, good, bad, muted, quiet];
  return {
    darkMode: parseInt(bg.slice(1, 3), 16) < 128,
    fontFamily: `factory-diagram, ${styles.getPropertyValue('--sans').trim() || 'system-ui, sans-serif'}`,
    // The panel's text follows the host's size (--base), diagrams too.
    fontSize: styles.getPropertyValue('--base') ? getComputedStyle(document.body).fontSize : '14px',
    background: sunk, textColor: ink, titleColor: ink, lineColor: control,
    primaryColor: bg, primaryTextColor: ink, primaryBorderColor: control,
    secondaryColor: infoBg, secondaryTextColor: ink, secondaryBorderColor: control,
    tertiaryColor: sunk, tertiaryTextColor: ink, tertiaryBorderColor: control,
    mainBkg: bg, nodeBorder: control, clusterBkg: sunk, clusterBorder: control, edgeLabelBackground: sunk,
    actorBkg: bg, actorBorder: control, actorTextColor: ink, actorLineColor: control, signalColor: ink, signalTextColor: ink,
    labelBoxBkgColor: bg, labelBoxBorderColor: control, labelTextColor: ink, loopTextColor: ink,
    noteBkgColor: needBg, noteTextColor: ink, noteBorderColor: need, activationBkgColor: infoBg, activationBorderColor: control, sequenceNumberColor: bg,
    sectionBkgColor: quietBg, sectionBkgColor2: quietBg, altSectionBkgColor: sunk, excludeBkgColor: quietBg, gridColor: line, todayLineColor: 'transparent',
    taskBkgColor: infoBg, taskBorderColor: info, taskTextColor: ink, taskTextLightColor: ink, taskTextDarkColor: ink, taskTextOutsideColor: ink,
    activeTaskBkgColor: needBg, activeTaskBorderColor: need, doneTaskBkgColor: bg, doneTaskBorderColor: control, critBkgColor: badBg, critBorderColor: bad,
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`pie${i + 1}`, series[i % series.length]])),
    pieSectionTextColor: bg, pieTitleTextColor: ink, pieLegendTextColor: ink, pieStrokeColor: sunk, pieOuterStrokeColor: sunk, pieOpacity: '1',
    xyChart: { backgroundColor: sunk, titleColor: ink, plotColorPalette: series.join(', '),
      ...Object.fromEntries(['x', 'y'].flatMap((axis) => [['Label', ink], ['Title', ink], ['Tick', control], ['AxisLine', control]].map(([part, colour]) => [`${axis}Axis${part}Color`, colour]))) },
  };
}

// ---------- One drawing ----------

// The app serves the frame as a page with its own policy. The panel builds it, under a policy of its own
// on top of the host's: one nonce, and nothing from anywhere.
function makeFrame() {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  if (window.origin === 'null') {
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><meta charset="utf-8"><title>Diagram</title><body><script nonce="${nonce}">(${diagramFrame})()</script>`;
  } else frame.src = '/diagram.html';
  return frame;
}

function draw(message) {
  return new Promise((resolve) => {
    const frame = makeFrame();
    // Laid out, so text can be measured, but never seen or reached.
    Object.assign(frame.style, { position: 'fixed', left: '-20000px', top: '0', width: `${message.width}px`, height: '800px', border: '0', visibility: 'hidden' });
    let timer;
    const done = (result) => {
      clearTimeout(timer);
      removeEventListener('message', listen);
      frame.remove(); // which also ends a drawing that never would
      resolve(result);
    };
    function listen(event) {
      if (event.source !== frame.contentWindow || event.origin !== 'null') return;
      const { type, svg, error } = event.data ?? {};
      if (type !== 'factory-diagram') return;
      if (typeof svg === 'string') done(svg.length > LIMITS.svg ? { error: 'large' } : { svg });
      else done({ error: Object.hasOwn(NOTES, error) ? error : 'invalid' });
    }
    addEventListener('message', listen);
    timer = setTimeout(() => done({ error: 'slow' }), LIMITS.time);
    frame.addEventListener('load', () => frame.contentWindow?.postMessage({ type: 'factory-diagram', ...message }, '*'), { once: true });
    document.body.append(frame);
  });
}

// Document text is read here, on the app's own thread: line by line, and no pattern that can backtrack.
const unquote = (text) => {
  let out = text.trim();
  if (out.startsWith('"') || out.startsWith("'")) out = out.slice(1);
  if (out.endsWith('"') || out.endsWith("'")) out = out.slice(0, -1);
  return out;
};

function writtenTitle(source) {
  const lines = source.split('\n').map((line) => line.trim());
  if (lines[0] === '---') {
    for (let i = 1; i < lines.length && lines[i] !== '---'; i += 1) if (lines[i].startsWith('title:')) return unquote(lines[i].slice(6));
  }
  for (let line of lines) {
    if (line.startsWith('pie ')) line = line.slice(4).trim();
    if (line.startsWith('showData ')) line = line.slice(9).trim();
    if (line.startsWith('title ') || line.startsWith('title\t')) return unquote(line.slice(6));
  }
  return '';
}

// The diagram's own title and description, if it has them.
function naming(root, source) {
  const own = (tag) => [...root.children].find((node) => node.localName === tag)?.textContent.trim();
  const title = own('title') || writtenTitle(source);
  return [title ? `Diagram: ${title}` : 'Diagram', own('desc')].filter(Boolean).join('. ');
}

async function picture(source, theme, width) {
  let text;
  let face;
  try { [text, face] = await Promise.all([loadLibrary(), loadFont()]); }
  catch { return { error: 'unavailable' }; }
  const result = await draw({ library: text, source, theme, width, maxText: LIMITS.source, font: face?.bytes ?? null });
  if (result.error) return result;
  const parsed = new DOMParser().parseFromString(result.svg, 'image/svg+xml');
  const root = parsed.documentElement;
  if (root.localName !== 'svg' || parsed.querySelector('parsererror')) return { error: 'invalid' };
  const size = { width: Number(root.getAttribute('width')), height: Number(root.getAttribute('height')) };
  if (!(size.width > 0 && size.height > 0 && size.width <= 8000 && size.height <= 8000)) return { error: 'invalid' };
  const styled = face ? result.svg.replace(/>/, () => `><style>${face.css}</style>`) : result.svg;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(styled)}`;
  try { await image.decode(); } catch { return { error: 'invalid' }; }
  // How far it may shrink to fit before it scrolls. A pie's text starts larger.
  const floor = root.getAttribute('aria-roledescription') === 'pie' ? 0.65 : 0.8;
  return { ...size, floor, src: image.src, name: naming(root, source) };
}

// ---------- The blocks on the page ----------

const drawn = new Map(); // theme and source → picture or error, so a repaint doesn't draw again
const waiting = new Map(); // the same key → the drawing under way
const blocks = new Set();
let theme = null; // read once, and again when it changes
const colours = () => (theme ??= readTheme());
let line = Promise.resolve(); // one drawing at a time
let watching = false;

function show(block, result) {
  const { node, code } = block;
  block.note?.remove();
  if (result.error) {
    block.figure?.remove();
    block.open();
    for (const part of code) part.classList.remove('sr');
    block.note = document.createElement('p');
    block.note.className = 'quiet';
    block.note.textContent = NOTES[result.error];
    node.prepend(block.note);
    return;
  }
  const image = document.createElement('img');
  image.alt = result.name;
  image.width = result.width;
  image.height = result.height;
  // Shrinks to fit while its text stays readable; past that the box scrolls.
  Object.assign(image.style, { display: 'block', margin: '0 auto', maxWidth: '100%', minWidth: `${Math.round(result.width * result.floor)}px`, height: 'auto' });
  image.src = result.src;
  const figure = document.createElement('div');
  figure.className = 'diagram';
  figure.tabIndex = 0;
  figure.setAttribute('role', 'group');
  figure.setAttribute('aria-label', result.name);
  Object.assign(figure.style, { overflowX: 'auto', padding: '.75rem', borderRadius: 'var(--r)', background: 'var(--sunk)' });
  figure.append(image);
  if (block.figure) block.figure.replaceWith(figure);
  else node.prepend(figure);
  block.figure = figure;
}

// The code starts open for each diagram in this view.
function toggle(block) {
  const { code, source } = block;
  const row = document.createElement('div');
  Object.assign(row.style, { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0 .75rem' });
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn link';
  let hash = 0;
  for (let i = 0; i < source.length; i += 1) hash = (Math.imul(hash, 31) + source.charCodeAt(i)) | 0;
  button.dataset.focus = `code-${hash}`;
  const set = (open) => {
    button.textContent = open ? 'Hide code' : 'Show code';
    button.setAttribute('aria-expanded', String(open));
    // Closed, the code is still there for screen readers.
    for (const part of code) part.classList.toggle('sr', !open);
  };
  button.addEventListener('click', () => {
    const open = button.getAttribute('aria-expanded') !== 'true';
    set(open);
  });
  row.append(button);
  const note = document.createElement('span');
  note.className = 'quiet';
  note.textContent = 'The picture can leave details out.';
  row.append(note);
  block.node.prepend(row);
  block.row = row;
  block.open = () => set(true);
  set(true);
}

function update(block) {
  const theme = colours();
  const narrow = window.innerWidth < 600;
  const key = JSON.stringify([theme, narrow, block.source]);
  block.key = key;
  if (drawn.has(key)) return show(block, drawn.get(key));
  if (!waiting.has(key)) {
    const job = line.then(() => {
      // Nobody is waiting for it any more: don't draw it.
      if (![...blocks].some((b) => b.key === key && b.node.isConnected)) return null;
      const width = Math.max(320, Math.min(1000, (block.node.clientWidth || Math.min(window.innerWidth - 48, 720)) - 24));
      return picture(block.source, theme, width);
    }).then((result) => {
      waiting.delete(key);
      prune();
      // A library that didn't arrive is worth another try.
      if (result && result.error !== 'unavailable') drawn.set(key, result);
      if (drawn.size > 60) drawn.delete(drawn.keys().next().value);
      return result;
    });
    waiting.set(key, job);
    line = job.catch(() => {});
  }
  return waiting.get(key).then((result) => { if (result && block.key === key) show(block, result); });
}

// Blocks that have left the page are let go. Later, so ones just made have been put on it.
function prune() {
  queueMicrotask(() => { for (const block of blocks) if (!block.node.isConnected) blocks.delete(block); });
}

function watch() {
  if (watching) return;
  watching = true;
  const changed = () => {
    const next = readTheme();
    if (JSON.stringify(next) === JSON.stringify(theme)) return;
    theme = next;
    for (const block of blocks) {
      if (block.node.isConnected) update(block);
      else blocks.delete(block);
    }
  };
  new MutationObserver(changed).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'class'] });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', changed);
}

// `code` are the nodes showing the block as written; they are returned inside one box, which gets the
// picture when there is one. `count` is this block's place among its document's diagrams, from 1.
export function diagramBlock(source, code, count) {
  const node = document.createElement('div');
  node.className = 'diagram-block';
  Object.assign(node.style, { display: 'grid', gap: '.35rem', gridTemplateColumns: 'minmax(0, 1fr)' });
  node.append(...code);
  const block = { node, code, source };
  toggle(block);
  if (count > LIMITS.perDocument) show(block, { error: 'many' });
  else if (source.length > LIMITS.source) show(block, { error: 'large' });
  else {
    watch();
    prune();
    blocks.add(block);
    update(block);
  }
  return node;
}
