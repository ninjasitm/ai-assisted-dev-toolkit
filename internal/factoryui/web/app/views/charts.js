// Small shared pieces for screens that show numbers over time: dates, period controls, bars and their tables.
// Bars are SVG drawn with attributes only, so the page's content policy holds. Each mark is one named button.
import { esc, button } from '../ui.js';
import { icon } from '../icons.js';

export const RANGES = { day: { name: 'Day', days: 1 }, week: { name: 'Week', days: 7 }, month: { name: 'Month', days: 30 }, year: { name: 'Year', days: 365 } };
const DAY = 86400000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Dates are whole UTC days written as 2026-12-27.
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const parts = (day) => { const d = new Date(`${day}T00:00:00Z`); return { d: d.getUTCDate(), m: MONTHS[d.getUTCMonth()], y: d.getUTCFullYear(), w: DAYS[d.getUTCDay()] }; };
export const shortDate = (day) => `${parts(day).d} ${parts(day).m}`;
export const weekday = (day) => `${parts(day).w} ${parts(day).d}`;
export const longDate = (day) => `${parts(day).w} ${parts(day).d} ${parts(day).m} ${parts(day).y}`;
export function span(from, to) {
  const a = parts(from);
  const b = parts(to);
  if (from === to) return longDate(from);
  if (a.y !== b.y) return `${a.d} ${a.m} ${a.y} – ${b.d} ${b.m} ${b.y}`;
  return `${a.d}${a.m === b.m ? '' : ` ${a.m}`} – ${b.d} ${b.m} ${b.y}`;
}

// The period shown and the equal one just before it.
export function windows(range, end) {
  const { days } = RANGES[range];
  const from = addDays(end, 1 - days);
  return { from, to: end, beforeFrom: addDays(from, -days), beforeTo: addDays(from, -1), days };
}

// The period split into the groups a chart shows: one per day, five-day groups, or twelve near-months.
export function buckets(range, end) {
  const { from, beforeFrom, days } = windows(range, end);
  const count = { day: 1, week: 7, month: 6, year: 12 }[range];
  return Array.from({ length: count }, (_, i) => {
    const a = Math.floor((i * days) / count);
    const b = Math.floor(((i + 1) * days) / count) - 1;
    const start = addDays(from, a);
    const label = range === 'week' ? weekday(start) : shortDate(start);
    return { label, name: span(start, addDays(from, b)), from: start, to: addDays(from, b), beforeFrom: addDays(beforeFrom, a), beforeTo: addDays(beforeFrom, b) };
  });
}

export function duration(seconds) {
  if (seconds === null || seconds === undefined) return '–';
  if (seconds < 90 * 60) return `${Math.max(1, Math.round(seconds / 60))} min`;
  const hours = seconds / 3600;
  if (hours < 36) return `${hours < 10 ? Math.round(hours * 10) / 10 : Math.round(hours)} h`;
  const days = hours / 24;
  return `${days < 10 ? Math.round(days * 10) / 10 : Math.round(days)} days`;
}

