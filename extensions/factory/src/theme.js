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

// Applies them while the app shows the host's mode. Light or Dark picked in the app, against the host, keeps the app's own.
export function followHost(root) {
  let theme = null;
  const apply = () => {
    if (!theme?.tokens) return;
    const shown = root.getAttribute('data-theme');
    const mine = shown !== null && shown !== theme.mode;
    for (const [name, value] of Object.entries(hostColors(theme.tokens))) {
      if (mine || !value) root.style.removeProperty(name);
      else root.style.setProperty(name, value);
    }
    if (theme.tokens.font) root.style.setProperty('--sans', theme.tokens.font);
    // OpenChamber's own text size, for the body text. The root stays the browser's, so rem sizes and 44px targets hold.
    if (theme.tokens.fontSize) root.style.setProperty('--base', theme.tokens.fontSize);
    else root.style.removeProperty('--base');
  };
  new MutationObserver(apply).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  return (next) => { theme = next; apply(); };
}
