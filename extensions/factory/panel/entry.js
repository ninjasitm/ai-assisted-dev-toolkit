// The panel's boot, on top of the shared adapter (src/panel.js, which starts itself in the frame).
// Only OpenChamber's frame needs this: its theme, colours and font.
import { readHostMessage } from '@openchamber/sdk';
import '../src/panel.js';
import { followHost } from '../src/theme.js';
import { setHostTheme } from '../../../internal/factoryui/web/app/app.js';

// "System" in the app means the theme OpenChamber shows. The host sends it on load and on every change.
const paint = followHost(document.documentElement);
window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return;
  const message = readHostMessage(event.data);
  if (message?.type !== 'ready') return;
  setHostTheme(message.payload.theme?.mode);
  const phone = message.payload.device?.formFactor === 'phone';
  document.documentElement.toggleAttribute('data-host-phone', phone);
  paint(message.payload.theme, phone);
});