export const median = (list) => {
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// Buttons that choose the length of the period and move through time.
export function periodControls({ range, end, today, latest }) {
  const at = windows(range, end);
  const last = addDays(today, -1);
  const partial = end >= today;
  const choices = Object.entries(RANGES).map(([id, r]) => button(r.name, `data-range="${id}" data-focus="range-${id}" aria-pressed="${range === id}"`)).join('');
  // A single day can also show today, which isn't over.
  const newest = range === 'day' ? today : last;
  return `<div class="period">
    <div class="stick"><div class="segmented" role="group" aria-label="Length of period">${choices}</div></div>
    <div class="period-move" role="group" aria-label="Move through time">
      ${button('Earlier', `data-period="earlier" data-focus="earlier"`)}
      ${button('Later', `data-period="later" data-focus="later" ${end >= newest ? 'aria-disabled="true"' : ''}`)}
      ${button('Latest', `data-period="latest" data-focus="latest" ${latest ? 'aria-disabled="true"' : ''}`)}
      ${button('Refresh', 'data-period="refresh" data-focus="reload"')}
    </div>
    <p class="period-dates"><strong>${esc(span(at.from, at.to))}</strong><span class="quiet">${partial ? 'Today so far, so nothing to compare' : `compared with ${esc(span(at.beforeFrom, at.beforeTo))}`} · UTC</span></p>
  </div>`;
}

// A key for the two series; shape and outline differ, not only colour.
// Parts of one whole, side by side. Each has a slot of exactly its share; app.css takes the gap from inside it.
export function stack(parts, y, height) {
  let x = 0;
  return parts.filter(([, w]) => w > 0).map(([kind, w]) => {
    const slot = `<svg class="slot" x="${x}%" width="${w}%"><rect class="${kind}" x="0" y="${y}" width="100%" height="${height}"/></svg>`;
    x += w;
    return slot;
  }).join('');
}

export const legend = (items) => `<ul class="legend">${items.map(([kind, label]) => `<li><svg width="16" height="12" aria-hidden="true"><rect class="mark ${kind}" x="1" y="1" width="14" height="10"/></svg>${esc(label)}</li>`).join('')}</ul>`;

const pct = (value, max, room = 100) => (value > 0 && max > 0 ? Math.max(1.5, (value / max) * room) : 0);

// What a bar is, shown on hover and keyboard focus, with what clicking it does.
export const tip = (say, hint) => `<span class="tip" aria-hidden="true">${esc(say)}<em>${esc(hint)}</em></span>`;

// Pairs of upright bars over time. `items` are { key, label, name, now, before, nowText, beforeText, say }.
export function columns(items, { selected, compare, hint = 'Click to see the jobs' }) {
  const max = Math.max(1, ...items.flatMap((i) => [i.now ?? 0, compare ? i.before ?? 0 : 0]));
  const bar = (value, text, kind, x, width) => {
    const h = pct(value ?? 0, max, 84);
    return `<rect class="mark ${kind}" x="${x}%" y="${100 - h}%" width="${width}%" height="${h}%"/>${text === null || (kind === 'before' && !value) ? '' : `<text class="value ${kind}" x="${x + width / 2}%" y="${100 - h}%" dy="-5" text-anchor="middle">${esc(text)}</text>`}`;
  };
  return `<div class="cols">${items.map((i) => `<button type="button" class="col" data-sel="${esc(i.key)}" data-focus="sel-${esc(i.key)}" aria-expanded="${selected === i.key}" aria-label="${esc(`${i.say}. ${hint}`)}">
    ${tip(i.say, hint)}<svg aria-hidden="true" focusable="false">${compare ? bar(i.before, i.beforeText, 'before', 52, 32) : ''}${bar(i.now, i.nowText, 'now', compare ? 16 : 28, compare ? 34 : 44)}<line class="base" x1="0" x2="100%" y1="100%" y2="100%"/></svg>
    <span class="col-label">${esc(i.label)}</span></button>`).join('')}</div>`;
}

// Bars lying down, one per thing. Each may have a second series beside it, a tick for before, or both halves
// of a whole. `items` are { key, label, value, text, note, change, before, beforeText, split, say }.
export function rows(items, { selected, max: given, paired = false, hint = 'Click to see the jobs' } = {}) {
  const max = given ?? Math.max(1, ...items.flatMap((i) => [i.value ?? 0, i.before ?? 0, i.split ? i.value + i.split : 0]));
  return `<ul class="rows">${items.map((i) => {
    const w = pct(i.value ?? 0, max);
    const tick = !paired && i.before !== null && i.before !== undefined ? `<line class="tick" x1="${Math.min(99.5, pct(i.before, max))}%" x2="${Math.min(99.5, pct(i.before, max))}%" y1="0" y2="24"/>` : '';
    const main = paired
      ? `<rect class="mark now" x="0" y="1" width="${w}%" height="12"/><rect class="mark before" x="0" y="16" width="${pct(i.before ?? 0, max)}%" height="9"/>`
      : `<rect class="track" x="0" y="3" width="100%" height="18"/>${stack(i.split !== undefined ? [['mark passed', w], ['mark changes', pct(i.split, max)]] : [['mark now', w]], 3, 18)}${tick}`;
    const inner = `<span class="row-label">${esc(i.label)}${i.key ? icon('right') : ''}</span>
      <svg class="row-bar" height="${paired ? 26 : 24}" aria-hidden="true" focusable="false">${main}</svg>
      <span class="row-value"><strong>${esc(i.text)}</strong>${i.change ?? ''}${i.note ? `<span class="quiet">${esc(i.note)}</span>` : ''}</span>`;
    return `<li>${i.key ? `<button type="button" class="row" data-sel="${esc(i.key)}" data-focus="sel-${esc(i.key)}" aria-expanded="${selected === i.key}" aria-label="${esc(`${i.say}. ${hint}`)}">${tip(i.say, hint)}${inner}</button>` : `<div class="row">${inner}</div>`}</li>`;
  }).join('')}</ul>`;
}

// The same numbers as a table, closed until asked for.
export function dataTable(id, caption, head, body, open) {
  return `<div class="data">${button(open ? 'Hide the table' : 'Show as a table', `data-disclose="${id}" data-focus="table-${id}" aria-expanded="${open}"`, 'link')}
    <div class="table-wrap" ${open ? '' : 'hidden'}><table><caption class="sr">${esc(caption)}</caption>
      <thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead>
      <tbody>${body.map((row) => `<tr><th scope="row">${esc(row[0])}</th>${row.slice(1).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div></div>`;
}
