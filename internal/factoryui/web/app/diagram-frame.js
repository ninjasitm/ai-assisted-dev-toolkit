// Runs only inside the sandboxed frame that draws one diagram. It must stay self-contained: the engine
// puts this function into /diagram.html, and the panel puts it into its frame with toString().
// In: the library, the diagram's text, theme colours and a width. Out: an SVG string or a short error.
export function diagramFrame() {
  const nonce = document.currentScript?.nonce;
  addEventListener('message', async (event) => {
    const data = event.data;
    if (event.source !== parent || data?.type !== 'factory-diagram') return;
    const say = (answer) => parent.postMessage({ type: 'factory-diagram', ...answer }, '*');
    try {
      const script = document.createElement('script');
      if (nonce) script.nonce = nonce;
      script.textContent = data.library;
      document.head.append(script);
      if (data.font) document.fonts.add(await new FontFace('factory-diagram', data.font).load());
      const { mermaid } = globalThis;
      const config = {
        startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
        htmlLabels: false, flowchart: { htmlLabels: false, useMaxWidth: false },
        maxTextSize: data.maxText, maxEdges: 400,
        theme: 'base', look: 'classic', themeVariables: data.theme, fontFamily: data.theme.fontFamily,
        // A Gantt chart narrower than this prints its dates over each other.
        gantt: { useWidth: Math.max(data.width, 720), axisFormat: '%d %b' }, xyChart: { width: data.width, height: Math.round(data.width * 0.65) },
      };
      mermaid.initialize(config);
      // Directives and front matter inside the diagram may change nothing: every setting is locked.
      const locked = ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering',
        'htmlLabels', 'theme', 'themeVariables', 'themeCSS', 'fontFamily', 'altFontFamily', 'fontSize', 'look', 'layout',
        'dompurifyConfig', 'arrowMarkerAbsolute', 'darkMode', 'logLevel', 'wrap', 'markdownAutoWrap',
        'forceLegacyMathML', 'legacyMathML', 'deterministicIds', 'deterministicIDSeed', 'handDrawnSeed'];
      mermaid.initialize({ ...config, secure: [...new Set([...locked, ...Object.keys(mermaid.mermaidAPI.getSiteConfig())])] });
      // The frame can run before it has been given a size, and then all text measures as nothing.
      const sample = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      sample.innerHTML = '<text>Sample</text>';
      document.body.append(sample);
      while (!(innerWidth && sample.firstChild.getBBox().width)) await new Promise((resolve) => setTimeout(resolve, 20));
      sample.remove();
      const { svg } = await mermaid.render('factory-diagram', data.source);
      // As XML, so it can be shown as an image, at its own size.
      const root = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg');
      const [, , width, height] = (root.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number);
      // Never a picture with parts missing or piled up: if a position couldn't be worked out, show the code.
      if (!(width > 16 && height > 16) || root.querySelector('[transform*="NaN"], [transform*="undefined"], [d*="NaN"]')) throw new Error('layout');
      if (width > 8000 || height > 8000) return say({ error: 'large' });
      // Links are never kept, not even as inert ones.
      for (const link of root.querySelectorAll('a')) link.replaceWith(...link.childNodes);
      root.setAttribute('width', String(Math.ceil(width)));
      root.setAttribute('height', String(Math.ceil(height)));
      root.style.maxWidth = 'none';
      // Gantt grid lines take the text colour unless told otherwise, and an image has only black.
      root.style.color = data.theme.gridColor;
      return say({ svg: new XMLSerializer().serializeToString(root) });
    } catch (error) {
      const text = String(error?.message ?? error);
      return say({ error: /No diagram type detected|not supported/i.test(text) ? 'unsupported'
        : /Maximum text size|Edge limit|Too many/i.test(text) ? 'large' : 'invalid' });
    }
  });
}
