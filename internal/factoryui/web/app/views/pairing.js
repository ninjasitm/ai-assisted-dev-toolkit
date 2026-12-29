// Shown when this browser hasn't opened the link printed in the terminal. Nothing is typed.
import { esc } from '../ui.js';

export function pairing(state) {
  return `<main class="access" id="main"><div class="access-card">
    <p class="brand">Factory jobs</p>
    <h1 tabindex="-1" id="view-title">Open the link from your terminal</h1>
    <p>Job details are only shown to the browser that opens the one-time link.</p>
    ${state.error?.message ? `<p class="error">${esc(state.error.message)}</p>` : ''}
    <p>In the terminal where the app is running, press <kbd>Enter</kbd> for a new link, then click it. Each link pairs one tab, and pressing Enter ends the earlier ones.</p>
    <p class="quiet">A link works once and only for a short time. Don’t paste it into a chat.</p>
  </div></main>`;
}
