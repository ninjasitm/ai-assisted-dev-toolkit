// Dragging the board sideways with the mouse. Touch, pen, wheel and trackpad are left to the browser.
// The board is rebuilt on every refresh, so it is looked up each time and nothing is held on to.
const SLOP = 5;

export function dragScroll(container) {
  const root = document.documentElement;
  const board = () => container.querySelector('.board');
  const overflows = (el) => Boolean(el) && el.scrollWidth > el.clientWidth;
  let press = null; // { x, left, dragging }
  let dragged = false; // the click that ends a drag is not a click
  let keyed = false; // focus is being moved by the keyboard

  const on = (type, fn) => window.addEventListener(type, fn, true);
  const end = () => { press = null; root.removeAttribute('data-board-drag'); };
  // Snapping would pull the board away from where it was dragged to. It returns with the browser's own scrolling.
  const snap = (event) => { if (event.target.closest?.('.board')) container.removeAttribute('data-board-free'); };

  on('pointerdown', (event) => {
    dragged = keyed = false;
    end();
    const el = event.target.closest?.('.board, .motion-ghost.column') && board();
    // A notice's text is there to be selected.
    if (!el || event.target.closest('pre')) return;
    // A press on the scrollbar is the browser's.
    if (event.pointerType !== 'mouse' || (event.target === el && event.offsetY >= el.clientHeight)) { snap(event); return; }
    if (event.button === 0 && overflows(el)) press = { x: event.clientX, left: el.scrollLeft };
  });
  on('pointermove', (event) => {
    if (!press || event.pointerType !== 'mouse') return;
    const el = board();
    if (!el || !(event.buttons & 1)) { end(); return; }
    const by = event.clientX - press.x;
    if (!press.dragging) {
      if (Math.abs(by) < SLOP) return;
      press.dragging = dragged = true;
      root.setAttribute('data-board-drag', '');
      container.setAttribute('data-board-free', '');
    }
    el.scrollLeft = press.left - by;
  });
  on('pointerup', end);
  on('pointercancel', end);
  on('contextmenu', end);
  window.addEventListener('blur', end); // not captured: only the window losing focus
  // A click with no count comes from the keyboard or a script.
  on('click', (event) => {
    if (!dragged || !event.detail) return;
    dragged = false;
    event.preventDefault();
    event.stopPropagation();
  });
  on('selectstart', (event) => { if (press) event.preventDefault(); });
  on('dragstart', (event) => { if (press) event.preventDefault(); });
  on('wheel', snap);
  on('keydown', (event) => {
    keyed = event.key === 'Tab' || event.key.startsWith('Arrow');
    if (event.key === 'Tab') container.removeAttribute('data-board-free'); else snap(event);
  });
  on('keyup', () => { keyed = false; });
  // The browser leaves a partly visible button where it is, and snapping can cut one off: show it whole.
  // Only for the keyboard, so a refresh that puts focus back doesn't move the board.
  on('focusin', (event) => {
    if (!keyed || !event.target.matches?.('.board button')) return;
    container.setAttribute('data-board-free', '');
    event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  // The grab cursor only where there is something to drag to.
  on('pointerover', (event) => {
    const el = event.target.closest?.('.board');
    el?.toggleAttribute('data-draggable', overflows(el));
  });
}
