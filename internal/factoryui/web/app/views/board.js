// What Jobs and Needs you share: the List / Board switch, the board and its folding columns.
// Dragging (../drag-scroll.js), card motion (../motion.js) and the arrow keys work off these classes.
import { esc, button, cards } from '../ui.js';
import { icon } from '../icons.js';

// `pref` is the setting the choice is kept in: each page has its own.
// On a phone (`narrow`) the two are icons; their words stay as names.
export const viewSwitch = (value, pref, narrow) => `<div class="segmented" role="group" aria-label="View">${[['list', 'List'], ['board', 'Board']]
  .map(([name, label]) => button(label, `data-layout="${name}" data-pref="${pref}" data-focus="layout-${name}" aria-pressed="${(value ?? 'list') === name}"${narrow ? ` title="${label}"` : ''}`, 'iconic', name)).join('')}</div>`;

export const isFolded = (prefs, keys) => keys.every((key) => (prefs.collapsed ?? []).includes(key));

const domId = (name) => `column-${name.toLowerCase().replaceAll(/[^a-z]+/g, '-')}`;

// One column of a board, or one section of the Jobs list: its header is a button that folds it.
// `keys` is what gets saved when it is folded, `list` its cards, `none` the line shown without any.
export function column({ name, keys, folded, list, noun, notes = '', none = '' }, onBoard) {
  const mark = onBoard ? (folded ? 'unfold' : 'fold') : (folded ? 'right' : 'down');
  const id = domId(name);
  const head = `<h2 class="stage-head"><button type="button" class="btn stage-toggle" data-column="${esc(name)}" data-keys="${keys.join(' ')}" data-focus="${id}" aria-expanded="${!folded}" aria-controls="${id}">${icon(mark)}<span class="column-name">${esc(name)}</span><span class="column-count">${list.length}<span class="sr"> ${noun}${list.length === 1 ? '' : 's'}</span></span>${notes}</button></h2>`;
  const body = `<div id="${id}" class="stage-body" ${folded ? 'hidden' : ''}>${list.length ? cards(list) : `<p class="none">${esc(none)}</p>`}</div>`;
  return `<section class="${onBoard ? 'column' : 'lane'}${onBoard && folded ? ' collapsed' : ''}" aria-label="${esc(name)}">${head}${body}</section>`;
}

export const board = (label, columns) => `<div class="board" role="region" aria-label="${label} Scrolls sideways." tabindex="0" data-focus="board">${columns.map((c) => column(c, true)).join('')}</div>`;
