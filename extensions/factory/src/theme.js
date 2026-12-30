// OpenChamber's colours, put under the names the app's styles use. Only the panel loads this.
const mix = (color, share, into = 'transparent') => `color-mix(in srgb, ${color} ${share}%, ${into})`;

export function hostColors(t) {
  const status = (name, text, fill) => ({ [`--${name}`]: text, [`--${name}-bg`]: mix(fill, 14) });
  return {
    '--bg': t.background, '--card': t.elevated, '--side': t.mutedSurface, '--sunk': t.hover,
    // Control outlines need to be seen, which a host's divider colour need not be.
    '--ink': t.foreground, '--muted': t.muted, '--line': t.border, '--control': t.muted, '--focus': t.focus,
    '--accent': t.primary, '--accent-fg': t.primaryForeground, '--accent-text': t.primaryText, '--accent-tint': t.selection,
    ...status('need', t.warningText, t.warning), ...status('warn', t.warningText, t.warning), ...status('info', t.infoText, t.info),
    ...status('good', t.successText, t.success), ...status('bad', t.errorText, t.error),
    '--quiet': t.foreground, '--quiet-bg': mix(t.foreground, 8),
    // Darkened so the white label on the delete button stays readable.
    '--danger': mix(t.error, 70, '#000'),
  };
}

// OpenChamber's text size settings run from 50% to 200% of 14px (16px on a phone), sent in px.
const textSize = (value) => (/^\d+(\.\d+)?px$/.test(value) && parseFloat(value) >= 7 && parseFloat(value) <= 32 ? value : null);

function unzoom(root, value) {
  if (!/^\d+(\.\d+)?px$/.test(value)) return value;
  let probe;
  try {
    probe = root.ownerDocument.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;display:block;width:100px;font-size:100px';
    root.appendChild(probe);
    const scale = parseFloat(root.ownerDocument.defaultView.getComputedStyle(probe).fontSize) / 100;
    return Number.isFinite(scale) && scale > 0 ? `${parseFloat(value) / scale}px` : value;
  } catch {
    return value;
  } finally {
    probe?.remove();
  }
}

// Applies them while the app shows the host's mode. Light or Dark picked in the app, against the host, keeps the app's own.
export function followHost(root) {
  let theme = null;
  let phone = false;
  let lastIncoming;
  let phoneSize;
  let measured = false;
  const apply = () => {
    // OpenChamber's own text size: the body takes it, and every other text size follows in proportion (16px at its
    // usual 14). The root stays the browser's, so spacing and 44px targets hold. Without one, the default applies.
    const incoming = theme?.tokens?.fontSize;
    if (incoming !== lastIncoming) {
      lastIncoming = incoming;
      measured = false;
    }
    const valid = textSize(incoming);
    if (phone && !measured) {
      // OpenChamber 2.12.1 sends computed, already-enlarged sizes; revisit if it sends unscaled values other than 16px.
      phoneSize = incoming === '16px' ? valid : textSize(unzoom(root, incoming)) || valid;
      measured = true;
    }
    const size = phone ? phoneSize : valid;
    for (const [name, value] of [['--base', size], ['--type', size && (phone ? size : `calc(${size} * 8 / 7)`)]]) {
      if (value) root.style.setProperty(name, value);
      else root.style.removeProperty(name);
    }
    if (!theme?.tokens) return;
    const shown = root.getAttribute('data-theme');
    const mine = shown !== null && shown !== theme.mode;
    for (const [name, value] of Object.entries(hostColors(theme.tokens))) {
      if (mine || !value) root.style.removeProperty(name);
      else root.style.setProperty(name, value);
    }
    if (theme.tokens.font) root.style.setProperty('--sans', theme.tokens.font);
  };
  new MutationObserver(apply).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  return (next, isPhone) => {
    theme = next;
    phone = isPhone === true;
    apply();
  };
}
