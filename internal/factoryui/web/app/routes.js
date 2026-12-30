// OpenChamber retires the bridge if its sandboxed document loads again.
// A srcdoc also cannot use relative URLs in pushState or replaceState.
export function routeAddress(inPanel) {
  if (!inPanel) return {
    get hash() { return window.location.hash; },
    get state() { return window.history.state; },
    go: (hash) => { window.location.hash = hash; },
    push: (state, hash) => window.history.pushState(state, '', hash),
    replace: (state, hash) => window.history.replaceState(state, '', hash),
    back: () => window.history.back(),
    onChange: (fn) => window.addEventListener('hashchange', fn),
    onBack: (fn) => window.addEventListener('popstate', fn),
  };

  let route = { hash: '', state: null }, previous;
  let changed, wentBack;
  return {
    get hash() { return route.hash; },
    get state() { return route.state; },
    go(hash) {
      if (hash === route.hash) return;
      previous = undefined;
      route = { hash, state: null };
      queueMicrotask(changed);
    },
    push(state, hash = route.hash) {
      // The only temporary entry is the phone menu; its Back restores the page underneath.
      previous = state?.views ? route : undefined;
      route = { hash, state };
    },
    replace(state, hash) { previous = undefined; route = { hash, state }; },
    back() {
      if (!previous) return;
      route = previous;
      previous = undefined;
      queueMicrotask(wentBack);
    },
    onChange(fn) { changed = fn; },
    onBack(fn) { wentBack = fn; },
  };
}
