// The preview shell. It takes markup only from the app that framed it, and shows it in a frame that can
// run nothing and reach nothing. No token ever comes here.
addEventListener('message', (event) => {
  if (event.source !== parent || event.origin !== location.origin) return;
  const { type, html } = event.data ?? {};
  if (type === 'factory-preview' && typeof html === 'string') document.querySelector('iframe').srcdoc = html;
});
