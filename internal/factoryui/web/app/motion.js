// Motion for the Jobs board and list, and Needs you: what changed while you were watching travels to its new place.
// The page is still rebuilt as before. This measures it before and after, then animates transform and opacity.
import { COLUMNS } from './views/jobs.js';
import { stageOf, titleOf } from './ui.js';

const MOVE = 420;
const SLIDE = 360;
const FADE = 300;
const GONE = 220; // a leaving card is out of the way before the others arrive
const EASE = 'cubic-bezier(.25, .7, .25, 1)';
const AT_ONCE = 8; // more cards than this changing stage at once just fade in
const BACK = 1500; // after the tab comes back, the new state simply appears
const PAGES = ['jobs', 'needs'];

// ---------- Deciding what moved. No page needed, so these are tested on their own. ----------

export const placesOf = (jobs) => new Map((jobs ?? []).map((job) => [job.id, { title: titleOf(job), column: COLUMNS.find(([, keys]) => keys.includes(stageOf(job)))?.[0] }]));

// Jobs that are now in another column.
export const movedJobs = (before, after) => [...after].filter(([id, now]) => before.has(id) && now.column && before.get(id).column !== now.column).map(([, now]) => now);

export function sentence(list) {
  if (!list.length) return '';
  if (list.length === 1) return `${list[0].title} moved to ${list[0].column}`;
  if (list.length > 4) return `${list.length} jobs moved`;
  return `${list.length} jobs moved: ${list.map((job) => `${job.title} to ${job.column}`).join(', ')}`;
}

// `before` and `after` are what is on the page, in page order: [{ key, section }].
export function changes(before, after) {
  const old = new Map(before.map((item) => [item.key, item]));
  const now = new Set(after.map((item) => item.key));
  const moved = after.filter((item) => old.has(item.key) && old.get(item.key).section !== item.section).map((item) => item.key);
  const added = after.filter((item) => !old.has(item.key)).map((item) => item.key);
  const removed = before.filter((item) => !now.has(item.key)).map((item) => item.key);
  const order = (list, has) => list.filter((item) => has.has(item.key)).map((item) => item.key).join('\n');
  const reordered = order(before, now) !== order(after, old);
  return { moved, added, removed, reordered, any: Boolean(moved.length || added.length || removed.length || reordered) };
}

// ---------- Moving it ----------

let last = null; // { context, page, project, places }
let quietUntil = 0;
let watched = null;
let layer = null;
const flights = new Map(); // key → a card travelling above the page

function land(key) {
  const flight = flights.get(key);
  if (!flight) return;
  flights.delete(key);
  flight.ghost.remove();
  flight.hide?.cancel();
  if (!flights.size) { layer?.remove(); layer = null; }
}
const clear = () => { for (const key of [...flights.keys()]) land(key); };

function watch(said) {
  if (watched) return watched;
  document.addEventListener('visibilitychange', () => {
    clear();
    quietUntil = document.hidden ? Infinity : performance.now() + BACK;
  });
  window.addEventListener('resize', clear);
  // A card travelling over a board that is being scrolled would miss its place.
  document.addEventListener('scroll', (event) => {
    for (const [key, flight] of flights) if (flight.board === event.target.className && Math.abs(event.target.scrollLeft - flight.across) > 1) land(key);
  }, true);
  watched = new window.MutationObserver(() => {});
  watched.observe(said, { childList: true, characterData: true, subtree: true });
  return watched;
}

function read(container) {
  return [...container.querySelectorAll('#main button.card[data-focus], #main .stage-head, #main h2.section, #main p.none')].map((el) => {
    const card = el.matches('button.card');
    const area = el.closest('.column, .lane');
    const name = area?.getAttribute('aria-label') ?? '';
    const key = card ? el.dataset.focus : el.matches('h2.section') ? `section:${el.textContent}` : `${el.tagName}:${name}`;
    const rect = el.getBoundingClientRect();
    return {
      key, el, card, rect,
      section: card ? name : '',
      // In a folded section the card isn't drawn: its heading stands in for it.
      folded: !el.getClientRects().length,
      head: area?.querySelector('.stage-toggle')?.getBoundingClientRect(),
      board: el.closest('.board')?.getBoundingClientRect(),
      text: card ? [...el.querySelectorAll('.chip, .card-next')].map((part) => part.textContent).join('\n') : '',
    };
  });
}

