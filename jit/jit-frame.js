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

    const stripCssImports = (css) => String(css || '').replace(/@import\b[^;]*;?/gi, '');

    // Inject extracted stylesheets into <head>
    for (const oldStyle of document.head.querySelectorAll('style[data-sf-jit-style]')) {
      oldStyle.remove();
    }
    for (const cssText of (d.styles || [])) {
      const styleEl = document.createElement('style');
      styleEl.setAttribute('data-sf-jit-style', 'true');
      styleEl.textContent = stripCssImports(cssText);
      document.head.appendChild(styleEl);
    }

    // Parse HTML safely with DOMParser, strip active/embedded elements & inline event handlers
    const parsed = new DOMParser().parseFromString(localizedHtml, 'text/html');
    for (const forbidden of parsed.querySelectorAll('script, iframe, object, embed, applet, base, meta, link')) {
      forbidden.remove();
    }
    for (const inlineStyle of parsed.querySelectorAll('style')) {
      const copyStyle = document.createElement('style');
      copyStyle.setAttribute('data-sf-jit-style', 'true');
      copyStyle.textContent = stripCssImports(inlineStyle.textContent);
      document.head.appendChild(copyStyle);
      inlineStyle.remove();
    }
    const UNSAFE_URL_RE = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html|file|about)\s*:/i;
    for (const el of parsed.body.querySelectorAll('*')) {
      for (const attr of Array.from(el.attributes)) {
        const lowerName = attr.name.toLowerCase();
        if (lowerName.startsWith('on') || lowerName === 'srcdoc') {
          el.removeAttribute(attr.name);
        } else if (
          (lowerName === 'href' || lowerName === 'src' || lowerName === 'action' || lowerName === 'formaction' || lowerName === 'xlink:href') &&
          UNSAFE_URL_RE.test(attr.value || '')
        ) {
          el.removeAttribute(attr.name);
        }
      }
    }

    const mount = document.getElementById('sf-jit-mount');
    mount.textContent = '';
    while (parsed.body.firstChild) {
      mount.appendChild(document.adoptNode(parsed.body.firstChild));
    }

    window.parent.postMessage({
      __sfJitMounted: true,
      extId: d.extId,
      elemCount: mount.querySelectorAll('*').length,
      textPreview: (mount.textContent || '').trim().slice(0, 200)
    }, '*');
  });

  // Notify parent immediately so fast loads never miss the mount handshake
  window.parent.postMessage({ __sfJitReady: true }, '*');
})();
