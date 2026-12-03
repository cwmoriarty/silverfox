/**
 * Silverfox CSP-Clean JIT Surface Renderer
 * Mounts sanitized HTML, stylesheets, images, and i18n placeholders from a virtual
 * extension bundle inside an isolated frame without inline scripts or eval().
 */

(function () {
  'use strict';

  function resolveI18nTokens(text, messages, extId) {
    if (!text || !text.includes('__MSG_')) return text;
    return String(text).replace(/__MSG_([A-Za-z0-9_@]+)__/g, (full, key) => {
      if (key === '@@extension_id') return extId || '';
      const lower = key.toLowerCase();
      let entry = messages && messages[key];
      if (!entry && messages) {
        for (const k of Object.keys(messages)) {
          if (k.toLowerCase() === lower) {
            entry = messages[k];
            break;
          }
        }
      }
      return (entry && typeof entry.message === 'string') ? entry.message : full;
    });
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent) return;
    const d = ev && ev.data;
    if (!d || d.__sfJitMount !== true) return;

    const localizedHtml = resolveI18nTokens(d.bodyHtml || '', d.messages || {}, d.extId || '');

    // Inject extracted stylesheets into <head>
    for (const oldStyle of document.head.querySelectorAll('style[data-sf-jit-style]')) {
      oldStyle.remove();
    }
    for (const cssText of (d.styles || [])) {
      const styleEl = document.createElement('style');
      styleEl.setAttribute('data-sf-jit-style', 'true');
      styleEl.textContent = cssText;
      document.head.appendChild(styleEl);
    }

    // Parse HTML safely with DOMParser, strip <script> elements (MV3 extension CSP), and mount body
    const parsed = new DOMParser().parseFromString(localizedHtml, 'text/html');
    for (const sc of parsed.querySelectorAll('script')) {
      sc.remove();
    }
    for (const inlineStyle of parsed.querySelectorAll('style')) {
      const copyStyle = document.createElement('style');
      copyStyle.setAttribute('data-sf-jit-style', 'true');
      copyStyle.textContent = inlineStyle.textContent;
      document.head.appendChild(copyStyle);
      inlineStyle.remove();
    }

    const mount = document.getElementById('sf-jit-mount');
    mount.textContent = '';
    while (parsed.body.firstChild) {
      mount.appendChild(document.adoptNode(parsed.body.firstChild));
    }

    window.parent.postMessage({
      __sfJitMounted: true,
      extId: d.extId,
      elemCount: mount.querySelectorAll('*').length
    }, '*');
  });
})();