const within = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high));

// Where a travelling card starts or ends, and whether that place can be seen. A place out of view is
// stood in for by the edge it lies beyond, so the page never scrolls by itself.
function spot(item, size) {
  if (item.folded) {
    const head = item.head;
    if (!head) return null;
    // Left edges meet where the card is wider than its heading, so it doesn't drift off the page.
    return { x: head.x + Math.max(0, head.width - size.width) / 2, y: head.y + (head.height - size.height) / 2, seen: false };
  }
  const { x, y, width, height } = item.rect;
  const left = Math.max(0, item.board?.left ?? 0);
  const right = Math.min(document.documentElement.clientWidth, item.board?.right ?? Infinity);
  const seen = Math.min(x + width, right) - Math.max(x, left) >= width / 2 && y < window.innerHeight && y + height > 0;
  if (seen) return { x, y, seen };
  return { x: within(x, left - 24, right - width + 24), y: within(y, -height / 2, window.innerHeight - height / 2), seen };
}

const near = (rect) => rect.bottom > -200 && rect.top < window.innerHeight + 200;

// A copy of the card above the page, so no column or board edge can cut it off.
function fly(container, item, from, to, { duration, opacity = from.seen ? 1 : 0, remove = false }) {
  if (!layer) {
    layer = document.body.appendChild(document.createElement('div'));
    layer.className = 'motion';
    layer.setAttribute('aria-hidden', 'true');
  }
  layer.style.height = `${document.documentElement.scrollHeight}px`;
  const ghost = layer.appendChild(document.createElement('div'));
  ghost.className = `motion-ghost ${item.board ? 'column' : 'lanes'}`;
  const copy = ghost.appendChild(item.el.cloneNode(true));
  for (const name of ['data-focus', 'data-open', 'data-decision', 'aria-current']) copy.removeAttribute(name);
  copy.tabIndex = -1;
  if (document.activeElement === item.el && item.el.matches(':focus-visible')) copy.classList.add('motion-focus');
  Object.assign(ghost.style, { left: `${to.x + window.scrollX}px`, top: `${to.y + window.scrollY}px`, width: `${item.size.width}px`, height: `${item.size.height}px` });
  // A click on the card while it travels is a click on that job.
  ghost.addEventListener('mousedown', (event) => event.preventDefault());
  ghost.addEventListener('click', (event) => {
    event.stopPropagation();
    container.querySelector(`button.card[data-focus="${window.CSS.escape(item.key)}"]`)?.click();
  });
  const end = to.seen && !remove ? 1 : 0;
  const animation = ghost.animate([
    { transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)`, opacity },
    // Stays solid for most of the way when one end is out of sight.
    ...(opacity === end ? [] : [{ offset: 0.7, opacity: from.seen ? 0.9 : 1 }]),
    { transform: 'none', opacity: end },
  ], { duration, easing: EASE, fill: 'forwards' });
  const flight = {
    ghost, copy, to, remove, until: performance.now() + duration,
    board: item.board ? 'board' : null,
    across: container.querySelector('.board')?.scrollLeft ?? 0,
    hide: remove ? null : item.el.parentElement.animate([{ opacity: 0 }, { opacity: 0 }], { duration }),
  };
  flights.set(item.key, flight);
  animation.onfinish = () => { if (flights.get(item.key) === flight) land(item.key); };
}

function animate(container, before, after, delta, flying) {
  const old = new Map(before.map((item) => [item.key, item]));
  const moved = new Set(delta.moved);
  let travelling = 0;
  for (const item of after) {
    const was = old.get(item.key);
    const box = item.card ? item.el.parentElement : item.el;
    const air = flying.get(item.key);
    if (!was) {
      if (!item.folded && near(item.rect)) box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE, easing: EASE });
      continue;
    }
    if (item.card && (moved.has(item.key) || air)) {
      item.size = item.folded ? (air?.rect ?? was.rect) : item.rect;
      if (!item.size.width) continue; // folded at both ends
      const from = air ? { x: air.rect.x, y: air.rect.y, seen: true } : spot(was, item.size);
      const to = spot(item, item.size);
      if (from && to && (from.seen || to.seen) && travelling < AT_ONCE) {
        travelling += 1;
        // An update halfway carries on from where the card is, in the time it had left if it's bound for the same place.
        const same = air && Math.abs(air.to.x - to.x) < 2 && Math.abs(air.to.y - to.y) < 2;
        fly(container, item, from, to, { duration: same ? Math.max(120, air.until - performance.now()) : MOVE, opacity: air?.opacity });
      } else if (!item.folded && near(item.rect)) box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE, easing: EASE });
      continue;
    }
    if (item.folded || was.folded) continue;
    const dx = was.rect.x - item.rect.x;
    const dy = was.rect.y - item.rect.y;
    if ((Math.abs(dx) > 1 || Math.abs(dy) > 1) && (near(was.rect) || near(item.rect))) {
      box.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: SLIDE, easing: EASE });
    }
    if (was.text !== item.text) {
      for (const part of item.el.querySelectorAll('.chip, .card-next')) part.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 600, easing: 'ease-out' });
    }
  }
  const gone = new Set(delta.removed);
  let fading = 0;
  for (const item of before) {
    if (!item.card || !gone.has(item.key) || item.folded || !near(item.rect) || fading >= AT_ONCE) continue;
    const from = spot(item, item.rect);
    if (!from.seen) continue;
    fading += 1;
    land(item.key);
    fly(container, { ...item, size: item.rect }, from, from, { duration: GONE, remove: true });
  }
}

// The one hook: `paint` rebuilds the page. `jobs`, `page` and `project` say what it shows; `context` is every
// choice of the user's that changes it, so that only news moves things.
export function motion(container, said, { jobs, page, project, search, context }, paint) {
  const observer = watch(said);
  // Pending records mean someone else has just written to the live region, and that is still to be read.
  const spoken = observer.takeRecords().length > 0;
  const places = placesOf(jobs);
  const key = JSON.stringify(context);
  const previous = last;
  last = jobs ? { context: key, page, project, places } : null;
  const fresh = !previous || !jobs || previous.page !== page || previous.project !== project || document.hidden || performance.now() < quietUntil;

  const news = !fresh && page === 'jobs' ? sentence(movedJobs(previous.places, places)) : '';
  // Typing redraws the results itself, so the box already agrees; a search that arrives any other way doesn't.
  const searched = (container.querySelector('[data-filter="q"]')?.value ?? search) !== search;
  const still = fresh || searched || previous.context !== key || !PAGES.includes(page)
    || window.matchMedia('(prefers-reduced-motion: reduce)').matches || !container.animate;

  let before = [];
  const flying = new Map();
  if (!still) {
    before = read(container);
    for (const [id, flight] of flights) {
      if (!flight.remove) flying.set(id, { rect: flight.copy.getBoundingClientRect(), opacity: Number(window.getComputedStyle(flight.ghost).opacity), to: flight.to, until: flight.until });
    }
  }
  // Cards already fading away carry on; the rest are placed again from where they are.
  for (const [id, flight] of [...flights]) if (still || !flight.remove) land(id);

  paint();

  if (!still) {
    const after = read(container);
    const delta = changes(before, after);
    if (delta.any || flying.size || after.some((item) => item.card && before.some((was) => was.key === item.key && was.text !== item.text))) animate(container, before, after, delta, flying);
  }
  if (news) said.textContent = spoken ? `${said.textContent}. ${news}` : news;
  observer.takeRecords();
}
